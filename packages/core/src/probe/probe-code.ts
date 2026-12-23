import { readFile } from 'node:fs/promises';
import { dirname, relative } from 'node:path';
import { comparePaths, sha256 } from '../util';

/** Identity of the code a probe runs, for the report. */
export type ProbeCode = {
  /**
   * Hash over the definition file and every file it imports by relative path, with
   * their relative names. Absent for a built-in probe (the engine version covers it) and
   * for one whose files could not all be read.
   */
  sha256?: string;
  /**
   * What the hash does NOT cover: packages, resolved outside the probe source, and any
   * place that can load a file only running the code would name. The hash is the whole
   * code only when this is absent.
   */
  uncovered?: string[];
};

/**
 * Ways to load code or data that an import scan does not see. Broad on purpose: a word in
 * a string counts too, because calling a complete hash incomplete only costs a rerun.
 */
const LOADS_AT_RUN_TIME =
  /\bimport\s*\((?!\s*(?:"[^"]*"|'[^']*')\s*[,)])|\bimport\.meta\b|\b(?:require|eval|Function|constructor|globalThis|global|Bun)\b|\bprocess\b(?!\.(?:env|platform|arch)\b)/g;

export async function identifyProbeCode(entry: string): Promise<ProbeCode> {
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
    const transpiler = new Bun.Transpiler({ loader });
    // Transpiled: without comments and types.
    for (const [found] of transpiler.transformSync(content).matchAll(LOADS_AT_RUN_TIME)) {
      uncovered.add(`${relative(dirname(entry), file)} may load more at run time: ${found.replace(/\s*\($/, '(…)')}`);
    }
    for (const { path } of transpiler.scanImports(content)) {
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
