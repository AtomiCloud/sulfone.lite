import { writeFileSync } from 'node:fs';
import type { Probe, ProbeDefinition } from '@cyanprint/contracts';
import { isProbeInapplicable } from '@cyanprint/contracts';
import { builtInProbeDefinition } from './builtins';
import { loadProbeDefinitionFile } from './load-probe';
import {
  PROBE_RUNNER_SUBCOMMAND,
  RUNNER_EXIT,
  type ProbeRunnerNotes,
  type ProbeRunnerPayload,
} from './probe-runner-protocol';
import { createProbeRepo, ProbeRepoOpError } from './repo-helper';
import { shareFirstCommand } from './shared-command';

// Re-exported so the CLI entry can dispatch the compiled-binary re-entry point
// through the same public `@cyanprint/core` surface it imports `runProbeRunner`
// from — one import site, no reach into an internal protocol module.
export { PROBE_RUNNER_SUBCOMMAND } from './probe-runner-protocol';

/**
 * The isolated probe runner (child process). One probe runs per subprocess:
 * `probe-process.ts` spawns this script as its own process-group leader, hands it
 * a JSON payload, and enforces the per-probe timeout by killing the whole group
 * from OUTSIDE. That external boundary is the entire point of process isolation —
 * a probe that blocks the event loop synchronously (`while (true) {}`) or keeps
 * doing async work after its deadline cannot be stopped from within its own JS
 * context, but the parent's group-kill stops it unconditionally (FR10, AC6) — a
 * guarantee no in-process timeout mechanism can make.
 *
 * The probe's OUTCOME is reported via the process EXIT CODE (see `RUNNER_EXIT` in
 * `probe-runner-protocol.ts`, the single source of truth shared with the parent);
 * stdout/stderr stay free for the probe's own gate output and diagnostics. The
 * parent maps these to the five verdicts by probe kind; a group-kill (timeout) is
 * detected by the parent, not signalled here.
 */

/**
 * Slack past the probe's own timeout before the runner gives up on itself. The
 * parent kills the group at `timeoutMs`; this backstop only matters when the
 * parent is gone (SIGKILLed, crashed) and nobody is left to enforce the deadline.
 */
const SELF_DEADLINE_SLACK_MS = 10_000;

function armSelfDeadline(timeoutMs: number): void {
  const timer = setTimeout(() => {
    console.error(`probe-runner: exceeded its own deadline (${timeoutMs}ms + ${SELF_DEADLINE_SLACK_MS}ms); exiting`);
    try {
      // The runner leads its own group when the parent spawned it; take its gate
      // commands down with it. Not a leader (run by hand) → ESRCH, ignored.
      process.kill(-process.pid, 'SIGKILL');
    } catch {
      // not a group leader
    }
    process.exit(RUNNER_EXIT.engineFailed);
  }, timeoutMs + SELF_DEADLINE_SLACK_MS);
  timer.unref();
}

async function loadProbe(payload: ProbeRunnerPayload): Promise<Probe> {
  const definition: ProbeDefinition | undefined =
    payload.source.kind === 'file'
      ? await loadProbeDefinitionFile(payload.source.modulePath, payload.feature.template, {
          bundled: payload.source.bundled,
        })
      : builtInProbeDefinition(payload.feature.name);
  const probe = definition?.probes.find(candidate => candidate.name === payload.probeName);
  if (!probe) {
    throw new Error(
      `probe "${payload.probeName}" not found for feature ${payload.feature.template}#${payload.feature.name} ` +
        `(source: ${payload.source.kind})`,
    );
  }
  return probe;
}

/**
 * Run one probe from its serialized payload and return the runner exit code.
 *
 * The payload rides an argument, NEVER the environment: probes' gate commands
 * inherit this process's env, and FR11 requires it strictly untouched — no
 * engine-injected variable of any kind. Exported (rather than only executed on
 * import) so a compiled single-file binary can dispatch here in-process through
 * the {@link PROBE_RUNNER_SUBCOMMAND} re-entry point; a source/`bun run` process
 * still spawns this file directly and runs the `import.meta.main` block below.
 */
