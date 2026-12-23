import { constants } from 'node:fs';
import {
  chmod,
  copyFile,
  lchown,
  lstat,
  lutimes,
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
import type { AttributeReader } from './extended-attributes';
import { gitTextOrUndefined } from './sandbox';

/**
 * What a healthy probe leaves behind in its sandbox, as data: captured from one
 * sandbox, stored once by content, and applied to another. This is what lets the
 * healthy probes of different features run in parallel without giving up what one
 * shared sandbox proved — that a gate is still green in a tree the other gates have
 * already run in (see `healthy-pass.ts`).
 *
 * "The same tree" means the same paths, kinds, bytes, modes, owners, groups and times.
 * Whatever cannot be carried over exactly — an extended attribute, a hard link, a
 * socket — is refused, never approximated. Not compared: `ctime`, `atime`, inode numbers.
 *
 * No two runs write a file at the same clock time, so a time is compared by what it
 * says: "as old as the repo", "written while feature x ran", or a time set by hand,
 * which must match exactly.
 */

type PathStat = {
  kind: 'file' | 'directory' | 'symlink' | 'other';
  mode: number;
  owner: string;
  links: number;
  mtimeNs: bigint;
  attributes: string;
  /** Enough to know later that nobody touched the path: any change moves `ctime`. */
  stamp: string;
};
export type TreeState = Map<string, PathStat>;

/** `base`: ms since the oldest file of the fresh sandbox. `feature`: ms since its probes started. `at`: ns, set by hand. */
type LeftoverTime = { base: number } | { feature: string; ms: number } | { at: string };

/** How one path of a sandbox differs from a fresh fork of the snapshot. */
type Leftover = { path: string } & (
  | ({ kind: 'file'; hash: string; blob: string } & Metadata)
  | ({ kind: 'symlink'; target: string } & Metadata)
  | ({ kind: 'directory' } & Metadata)
  | { kind: 'removed' }
);
type Metadata = { mode: number; owner: string; time: LeftoverTime };

/** Sorted by path, at most one entry per path. */
export type Leftovers = Leftover[];

export type CapturedTree = {
  leftovers: Leftovers;
  /** Touched, but in every respect as in a fresh sandbox again. */
  restored: string[];
  /** Written again although the fresh sandbox already held the same file: only its time is new. */
  rewritten: Set<string>;
  /**
   * Whether the feature writes a path that already holds what it would write. A guess
   * from its first run, corrected by `learnWriters` once it has run in a used tree.
   */
  writes: Map<string, boolean>;
};

/** What a fresh sandbox looks like: the first fork of the snapshot, which every other one is made to equal. */
export type FreshTree = { state: TreeState; oldestMs: number; spanMs: number };

/** The course of time in one sandbox, as if every earlier feature had run in it one after another. */
export type SandboxClock = {
  baseMs: number;
  spanMs: number;
  slots: Array<{ feature: string; startMs: number; lengthMs: number }>;
  /** When the sandbox's own probes started. */
  runMs: number;
};

export type LeftoverStore = {
  /** The sealed snapshot. */
  snapshotPath: string;
  /** Directory the leftover file contents are kept in, by content hash. */
  blobs: string;
  fresh: FreshTree;
  attributesOf: AttributeReader;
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
const REPO = '.';
/** File times lag the clock by up to one kernel tick. */
const TICK_MS = 10;
/**
 * Between the repo and the first feature, and between two features. Over a second: some tools
 * compare whole seconds only, and must still see the order a real sequence has.
 */
const GAP_MS = 1_000 + 2 * TICK_MS;

export async function readTreeState(root: string, attributesOf: AttributeReader): Promise<TreeState> {
  const state: TreeState = new Map();
  const record = async (path: string): Promise<PathStat> => {
    const absolute = join(root, path);
    const stat = await lstat(absolute, { bigint: true });
    const kind = stat.isDirectory()
      ? 'directory'
      : stat.isSymbolicLink()
        ? 'symlink'
        : stat.isFile()
          ? 'file'
          : 'other';
    const entry: PathStat = {
      kind,
      mode: Number(stat.mode & 0o7777n),
      owner: `${stat.uid}:${stat.gid}`,
      links: kind === 'directory' ? 1 : Number(stat.nlink),
      mtimeNs: stat.mtimeNs,
      attributes: attributesOf(absolute),
      stamp: kind === 'directory' ? `${stat.mtimeNs}` : `${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`,
    };
    state.set(path, entry);
    return entry;
  };
  const walk = async (directory: string): Promise<void> => {
    const names = await readdir(join(root, directory));
    await Promise.all(
      names.map(async name => {
        const path = directory === REPO ? name : `${directory}/${name}`;
        if ((await record(path)).kind === 'directory') {
          await walk(path);
        }
      }),
    );
  };
  await record(REPO);
  await walk(REPO);
  return state;
}

export function describeFreshTree(state: TreeState): FreshTree {
  const times = [...state.values()].map(stat => toMs(stat.mtimeNs));
  const oldestMs = times.reduce((left, right) => Math.min(left, right), Number.POSITIVE_INFINITY);
  const newestMs = times.reduce((left, right) => Math.max(left, right), 0);
  return { state, oldestMs, spanMs: newestMs - oldestMs };
}

/** A clock whose history ends right now: the repo first, then one slot per earlier feature, in order. */
export function startClock(fresh: FreshTree, earlier: Array<{ feature: string; lengthMs: number }>): SandboxClock {
  const historyMs = earlier.reduce((sum, { lengthMs }) => sum + lengthMs + GAP_MS, fresh.spanMs + GAP_MS);
  const baseMs = Date.now() - historyMs;
  let startMs = baseMs + fresh.spanMs + GAP_MS;
  const slots = earlier.map(({ feature, lengthMs }) => {
    const slot = { feature, startMs, lengthMs };
    startMs += lengthMs + GAP_MS;
    return slot;
  });
  return { baseMs, spanMs: fresh.spanMs, slots, runMs: startMs };
}

/**
 * Describe a sandbox as a difference from a fresh one. `start` is the state recorded
 * when the sandbox was ready and `applied` the leftovers it was given; a path nobody
 * touched since then is exactly what it was, so only touched files are read.
 */
export async function captureLeftovers(args: {
  sandbox: string;
  start: TreeState;
  applied: Leftovers;
  clock: SandboxClock;
  /** Whose probes ran since `start`. */
  feature: string;
  store: LeftoverStore;
}): Promise<CapturedTree> {
  const { sandbox: repo, start, clock, store } = args;
  const appliedByPath = new Map(args.applied.map(entry => [entry.path, entry]));
  const now = await readTreeState(repo, store.attributesOf);
  const captured: CapturedTree = { leftovers: [], restored: [], rewritten: new Set(), writes: new Map() };
  let bytes = 0;
  const add = (entry: Leftover): void => {
    captured.leftovers.push(entry);
    if (captured.leftovers.length > MAX_LEFTOVERS) {
      throw new UncapturableLeftoversError(`more than ${MAX_LEFTOVERS} paths were left behind`);
    }
  };

  for (const [path, stat] of now) {
    const before = start.get(path);
    if (before && sameStat(before, stat)) {
      const entry = appliedByPath.get(path);
      if (entry && entry.kind !== 'removed') {
        add(entry);
      }
      continue;
    }
    if (path === REPO && before && !sameMetadata(before, stat)) {
      throw new UncapturableLeftoversError('the mode or owner of the repo directory itself changed');
    }
    if (stat.attributes !== (before?.attributes ?? '')) {
      throw new UncapturableLeftoversError(`${path} has an extended attribute`);
    }
    if (stat.links > 1) {
      throw new UncapturableLeftoversError(`${path} is a hard link`);
    }
    if (stat.kind === 'other') {
      throw new UncapturableLeftoversError(`${path} is a socket, pipe or device`);
    }
    const time = readTime(stat.mtimeNs, clock, args.feature);
    const metadata: Metadata = { mode: stat.mode, owner: stat.owner, time };
    await requireReproducible(path, stat, time, store);
    const fresh = store.fresh.state.get(path);
    const asFresh =
      fresh?.kind === stat.kind &&
      sameMetadata(fresh, stat) &&
      'base' in time &&
      time.base === toMs(fresh.mtimeNs) - store.fresh.oldestMs;
    if (stat.kind === 'directory') {
      if (asFresh) {
        captured.restored.push(path);
      } else {
        add({ path, kind: 'directory', ...metadata });
      }
      continue;
    }
    const absolute = join(repo, path);
    const original = fresh?.kind === stat.kind ? join(store.snapshotPath, path) : undefined;
    let entry: Leftover;
    let sameBytes: boolean;
    if (stat.kind === 'symlink') {
      const target = await readlink(absolute);
      refuseSandboxPath(repo, path, Buffer.from(target));
      sameBytes = original !== undefined && (await readlink(original)) === target;
      entry = { path, kind: 'symlink', target, ...metadata };
    } else {
      const content = await readFile(absolute);
      const hash = await identifyContent(repo, path, content);
      sameBytes =
        original !== undefined && (await identifyContent(store.snapshotPath, path, await readFile(original))) === hash;
      entry = { path, kind: 'file', hash, blob: sha256(content), ...metadata };
      if (!sameBytes) {
        refuseSandboxPath(repo, path, content);
      }
      bytes += content.byteLength;
      if (bytes > MAX_LEFTOVER_BYTES) {
        throw new UncapturableLeftoversError(`more than ${MAX_LEFTOVER_BYTES / 1024 / 1024} MB were left behind`);
      }
      await storeBlob(store.blobs, entry.blob, content);
    }
    if (sameBytes && asFresh) {
      captured.restored.push(path);
      continue;
    }
    if (sameBytes && fresh && sameMetadata(fresh, stat) && path !== GIT_INDEX) {
      captured.rewritten.add(path);
    }
    add(entry);
  }
  for (const path of new Set([...start.keys(), ...appliedByPath.keys()])) {
    // An applied path a fresh sandbox does not have, deleted again, is back to the start: no leftover.
    if (!now.has(path) && store.fresh.state.has(path)) {
      add({ path, kind: 'removed' });
    }
  }
  captured.leftovers.sort((left, right) => comparePaths(left.path, right.path));
  return captured;
}

/**
 * Turn a sandbox freshly forked from the snapshot into the tree that `leftovers`
 * describes, with every time as `clock` tells it.
 */
export async function applyLeftovers(
  sandbox: string,
  leftovers: Leftovers,
  clock: SandboxClock,
  { blobs, fresh }: LeftoverStore,
): Promise<void> {
  const present = leftovers.filter(entry => entry.kind !== 'removed');
  for (const entry of leftovers) {
    // Never through a symlink: two features' leftovers could otherwise combine into a write outside the sandbox.
    await assertRootSafeDelete(sandbox, entry.path);
    const target = join(sandbox, entry.path);
    if (entry.kind === 'directory') {
      if (!(await lstat(target).catch(() => undefined))?.isDirectory()) {
        await rm(target, { force: true });
        await mkdir(target, { recursive: true });
      }
      await setOwner(target, entry.owner);
      continue;
    }
    await rm(target, { recursive: true, force: true });
    if (entry.kind === 'removed') {
      continue;
    }
    await mkdir(dirname(target), { recursive: true });
    if (entry.kind === 'symlink') {
      await symlink(entry.target, target);
      await setOwner(target, entry.owner);
    } else {
      await copyFile(join(blobs, entry.blob), target, constants.COPYFILE_FICLONE);
      await setOwner(target, entry.owner);
      await chmod(target, entry.mode);
    }
  }
  const times = new Map<string, LeftoverTime>();
  for (const [path, stat] of fresh.state) {
    times.set(path, { base: toMs(stat.mtimeNs) - fresh.oldestMs });
  }
  for (const entry of leftovers) {
    if (entry.kind === 'removed') {
      for (const path of times.keys()) {
        if (path === entry.path || isInside(path, entry.path)) {
          times.delete(path);
        }
      }
    }
  }
  for (const entry of present) {
    if (entry.kind !== 'directory') {
      for (const path of times.keys()) {
        if (isInside(path, entry.path)) {
          times.delete(path);
        }
      }
    }
    times.set(entry.path, entry.time);
  }
  const setTime = async (path: string): Promise<void> => {
    const time = times.get(path);
    if (time) {
      const seconds = toSeconds(time, clock);
      await lutimes(join(sandbox, path), seconds, seconds);
    }
  };
  const paths = [...times.keys()];
  for (let offset = 0; offset < paths.length; offset += 256) {
    await Promise.all(paths.slice(offset, offset + 256).map(setTime));
  }
  // Deepest first: a read-only directory must not block its own contents.
  for (const entry of present.toReversed()) {
    if (entry.kind === 'directory') {
      await chmod(join(sandbox, entry.path), entry.mode);
    }
  }
  if (present.some(entry => entry.path === GIT_INDEX)) {
    // The index caches file stats, and these are new files: without this, the next git command would write it anew.
    await gitTextOrUndefined(sandbox, ['update-index', '-q', '--refresh']);
    await setTime(GIT_INDEX);
    await setTime('.git');
  }
}

/**
 * The tree to expect after `later` ran in a tree that already held `earlier`: the last
 * writer of a path wins, except that an installer that finds its file already there
 * leaves it alone. Only a prediction: the sweep checks the real tree.
 */
export function composeLeftovers(earlier: Leftovers, later: CapturedTree): Leftovers {
  const byPath = new Map(earlier.map(entry => [entry.path, entry]));
  const alreadyThere = new Set(byPath.keys());
  const writes = (path: string): boolean | undefined =>
    later.writes.get(path) ?? (later.rewritten.has(path) ? true : undefined);
  for (const path of later.restored) {
    byPath.delete(path);
  }
  for (const entry of later.leftovers) {
    const before = byPath.get(entry.path);
    if (entry.kind === 'directory') {
      continue;
    }
    if (!writes(entry.path) && (before ? sameContent(before, entry) : later.rewritten.has(entry.path))) {
      continue;
    }
    byPath.set(entry.path, entry);
    for (const path of byPath.keys()) {
      if (isInside(path, entry.path)) {
        byPath.delete(path);
      }
    }
  }
  // A directory only gets a new time if something directly in it appears or disappears.
  for (const entry of later.leftovers) {
    if (entry.kind !== 'directory') {
      continue;
    }
    const children = later.leftovers.filter(each => each !== entry && dirname(each.path) === entry.path);
    const before = byPath.get(entry.path);
    if (
      before?.kind === 'directory' &&
      before.mode === entry.mode &&
      before.owner === entry.owner &&
      !(writes(entry.path) ?? (children.length === 0 || !children.every(child => alreadyThere.has(child.path))))
    ) {
      continue;
    }
    byPath.set(entry.path, entry);
  }
  return [...byPath.values()].sort((left, right) => comparePaths(left.path, right.path));
}

/**
 * Correct the guess about which paths `later` writes again, now that it ran in `earlier`
 * and `actual` came out. Only where the content is the same either way, so that all in
 * question is who wrote it last; any other difference is real, and stays one.
 */
export function learnWriters(later: CapturedTree, earlier: Leftovers, actual: CapturedTree): void {
  const byPath = (tree: Leftovers) => new Map(tree.map(entry => [entry.path, entry]));
  const [ownByPath, earlierByPath, actualByPath] = [later.leftovers, earlier, actual.leftovers].map(byPath) as [
    Map<string, Leftover>,
    Map<string, Leftover>,
    Map<string, Leftover>,
  ];
  for (const own of later.leftovers) {
    const before = earlierByPath.get(own.path);
    const after = actualByPath.get(own.path);
    if (!before && later.rewritten.has(own.path)) {
      // The other candidate is the fresh file, which is no leftover.
      later.writes.set(own.path, after !== undefined);
    }
    if (before && after && sameContent(before, own)) {
      const [ownId, beforeId, afterId] = [own, before, after].map(identityOf);
      if (afterId === ownId || afterId === beforeId) {
        later.writes.set(own.path, afterId === ownId);
      }
    }
  }
  // Touched only because something was already there (git renews the time of an object it need not store again).
  for (const after of actual.leftovers) {
    const before = earlierByPath.get(after.path);
    if (ownByPath.has(after.path) || after.kind === 'removed') {
      continue;
    }
    const unchanged =
      before && before.kind !== 'removed'
        ? identityOf(before) !== identityOf(after) && identityOf({ ...before, time: after.time }) === identityOf(after)
        : !before && actual.rewritten.has(after.path);
    if (unchanged) {
      later.leftovers.push(after);
      later.writes.set(after.path, true);
    }
  }
  later.leftovers.sort((left, right) => comparePaths(left.path, right.path));
}

/** Identity of a tree, given the shared snapshot: equal ids mean equal trees, as defined above. */
export function treeId(leftovers: Leftovers): string {
  return sha256(JSON.stringify(leftovers.map(identityOf).sort()));
}

/** The paths two trees differ in. */
export function differingPaths(left: Leftovers, right: Leftovers): string[] {
  const ids = (entries: Leftovers) => new Set(entries.map(identityOf));
  const [leftIds, rightIds] = [ids(left), ids(right)];
  return [
    ...new Set([
      ...left.filter(entry => !rightIds.has(identityOf(entry))).map(entry => entry.path),
      ...right.filter(entry => !leftIds.has(identityOf(entry))).map(entry => entry.path),
    ]),
  ].sort(comparePaths);
}

function identityOf(entry: Leftover): string {
  const { path } = entry;
  if (entry.kind === 'removed') {
    return JSON.stringify([path, 'removed']);
  }
  const { mode, owner, time } = entry;
  const content = entry.kind === 'file' ? entry.hash : entry.kind === 'symlink' ? entry.target : '';
  return JSON.stringify([path, entry.kind, content, mode, owner, 'feature' in time ? time.feature : time]);
}

function sameContent(left: Leftover, right: Leftover): boolean {
  return (
    (left.kind === 'file' && right.kind === 'file' && left.hash === right.hash) ||
    (left.kind === 'symlink' && right.kind === 'symlink' && left.target === right.target) ||
    (left.kind === 'directory' && right.kind === 'directory')
  );
}

function sameStat(left: PathStat, right: PathStat): boolean {
  return left.kind === right.kind && left.stamp === right.stamp && sameMetadata(left, right);
}

function sameMetadata(left: PathStat, right: PathStat): boolean {
  return left.mode === right.mode && left.owner === right.owner && left.attributes === right.attributes;
}

function isInside(path: string, directory: string): boolean {
  return directory === REPO ? path !== REPO : path.startsWith(`${directory}/`);
}

function toMs(ns: bigint): number {
  return Number((ns + 500_000n) / 1_000_000n);
}

function readTime(ns: bigint, clock: SandboxClock, feature: string): LeftoverTime {
  const ms = toMs(ns);
  if (ms >= clock.runMs - TICK_MS && ms <= Date.now() + TICK_MS) {
    return { feature, ms: Math.max(0, ms - clock.runMs) };
  }
  const slot = clock.slots.find(each => ms >= each.startMs && ms <= each.startMs + each.lengthMs);
  if (slot) {
    return { feature: slot.feature, ms: ms - slot.startMs };
  }
  if (ms >= clock.baseMs && ms <= clock.baseMs + clock.spanMs) {
    return { base: ms - clock.baseMs };
  }
  return { at: String(ns) };
}

function toSeconds(time: LeftoverTime, clock: SandboxClock): number {
  if ('at' in time) {
    return Number(BigInt(time.at)) / 1e9;
  }
  if ('base' in time) {
    return (clock.baseMs + time.base) / 1000;
  }
  const slot = clock.slots.find(each => each.feature === time.feature);
  if (!slot) {
    throw new Error(`no time is known for what ${time.feature} left behind`);
  }
  return (slot.startMs + Math.min(time.ms, slot.lengthMs)) / 1000;
}

async function setOwner(path: string, owner: string): Promise<void> {
  const { uid, gid } = await lstat(path);
  if (`${uid}:${gid}` !== owner) {
    const [newUid, newGid] = owner.split(':').map(Number) as [number, number];
    await lchown(path, newUid, newGid);
  }
}

/** Try unusual metadata out on a file of our own: what this process cannot set, it cannot reproduce. */
async function requireReproducible(
  path: string,
  stat: PathStat,
  time: LeftoverTime,
  store: LeftoverStore,
): Promise<void> {
  if (stat.owner === `${process.getuid?.()}:${process.getgid?.()}` && (stat.mode & 0o7000) === 0 && !('at' in time)) {
    return;
  }
  await mkdir(store.blobs, { recursive: true });
  const trial = join(store.blobs, `trial.${crypto.randomUUID()}`);
  try {
    await writeFile(trial, '');
    await setOwner(trial, stat.owner);
    await chmod(trial, stat.mode);
    if ('at' in time) {
      const seconds = Number(stat.mtimeNs) / 1e9;
      await lutimes(trial, seconds, seconds);
    }
    const result = await lstat(trial, { bigint: true });
    if (
      `${result.uid}:${result.gid}` !== stat.owner ||
      (stat.kind !== 'symlink' && Number(result.mode & 0o7777n) !== stat.mode) ||
      ('at' in time && result.mtimeNs !== stat.mtimeNs)
    ) {
      throw new Error('it did not take');
    }
  } catch {
    throw new UncapturableLeftoversError(`${path} has a mode, owner or time that cannot be set again`);
  } finally {
    await rm(trial, { force: true });
  }
}

/** Content identity of a file. */
async function identifyContent(repo: string, path: string, content: Uint8Array): Promise<string> {
  // Any git command may rewrite the index only to refresh its cached file stats: compare what it lists.
  const listed = path === GIT_INDEX ? await stagedEntries(repo) : undefined;
  return sha256(listed ?? content);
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

/** A file naming its own sandbox means something else in any other one. */
function refuseSandboxPath(repo: string, path: string, content: Uint8Array): void {
  if (Buffer.from(content.buffer, content.byteOffset, content.byteLength).includes(repo)) {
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
