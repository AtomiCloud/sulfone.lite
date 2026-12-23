import { lstat, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { ProbeExecResult, ProbeRepo } from '@cyanprint/contracts';
import { sha256 } from '../util';
import {
  applyLeftovers,
  captureLeftovers,
  treeId,
  type Leftovers,
  type LeftoverStore,
  type TreeState,
} from './leftovers';

/**
 * Run a command once when several healthy probes open with the very same one on the
 * very same tree (four formatter features, one `pre-commit run treefmt --all-files`).
 *
 * Shared only when all of this holds, and otherwise simply run again:
 *
 * - it is the FIRST command of a healthy probe, never of a mutation or a control;
 * - both sandboxes hold the same tree — same starting tree id, and not one path
 *   touched since the sandbox was made ready — and both probes the same environment;
 * - the run that is reused exited 0, was not cut short, and left no process behind;
 * - it did not work outside the sandbox in a way the engine can see: no container or
 *   daemon command, no output naming a path it just created elsewhere;
 * - it happened in the same pass: the end sweep never reuses anything from before the
 *   mutations, or it would vouch for nothing.
 *
 * What the command left behind is reproduced in the reusing sandbox, so the rest of
 * the probe meets the tree it would have made itself.
 *
 * The cost is stated, not hidden: a command that is red one time in ten used to get
 * one chance per feature to show it, and now gets one per pass.
 */
export type SharedCommandAccess = {
  /** Where the results of one pass live: outside every sandbox. */
  dir: string;
  /** JSON {@link SharedStart} of this probe's sandbox. */
  startPath: string;
  /** Who is asking, for the report. */
  probe: string;
};

/** The state a sandbox was in when its probes began, for the runner process to compare against. */
export type SharedStart = {
  state: Array<TreeState extends Map<infer Path, infer Stat> ? [Path, Stat] : never>;
  applied: Leftovers;
  store: LeftoverStore;
};

/** A reused command, for the report. */
export type ReusedCommand = { command: string; ranIn: string };

type SharedResult = {
  ranIn: string;
  sandbox: string;
  stdout: string;
  stderr: string;
  left: Leftovers;
};

/** Too many paths to compare around every command; such a tree is simply not shared. */
const MAX_SHARED_TREE = 20_000;

/** Commands that hand their work to something outside the probe's process group. */
const OUTSIDE_WORKERS = /\b(docker|podman|nerdctl|buildah|systemctl|systemd-run|launchctl|setsid|nohup|daemonize)\b/;

export async function writeSharedStart(
  path: string,
  start: { state: TreeState; applied: Leftovers; store: LeftoverStore },
): Promise<boolean> {
  if (start.state.size > MAX_SHARED_TREE) {
    return false;
  }
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify({ ...start, state: [...start.state] } satisfies SharedStart), 'utf8');
  return true;
}

/**
 * `repo` with its first `exec` shared. `defer` must end the process: the same command
 * is running for another probe right now, so this one gives its slot back and starts
 * over once the result is there. Nothing has run yet at that point, so it is not a retry.
 */
export function shareFirstCommand(
  repo: ProbeRepo,
  access: SharedCommandAccess,
  sandbox: string,
  hooks: { reused(command: ReusedCommand): void; defer(key: string): never },
): ProbeRepo {
  let first = true;
  return {
    ...repo,
    exec: async (command, opts) => {
      if (!first || OUTSIDE_WORKERS.test(command) || command.includes(sandbox)) {
        first = false;
        return repo.exec(command, opts);
      }
      first = false;
      const start = JSON.parse(await readFile(access.startPath, 'utf8')) as SharedStart;
      const leftNow = () =>
        captureLeftovers({ root: sandbox, start: new Map(start.state), applied: start.applied, store: start.store });
      const tree = treeId(start.applied);
      if ((await leftNow().then(treeId, () => undefined)) !== tree) {
        return repo.exec(command, opts);
      }

      // The environment too: a probe may have changed `process.env` before this command.
      const key = sha256(JSON.stringify([tree, command, opts ?? {}, Object.entries(process.env).sort()]));
      if (await claim(access.dir, key)) {
        return record(key, access, sandbox, { command, run: () => repo.exec(command, opts), leftNow });
      }
      const known = await outcomeOf(access.dir, key);
      if (known === 'running') {
        return hooks.defer(key);
      }
      const reproducible = known === 'unshareable' ? undefined : onlyAdds(start.applied, known.left);
      if (known === 'unshareable' || !reproducible) {
        return repo.exec(command, opts);
      }
      await applyLeftovers(sandbox, reproducible, start.store.blobs);
      hooks.reused({ command, ranIn: known.ranIn });
      const here = (text: string) => text.replaceAll(known.sandbox, sandbox);
      return { exitCode: 0, stdout: here(known.stdout), stderr: here(known.stderr), timedOut: false };
    },
  };
}

