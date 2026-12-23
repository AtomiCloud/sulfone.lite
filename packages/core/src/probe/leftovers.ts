import { constants, type Stats } from 'node:fs';
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { assertRootSafeDelete, comparePaths, exists, sha256 } from '../util';
import { gitTextOrUndefined } from './sandbox';

/**
 * What a healthy probe leaves behind in its sandbox, as data: captured from one
 * sandbox, stored once by content, and applied to another. This is what lets the
 * healthy probes of different features run in parallel without giving up what one
 * shared sandbox proved — that a gate is still green in a tree the other gates have
 * already run in (see `healthy-pass.ts`).
 *
 * "The same tree" means the same paths, kinds, modes and bytes. Timestamps are not
 * part of it (every sandbox is a fresh copy, so they never matched between two runs),
 * and neither are extended attributes and ACLs.
 */

/** One path's stat, enough to know later that nobody touched it: a write always moves `ctime`. */
type PathStat = { kind: 'file' | 'directory' | 'symlink' | 'other'; mode: number; links: number; stamp: string };
export type TreeState = Map<string, PathStat>;

/** How one path of a sandbox differs from the sealed snapshot the sandbox was forked from. */
export type Leftover =
  | { path: string; kind: 'file'; mode: number; hash: string; blob: string }
  | { path: string; kind: 'symlink'; target: string }
  | { path: string; kind: 'directory'; mode: number }
  | { path: string; kind: 'removed' };

/** Sorted by path, at most one entry per path. */
export type Leftovers = Leftover[];

/** What one feature left, and which paths it rewrote to exactly what the snapshot holds. */
export type CapturedTree = { leftovers: Leftovers; restored: string[] };

export type LeftoverStore = {
  /** The sealed snapshot. */
  snapshotPath: string;
  /** Directory the leftover file contents are kept in, by content hash. */
  blobs: string;
};

/** Leftovers too odd or too big to reproduce; the caller must keep using the real sandbox. */
export class UncapturableLeftoversError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = 'UncapturableLeftoversError';
  }
}

const MAX_LEFTOVERS = 5_000;
const MAX_LEFTOVER_BYTES = 64 * 1024 * 1024;
const GIT_INDEX = '.git/index';
const ROOT = '.';

export async function readTreeState(root: string): Promise<TreeState> {
  const state: TreeState = new Map();
  const walk = async (relativeDirectory: string): Promise<void> => {
    const names = await readdir(relativeDirectory ? join(root, relativeDirectory) : root);
    await Promise.all(
      names.map(async name => {
        const path = relativeDirectory ? `${relativeDirectory}/${name}` : name;
        const stat = await lstat(join(root, path), { bigint: true });
        const kind = stat.isDirectory()
          ? 'directory'
          : stat.isSymbolicLink()
            ? 'symlink'
            : stat.isFile()
              ? 'file'
              : 'other';
        state.set(path, {
          kind,
          mode: Number(stat.mode & 0o7777n),
          links: kind === 'directory' ? 1 : Number(stat.nlink),
          // A directory's own times move whenever an entry comes or goes; its entries are compared directly.
          stamp: kind === 'directory' ? '' : `${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`,
        });
        if (kind === 'directory') {
          await walk(path);
        }
      }),
    );
  };
  await walk('');
  state.set(ROOT, { kind: 'directory', mode: (await lstat(root)).mode & 0o7777, links: 1, stamp: '' });
  return state;
}

/**
 * Describe `root` as a difference from the snapshot. `start` is the state recorded
 * when the sandbox was ready and `applied` the leftovers it was given; a path whose
 * stat did not move since then is exactly what it was, so only touched files are read.
 */