export async function runProbeRunner(raw: string | undefined): Promise<number> {
  if (!raw) {
    console.error('probe-runner: missing payload argument');
    return RUNNER_EXIT.engineFailed;
  }
  let payload: ProbeRunnerPayload;
  let probe: Probe;
  try {
    payload = JSON.parse(raw) as ProbeRunnerPayload;
    probe = await loadProbe(payload);
  } catch (error) {
    // Loading/locating the probe is engine infrastructure, not the experiment:
    // a failure here is `broken`, never a false verdict.
    console.error(`probe-runner: ${error instanceof Error ? error.message : String(error)}`);
    return RUNNER_EXIT.engineFailed;
  }

  if (Number.isFinite(payload.timeoutMs) && payload.timeoutMs > 0) {
    armSelfDeadline(payload.timeoutMs);
  }

  // exec children inherit THIS process's group (detached: false), so the parent's
  // single group-kill sweeps the probe and every command it spawns as one tree.
  // No inner default timeout is imposed: a command with no explicit `timeoutMs` is
  // bounded solely by the OUTER per-probe timeout (which group-kills the whole tree
  // from the parent). An inner default equal to the probe budget would only race
  // that outer kill; an EXPLICIT per-command `timeoutMs` still fires and now takes
  // the command's whole subtree with it (see `runDetachedCommand`).
  let execTimeouts = 0;
  const notes: ProbeRunnerNotes = { commands: [] };
  const writeNotes = (): void => {
    try {
      if (payload.notesPath !== undefined) {
        writeFileSync(payload.notesPath, JSON.stringify(notes), 'utf8');
      }
    } catch {
      // Report detail only: failing to note it must never change what the probe concluded.
    }
  };
  let repo = createProbeRepo(payload.sandboxPath, {
    detached: false,
    onExecTimeout: () => {
      execTimeouts += 1;
    },
  });
  if (payload.share) {
    repo = shareFirstCommand(repo, payload.share, payload.sandboxPath, {
      reused: command => {
        notes.reused = command;
      },
      defer: key => {
        notes.waitingFor = key;
        writeNotes();
        process.exit(RUNNER_EXIT.waiting);
      },
    });
  }
  const { exec } = repo;
  repo.exec = (command, opts) => {
    notes.commands.push(command);
    return exec(command, opts);
  };
  // A command killed by its timeout reports a kill-artifact exit code, which a
  // probe cannot tell from the gate going red: a hung gate would grade a mutation
  // `caught`. Whatever the probe concluded, its evidence is tainted — report a
  // timeout (`broken`) instead, unless the sandbox/probe itself was already invalid.
  const execTimeoutOr = (exitCode: number): number => {
    if (execTimeouts === 0) {
      return exitCode;
    }
    console.error(`probe-runner: ${execTimeouts} repo.exec command(s) timed out; the probe's result cannot be trusted`);
    return RUNNER_EXIT.execTimeout;
  };
  try {
    await probe.run(repo, {
      feature: payload.feature,
      sandboxPath: payload.sandboxPath,
      timeoutMs: payload.timeoutMs,
    });
    return execTimeoutOr(RUNNER_EXIT.passed);
  } catch (error) {
    if (isProbeInapplicable(error)) {
      console.error(error instanceof Error ? error.message : String(error));
      return RUNNER_EXIT.inapplicable;
    }
    if (error instanceof ProbeRepoOpError) {
      console.error(error.stack ?? error.message);
      return RUNNER_EXIT.opFailed;
    }
    if (error instanceof Error && error.stack) {
      console.error(error.stack);
    }
    return execTimeoutOr(RUNNER_EXIT.authorFailed);
  } finally {
    writeNotes();
  }
}

// Direct-spawn entry (source / `bun run`): the parent runs this file as its own
// process-group leader with the payload on argv. Guard it with `import.meta.main`
// so importing `runProbeRunner` (as the compiled binary's dispatcher does) does
// NOT auto-execute. Exit explicitly: a probe may have left the event loop
// non-empty (a stray timer, an unawaited handle), and the run's verdict is
// already decided by the code here.
if (import.meta.main) {
  process.exit(await runProbeRunner(process.argv[2]));
}
