import { lstat, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

/**
 * Removes what an earlier run left at `--report`, and returns how to write the new one. A run that
 * is killed or refused leaves no report, so nobody can take the earlier one for its result.
 */
export async function startReport(file: string): Promise<(payload: unknown) => Promise<void>> {
  const target = await realpath(file).catch(() => resolve(file));
  const existing = await lstat(target).catch(() => undefined);
  if (existing && !existing.isFile()) {
    // `/dev/stdout`, a pipe, a link to a file that is not there: nothing to remove, or to rename onto.
    return payload => writeFile(target, JSON.stringify(payload, null, 2), 'utf8');
  }
  await rm(target, { force: true });
  return async payload => {
    const staging = `${target}.${process.pid}.tmp`;
    try {
      await writeFile(staging, JSON.stringify(payload, null, 2), 'utf8');
      await rename(staging, target);
    } catch (error) {
      await rm(staging, { force: true });
      throw error;
    }
  };
}