export async function captureLeftovers(args: {
  root: string;
  start: TreeState;
  applied: Leftovers;
  store: LeftoverStore;
}): Promise<CapturedTree> {
  const { root, start, store } = args;
  const appliedByPath = new Map(args.applied.map(entry => [entry.path, entry]));
  const now = await readTreeState(root);
  const leftovers: Leftovers = [];
  const restored: string[] = [];
  let bytes = 0;
  const add = (entry: Leftover): void => {
    leftovers.push(entry);
    if (leftovers.length > MAX_LEFTOVERS) {
      throw new UncapturableLeftoversError(`more than ${MAX_LEFTOVERS} paths were left behind`);
    }
  };

  for (const [path, stat] of now) {
    const before = start.get(path);
    if (before && before.kind === stat.kind && before.mode === stat.mode && before.stamp === stat.stamp) {
      const entry = appliedByPath.get(path);
      if (entry && entry.kind !== 'removed') {
        add(entry);
      }
      continue;
    }
    if (path === ROOT) {
      throw new UncapturableLeftoversError('the mode of the repo directory itself changed');
    }
    if (stat.links > 1) {
      throw new UncapturableLeftoversError(`${path} is a hard link`);
    }
    if (stat.kind === 'other') {
      throw new UncapturableLeftoversError(`${path} is a socket, pipe or device`);
    }
    if (stat.kind === 'directory') {
      // Not compared with the snapshot: a fork need not give a directory the snapshot's mode.
      add({ path, kind: 'directory', mode: stat.mode });
      continue;
    }
    if (stat.kind === 'symlink') {
      const target = await readlink(join(root, path));
      refuseSandboxPath(root, path, Buffer.from(target));
      const original = await findInSnapshot(store, path);
      if (!original?.stat.isSymbolicLink() || (await readlink(original.absolute)) !== target) {
        add({ path, kind: 'symlink', target });
      }
      continue;
    }
    const content = await readFile(join(root, path));
    const { hash, inSnapshot } = await identifyFile(root, path, content, stat.mode, store);
    if (inSnapshot) {
      restored.push(path);
      continue;
    }
    refuseSandboxPath(root, path, content);
    bytes += content.byteLength;
    if (bytes > MAX_LEFTOVER_BYTES) {
      throw new UncapturableLeftoversError(`more than ${MAX_LEFTOVER_BYTES / 1024 / 1024} MB were left behind`);
    }
    const blob = sha256(content);
    await storeBlob(store.blobs, blob, content);
    add({ path, kind: 'file', mode: stat.mode, hash, blob });
  }
  for (const path of new Set([...start.keys(), ...appliedByPath.keys()])) {
    if (now.has(path)) {
      continue;
    }
    const applied = appliedByPath.get(path);
    // An applied path the snapshot never had, deleted again, is back to the start: no leftover.
    if (!applied || applied.kind === 'removed' || (await findInSnapshot(store, path))) {
      add({ path, kind: 'removed' });
    }
  }
  return { leftovers: leftovers.sort((left, right) => comparePaths(left.path, right.path)), restored };
}

/** Reproduce leftovers in a sandbox freshly forked from the snapshot. */
export async function applyLeftovers(root: string, leftovers: Leftovers, blobs: string): Promise<void> {
  for (const entry of leftovers) {
    // Never through a symlink: two features' leftovers could otherwise combine into a write outside the sandbox.
    await assertRootSafeDelete(root, entry.path);
    const target = join(root, entry.path);
    if (entry.kind === 'directory') {
      if (!(await lstat(target).catch(() => undefined))?.isDirectory()) {
        await rm(target, { force: true });
        await mkdir(target, { recursive: true });
      }
      continue;
    }
    await rm(target, { recursive: true, force: true });
    if (entry.kind === 'removed') {
      continue;
    }
    await mkdir(dirname(target), { recursive: true });
    if (entry.kind === 'symlink') {
      await symlink(entry.target, target);
    } else {
      await copyFile(join(blobs, entry.blob), target, constants.COPYFILE_FICLONE);
      await chmod(target, entry.mode);
    }
  }
  // Last, deepest first: a read-only directory must not block its own contents.
  for (const entry of leftovers.toReversed()) {
    if (entry.kind === 'directory') {
      await chmod(join(root, entry.path), entry.mode);
    }
  }
}

/**
 * The tree to expect after `later` ran in a tree that already held `earlier`: the last
 * writer of a path wins. A file both leave with the same bytes keeps its first mode —
 * rewriting a file in place does not change it, and an installer that finds its file
 * already there leaves it alone. Only a prediction: the sweep checks the real tree.
 */
