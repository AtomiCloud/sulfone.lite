import { lstat, readdir, readFile, readlink } from 'node:fs/promises';
import { join } from 'node:path';
import { comparePaths, sha256 } from '../util';
import { gitTextOrUndefined } from './sandbox';

/**
 * The `--controls hash-sweep` guard: a fingerprint of a run sandbox taken before and
 * after ONE mutation. An identical fingerprint shows the mutation restored the tree
 * byte for byte, so the in-run controls would only re-prove the healthy tree and can
 * be skipped; anything else falls back to the full controls. Not compared: `.git`, and
 * what git already ignored before the mutation (dependency caches).
 */
type TreeIntegrityEntry = {
  kind: 'file' | 'directory' | 'symlink';
  mode: number;
  size: number;
  mtimeMs: number;
  contentHash: string;
};

export type TreeIntegrity = {
  /** Sorted `git status --porcelain` lines; absent when the tree is no git repository. */
  status?: string[];
  /** Ignored roots that existed before the mutation (dependency caches): not hashed. */
  skippedIgnoredRoots: string[];
  entries: Map<string, TreeIntegrityEntry>;
  digest: string;
};

export async function captureTreeIntegrity(
  root: string,
  options?: { ignoredRoots?: string[] },
): Promise<TreeIntegrity> {
  const status = await gitStatusPorcelain(root);
  const skippedIgnoredRoots = options?.ignoredRoots ?? (status === undefined ? [] : await gitIgnoredRoots(root));
  const entries = new Map<string, TreeIntegrityEntry>();
  await walk(root, '', new Set(skippedIgnoredRoots), entries);
  return { ...(status ? { status } : {}), skippedIgnoredRoots, entries, digest: digestOf(entries, status) };
}

/** A one-line, bounded description of what differs, for the report. */
export function describeTreeIntegrityDifference(before: TreeIntegrity, after: TreeIntegrity, limit = 8): string {
  const added = [...after.entries.keys()].filter(path => !before.entries.has(path));
  const removed = [...before.entries.keys()].filter(path => !after.entries.has(path));
  const changed: string[] = [];
  for (const [path, left] of before.entries) {
    const right = after.entries.get(path);
    if (!right) {
      continue;
    }
    const fields = [
      left.kind === right.kind ? '' : 'kind',
      left.mode === right.mode ? '' : 'mode',
      left.size === right.size ? '' : 'size',
      left.mtimeMs === right.mtimeMs ? '' : 'mtime',
      left.contentHash === right.contentHash ? '' : 'content',
    ].filter(Boolean);
    if (fields.length > 0) {
      changed.push(`${path} (${fields.join('+')})`);
    }
  }
  const beforeStatus = new Set(before.status ?? []);
  const afterStatus = new Set(after.status ?? []);
  const parts = (
    [
      ['added', added],
      ['removed', removed],
      ['changed', changed],
      ['git status gained', [...afterStatus].filter(line => !beforeStatus.has(line))],
      ['git status lost', [...beforeStatus].filter(line => !afterStatus.has(line))],
    ] as const
  )
    .filter(([, values]) => values.length > 0)
    .map(([label, values]) => `${label} ${listing([...values].sort(comparePaths), limit)}`);
  return parts.length > 0 ? parts.join('; ') : 'no fingerprint difference';
}

/** `a, b, c (+4 more)` */
export function listing(values: string[], limit: number): string {
  const shown = values.slice(0, limit).join(', ');
  return values.length > limit ? `${shown} (+${values.length - limit} more)` : shown;
}

async function walk(
  root: string,
  relativeDirectory: string,
  skipped: ReadonlySet<string>,
  entries: Map<string, TreeIntegrityEntry>,
): Promise<void> {
  for (const name of await readdir(relativeDirectory ? join(root, relativeDirectory) : root)) {
    const relativePath = relativeDirectory ? `${relativeDirectory}/${name}` : name;
    if (relativePath === '.git' || skipped.has(relativePath)) {
      continue;
    }
    const absolute = join(root, relativePath);
    const stat = await lstat(absolute);
    const common = { mode: stat.mode, mtimeMs: stat.mtimeMs };
    if (stat.isDirectory()) {
      entries.set(relativePath, { ...common, kind: 'directory', size: 0, contentHash: '' });
      await walk(root, relativePath, skipped, entries);
    } else if (stat.isSymbolicLink()) {
      const target = await readlink(absolute);
      entries.set(relativePath, {
        ...common,
        kind: 'symlink',
        size: target.length,
        contentHash: sha256(target),
      });
    } else if (stat.isFile()) {
      entries.set(relativePath, {
        ...common,
        kind: 'file',
        size: stat.size,
        contentHash: sha256(await readFile(absolute)),
      });
    } else {
      // A socket or FIFO cannot be hashed (reading a FIFO would hang): no fingerprint, so full controls.
      throw new Error(`cannot fingerprint special file ${relativePath}`);
    }
  }
}

function digestOf(entries: Map<string, TreeIntegrityEntry>, status: string[] | undefined): string {
  const lines = [...entries.keys()].sort(comparePaths).map(path => {
    const entry = entries.get(path) as TreeIntegrityEntry;
    return JSON.stringify([path, entry.kind, entry.mode, entry.size, entry.mtimeMs, entry.contentHash]);
  });
  return sha256(JSON.stringify([lines, status ?? null]));
}

async function gitStatusPorcelain(root: string): Promise<string[] | undefined> {
  const output = await gitTextOrUndefined(root, ['status', '--porcelain', '-z', '-uall']);
  return output?.split('\0').filter(Boolean).sort(comparePaths);
}

async function gitIgnoredRoots(root: string): Promise<string[]> {
  const output = await gitTextOrUndefined(root, [
    'ls-files',
    '--others',
    '--ignored',
    '--exclude-standard',
    '--directory',
    '-z',
  ]);
  return (output ?? '')
    .split('\0')
    .filter(Boolean)
    .map(path => (path.endsWith('/') ? path.slice(0, -1) : path))
    .sort(comparePaths);
}
