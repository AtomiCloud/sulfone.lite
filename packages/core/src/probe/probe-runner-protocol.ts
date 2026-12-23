/**
 * The cross-process runner protocol, shared by the parent driver
 * (`probe-process.ts`) and the isolated child (`probe-runner.ts`). Keeping the
 * exit codes, the outcome vocabulary, and the exit-code→outcome mapping in ONE
 * module means the two sides of the process boundary cannot silently drift as the
 * outcome set changes — an edit lands in a single place rather than two mirrored
 * literals that must be hand-synchronised.
 */

import type { ProbeFeatureIdentity } from '@cyanprint/contracts';
import type { ProbeSource } from './matrix';
import type { ReusedCommand, SharedCommandAccess } from './shared-command';

/** What the parent hands the runner, as JSON on argv — NEVER the environment, which probes inherit untouched. */
export type ProbeRunnerPayload = {
  source: ProbeSource;
  feature: ProbeFeatureIdentity;
  probeName: string;
  sandboxPath: string;
  timeoutMs: number;
  /** File (outside the sandbox) the runner leaves its {@link ProbeRunnerNotes} in. */
  notesPath?: string;
  /** Present only for healthy probes that may share their first command. */
  share?: SharedCommandAccess;
};

/** Facts for the report that no exit code can carry. They never influence a verdict. */
export type ProbeRunnerNotes = {
  /** Every command the probe gave `repo.exec`, in order. */
  commands: string[];
  reused?: ReusedCommand;
  waitingFor?: string;
};

/**
 * The raw outcomes an isolated probe run can produce. The executor maps these to
 * the five verdicts by probe kind (baseline vs mutation).
 *
 * `engine-failed` covers the isolated model's infrastructure faults: a runner that
 * cannot load/locate the probe, or exits unexpectedly, is the engine breaking
 * AROUND the experiment — always `broken`, never a false `caught`/`missed`.
 * `timeout` is carried by an exit code only for a probe that finished but ran a
 * `repo.exec` that timed out; a probe that overran its own deadline is detected by
 * the parent when it kills it.
 */
export type ProbeOutcome = 'passed' | 'author-failed' | 'op-failed' | 'inapplicable' | 'timeout' | 'engine-failed';

/**
 * The child reports its outcome through its process EXIT CODE (stdout/stderr stay
 * free for the probe's own gate output and diagnostics):
 *
 * - `0`  passed        — the probe ran to completion without throwing.
 * - `10` inapplicable  — the probe threw `probeInapplicable(...)`.
 * - `11` op-failed     — a `ProbeRepo` sandbox operation failed (`ProbeRepoOpError`).
 * - `12` author-failed — the probe threw anything else (its own assertion fired).
 * - `13` engine-failed — the runner could not load/locate the probe (infra fault).
 * - `14` exec-timeout — the probe passed or failed an assertion after a `repo.exec`
 *   command was killed by its timeout; its exit code is not the gate's answer.
 * - `15` waiting — the probe did nothing yet: its first command is already running for
 *   another healthy probe (`shared-command.ts`). No outcome; the parent runs it again.
 */
export const RUNNER_EXIT = {
  passed: 0,
  inapplicable: 10,
  opFailed: 11,
  authorFailed: 12,
  engineFailed: 13,
  execTimeout: 14,
  waiting: 15,
} as const;

/**
 * Hidden re-entry subcommand the parent uses to run the probe runner INSIDE a
 * compiled single-file binary. A `bun build --compile` executable embeds the
 * runner but cannot execute an embedded `.ts` path passed as a spawn argument —
 * `process.execPath` is the CyanPrint binary, which reads that path as an unknown
 * CLI command. So under compilation the parent re-invokes the binary itself with
 * this argv marker, and the CLI entry dispatches it to the runner before command
 * parsing. In a source/`bun run` process the parent spawns the runner file
 * directly and this marker is unused.
 */
export const PROBE_RUNNER_SUBCOMMAND = '__probe-runner';

/** Runner exit code → outcome. `timeout` is added by the parent, never the child. */
export const OUTCOME_BY_EXIT: Record<number, ProbeOutcome> = {
  [RUNNER_EXIT.passed]: 'passed',
  [RUNNER_EXIT.inapplicable]: 'inapplicable',
  [RUNNER_EXIT.opFailed]: 'op-failed',
  [RUNNER_EXIT.authorFailed]: 'author-failed',
  [RUNNER_EXIT.engineFailed]: 'engine-failed',
  [RUNNER_EXIT.execTimeout]: 'timeout',
};