export function composeLeftovers(earlier: Leftovers, later: CapturedTree): Leftovers {
  const byPath = new Map(earlier.map(entry => [entry.path, entry]));
  for (const path of later.restored) {
    byPath.delete(path);
  }
  for (const entry of later.leftovers) {
    const before = byPath.get(entry.path);
    if (before?.kind === 'file' && entry.kind === 'file' && before.hash === entry.hash) {
      continue;
    }
    byPath.set(entry.path, entry);
    if (entry.kind !== 'directory') {
      for (const path of byPath.keys()) {
        if (path.startsWith(`${entry.path}/`) && byPath.get(path)?.kind !== 'removed') {
          byPath.delete(path);
        }
      }
    }
  }
  return [...byPath.values()].sort((left, right) => comparePaths(left.path, right.path));
}

/** Identity of a tree, given the shared snapshot: equal ids mean equal paths, kinds, modes and bytes. */
export function treeId(leftovers: Leftovers): string {
  return sha256(
    JSON.stringify(leftovers.map(entry => (entry.kind === 'file' ? { ...entry, blob: undefined } : entry))),
  );
}

/** Content identity of a file, and whether the snapshot holds the very same one. */
async function identifyFile(
  root: string,
  path: string,
  content: Uint8Array,
  mode: number,
  store: LeftoverStore,
): Promise<{ hash: string; inSnapshot: boolean }> {
  const original = await findInSnapshot(store, path);
  const comparable = original?.stat.isFile() === true && (original.stat.mode & 0o7777) === mode;
  if (path === GIT_INDEX) {
    // Any git command may rewrite the index only to refresh its cached timestamps: compare what it lists.
    const listed = await stagedEntries(root);
    if (listed !== undefined) {
      return { hash: sha256(listed), inSnapshot: comparable && (await stagedEntries(store.snapshotPath)) === listed };
    }
  }
  const inSnapshot = comparable && Buffer.compare(await readFile(original.absolute), content) === 0;
  return { hash: sha256(content), inSnapshot };
}

/** Everything the index says — entries, their flags (intent-to-add, …), undo data — without its cached file stats. */
async function stagedEntries(repo: string): Promise<string | undefined> {
  const entries = await gitTextOrUndefined(repo, ['ls-files', '--stage', '-v', '--debug', '-z']);
  const undo = await gitTextOrUndefined(repo, ['ls-files', '--resolve-undo', '-z']);
  if (entries === undefined || undo === undefined) {
    return undefined;
  }
  const withoutStats = entries.replace(
    /\0 {2}ctime: \d+:\d+\n {2}mtime: \d+:\d+\n {2}dev: \d+\tino: \d+\n {2}uid: \d+\tgid: \d+\n {2}size: \d+\tflags: /g,
    '\0',
  );
  return JSON.stringify([withoutStats, undo]);
}

/**
 * The snapshot's own entry at `path`. Never through a symlink: with `d -> target` in the
 * snapshot, `target/f` is there but `d/f` is not.
 */
async function findInSnapshot(
  store: LeftoverStore,
  path: string,
): Promise<{ absolute: string; stat: Stats } | undefined> {
  const segments = path.split('/');
  for (let depth = 1; depth <= segments.length; depth += 1) {
    const absolute = join(store.snapshotPath, ...segments.slice(0, depth));
    const stat = await lstat(absolute).catch(() => undefined);
    if (depth === segments.length) {
      return stat && { absolute, stat };
    }
    if (!stat?.isDirectory()) {
      return undefined;
    }
  }
  return undefined;
}

/** A file naming its own sandbox means something else in any other one. */
function refuseSandboxPath(root: string, path: string, content: Uint8Array): void {
  if (Buffer.from(content.buffer, content.byteOffset, content.byteLength).includes(root)) {
    throw new UncapturableLeftoversError(`${path} contains the absolute path of its sandbox`);
  }
}

/** Atomic, so a concurrent reader never sees half a file; same name always means same bytes. */
async function storeBlob(blobs: string, blob: string, content: Uint8Array): Promise<void> {
  const target = join(blobs, blob);
  if (await exists(target)) {
    return;
  }
  await mkdir(blobs, { recursive: true });
  const partial = join(blobs, `${blob}.${process.pid}.${crypto.randomUUID()}`);
  await writeFile(partial, content);
  await rename(partial, target);
}