/** Has the run a deferred probe waits for ended — with a result, or without one? */
export async function sharedCommandSettled(dir: string, key: string): Promise<boolean> {
  return (await outcomeOf(dir, key)) !== 'running';
}

async function record(
  key: string,
  access: SharedCommandAccess,
  sandbox: string,
  work: { command: string; run(): Promise<ProbeExecResult>; leftNow(): Promise<Leftovers> },
): Promise<ProbeExecResult> {
  const startedAt = Date.now();
  const result = await work.run();
  let shared: SharedResult | undefined;
  if (
    result.exitCode === 0 &&
    !result.timedOut &&
    !(await leftProcessesBehind()) &&
    !(await namesNewOutsidePath(`${result.stdout}\n${result.stderr}`, sandbox, startedAt))
  ) {
    const left = await work.leftNow().catch(() => undefined);
    shared = left && { ranIn: access.probe, sandbox, stdout: result.stdout, stderr: result.stderr, left };
  }
  await publish(access.dir, key, shared ?? null);
  return result;
}

/** One process per key and pass wins; its pid says who to wait for. */
async function claim(dir: string, key: string): Promise<boolean> {
  await mkdir(dir, { recursive: true });
  try {
    await writeFile(join(dir, `${key}.claim`), String(process.pid), { flag: 'wx' });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      return false;
    }
    throw error;
  }
}

async function outcomeOf(dir: string, key: string): Promise<SharedResult | 'unshareable' | 'running'> {
  const read = async () => {
    const text = await readFile(join(dir, `${key}.json`), 'utf8').catch(() => undefined);
    return text === undefined ? undefined : ((JSON.parse(text) as SharedResult | null) ?? 'unshareable');
  };
  const published = await read();
  if (published) {
    return published;
  }
  const pid = Number(await readFile(join(dir, `${key}.claim`), 'utf8').catch(() => ''));
  // An empty claim was only just created; a dead owner (killed at its timeout) will never publish.
  if (pid > 0 && !isAlive(pid)) {
    return (await read()) ?? 'unshareable';
  }
  return 'running';
}

async function publish(dir: string, key: string, result: SharedResult | null): Promise<void> {
  const partial = join(dir, `${key}.${process.pid}`);
  await writeFile(partial, JSON.stringify(result), 'utf8');
  await rename(partial, join(dir, `${key}.json`));
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** The entries `after` adds to `before`; undefined when it also took some back, which cannot be replayed. */
function onlyAdds(before: Leftovers, after: Leftovers): Leftovers | undefined {
  const paths = new Set(after.map(entry => entry.path));
  if (before.some(entry => !paths.has(entry.path))) {
    return undefined;
  }
  const known = new Set(before.map(entry => treeId([entry])));
  return after.filter(entry => !known.has(treeId([entry])));
}

/** A command that exits 0 but keeps a server running did more than its exit code says. */
async function leftProcessesBehind(): Promise<boolean> {
  try {
    const proc = Bun.spawn(['ps', '-Ao', 'pid=,pgid=,stat='], { stdin: 'ignore', stdout: 'pipe', stderr: 'ignore' });
    const table = await new Response(proc.stdout).text();
    if ((await proc.exited) !== 0) {
      return true;
    }
    // The runner leads its own process group and every command it starts joins it.
    return table.split('\n').some(line => {
      const [pid, group, status] = line.trim().split(/\s+/);
      return (
        Number(group) === process.pid &&
        Number(pid) !== process.pid &&
        Number(pid) !== proc.pid &&
        !status?.startsWith('Z')
      );
    });
  } catch {
    return true;
  }
}

/** `mktemp -d` and friends: the path they print belongs to one probe only. */
async function namesNewOutsidePath(output: string, sandbox: string, since: number): Promise<boolean> {
  const paths = new Set(output.match(/(?<![\w./-])\/[^\s"'`:;,()<>|]+/g) ?? []);
  for (const path of paths) {
    if (path.startsWith(sandbox)) {
      continue;
    }
    const stat = await lstat(path).catch(() => undefined);
    if (stat && stat.ctimeMs >= since - 1_000) {
      return true;
    }
  }
  return false;
}
