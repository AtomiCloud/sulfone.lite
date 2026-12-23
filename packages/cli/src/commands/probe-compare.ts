import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { ProbeRunReport } from '@cyanprint/contracts';
import { failure } from '../ui';

/** The part of a `--report` file that says what was proven. */
export type ProbeOutcomes = { report: Pick<ProbeRunReport, 'features'>; controls: { ledger: string } };

export type ProbeDifference = { subject: string; before: string; now: string };

export async function readProbeReport(file: string): Promise<ProbeOutcomes> {
  const parsed = JSON.parse(await readFile(resolve(file), 'utf8')) as Partial<ProbeOutcomes> | null;
  if (!Array.isArray(parsed?.report?.features) || typeof parsed.controls?.ledger !== 'string') {
    throw new Error(`--compare needs a file written by --report: ${file}`);
  }
  return parsed as ProbeOutcomes;
}

/** Every probe whose verdict is not the same in both runs, a probe only one of them has included. */
export function compareProbeOutcomes(earlier: ProbeOutcomes, current: ProbeOutcomes): ProbeDifference[] {
  // Names may contain any separator, so the whole tuple is the key.
  const outcomesOf = ({ report, controls }: ProbeOutcomes): Map<string, string> =>
    new Map([
      [JSON.stringify(['ledger']), controls.ledger],
      ...report.features.flatMap(({ template, name, probes }) =>
        probes.map(probe => [JSON.stringify([template, name, probe.name]), probe.verdict] as const),
      ),
    ]);
  const [before, now] = [outcomesOf(earlier), outcomesOf(current)];
  return [...new Set([...before.keys(), ...now.keys()])]
    .filter(key => before.get(key) !== now.get(key))
    .map(key => {
      const [template, name, probe] = JSON.parse(key) as string[];
      return {
        subject: probe === undefined ? (template as string) : `${template}#${name} ${probe}`,
        before: before.get(key) ?? 'not run',
        now: now.get(key) ?? 'not run',
      };
    });
}

/** On stderr, so that it is seen next to `--json`. */
export function printProbeDifferences(file: string, differences: ProbeDifference[]): void {
  if (differences.length > 0) {
    console.error(failure(`${differences.length} result(s) differ from ${file}`));
    for (const { subject, before, now } of differences) {
      console.error(`  ${subject}: ${before} there, ${now} here`);
    }
  }
}
