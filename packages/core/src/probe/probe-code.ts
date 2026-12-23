import { readFile } from 'node:fs/promises';
import { dirname, relative } from 'node:path';
import { comparePaths, sha256 } from '../util';
import type { ProbeSource } from './matrix';

/** Identity of the code a probe runs, for the report. */
export type ProbeCode = {
  /**
   * Hash over the definition file and every file it imports by relative path, with
   * their relative names. Absent for a built-in probe: the engine version covers it.
   */
  sha256?: string;
  /** Imports the hash does NOT cover: packages, resolved outside the probe source. */
  uncovered?: string[];
};

export async function identifyProbeCode(source: ProbeSource | undefined): Promise<ProbeCode> {
  if (source?.kind !== 'file') {
    return {};
  }
  const entry = source.modulePath;
  const hashes = new Map<string, string>();
  const uncovered = new Set<string>();
  const visit = async (file: string): Promise<void> => {
    if (hashes.has(file)) {
      return;
    }
    const content = await readFile(file);
    hashes.set(file, sha256(content));
    const loader = /\.([cm]?[jt]sx?)$/.exec(file)?.[1]?.replace(/^[cm]/, '') as Bun.JavaScriptLoader | undefined;
    if (!loader) {
      return;
    }
    for (const { path } of new Bun.Transpiler({ loader }).scanImports(content)) {
      if (path.startsWith('.')) {
        await visit(Bun.resolveSync(path, dirname(file)));
      } else {
        uncovered.add(path);
      }
    }
  };
  try {
    await visit(entry);
  } catch (error) {
    // Report detail only. No hash is an honest answer; a partial one would not be.
    return { uncovered: [`unreadable: ${error instanceof Error ? error.message : String(error)}`] };
  }
  const files = [...hashes].map(([file, hash]) => [relative(dirname(entry), file), hash] as const);
  return {
    sha256: sha256(JSON.stringify(files.sort(([left], [right]) => comparePaths(left, right)))),
    ...(uncovered.size > 0 ? { uncovered: [...uncovered].sort(comparePaths) } : {}),
  };
}
