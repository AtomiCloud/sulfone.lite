import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { ProbeVerdict } from '@cyanprint/contracts';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compareProbeOutcomes, readProbeReport, type ProbeOutcomes } from './probe-compare';

const MAIN = join(import.meta.dir, '../main.ts');

/** Verdicts by feature, then by probe. */
const outcomes = (features: Record<string, Record<string, ProbeVerdict>>, ledger = 'trusted'): ProbeOutcomes => ({
  controls: { ledger },
  report: {
    features: Object.entries(features).map(([label, probes]) => ({
      // `template name`, or a name alone.
      template: label.split(' ').at(-2) ?? 'local/tpl',
      name: label.split(' ').at(-1),
      probes: Object.entries(probes).map(([probe, verdict]) => ({
        name: probe,
        kind: 'mutation',
        verdict,
      })),
    })) as ProbeOutcomes['report']['features'],
  },
});

describe('compareProbeOutcomes', () => {
  test('names every changed, missing and added verdict, and the ledger', () => {
    const before = outcomes({ a: { x: 'caught', y: 'missed' }, gone: { x: 'caught' } });
    const now = outcomes({ a: { x: 'caught', y: 'caught' }, added: { x: 'caught' } }, 'untrusted');

    expect(compareProbeOutcomes(before, before)).toEqual([]);
    expect(compareProbeOutcomes(before, now)).toEqual([
      { subject: 'ledger', before: 'trusted', now: 'untrusted' },
      { subject: 'local/tpl#a y', before: 'missed', now: 'caught' },
      { subject: 'local/tpl#gone x', before: 'caught', now: 'not run' },
      { subject: 'local/tpl#added x', before: 'not run', now: 'caught' },
    ]);
  });

  test.each([
    ['a', 'b/x', 'a/b', 'x'],
    ['t/a b', 'x', 't/a#b c', 'x'],
    ['t/a b#c', 'x', 't/a#b c', 'x'],
  ])('keeps names apart that only look the same when joined: %s, %s', (feature, probe, otherFeature, otherProbe) => {
    const before = outcomes({ [feature]: { [probe]: 'missed' }, [otherFeature]: { [otherProbe]: 'caught' } });
    const now = outcomes({ [feature]: { [probe]: 'caught' }, [otherFeature]: { [otherProbe]: 'caught' } });

    expect(compareProbeOutcomes(before, now)).toMatchObject([{ before: 'missed', now: 'caught' }]);
  });
});

describe('--compare', () => {
  let root: string;
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'cyanprint-probe-compare-'));
    await mkdir(join(root, 'repo'));
    await mkdir(join(root, 'template', 'expected'), { recursive: true });
    await writeFile(
      join(root, 'template', 'cyan.ts'),
      'export default async function cyan() { return { features: [] }; }',
    );
    await writeFile(
      join(root, 'template', 'cyan.yaml'),
      'cyanprint: 4\nkind: template\nowner: local\nname: tpl\nbundledEntry: cyan.ts\n',
    );
    await writeFile(
      join(root, 'template', 'cyan.test.yaml'),
      'cases:\n  - name: basic\n    answers: {}\n    expected: expected\n',
    );
  });
  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  test('a run that has nothing to probe still misses what the earlier one proved', async () => {
    const probe = async (earlier: ProbeOutcomes) => {
      await writeFile(join(root, 'earlier.json'), JSON.stringify(earlier));
      const args = ['probe', join(root, 'repo'), '--template', join(root, 'template'), '--json'];
      const proc = Bun.spawn(['bun', MAIN, ...args, '--compare', join(root, 'earlier.json')], {
        stdout: 'pipe',
        stderr: 'pipe',
      });
      const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
      return { exitCode: await proc.exited, comparison: JSON.parse(stdout).comparison, stderr };
    };

    expect(await probe(outcomes({}))).toMatchObject({ exitCode: 0, comparison: { differences: [] } });
    const missing = await probe(outcomes({ a: { x: 'caught' } }));
    expect(missing.exitCode).toBe(1);
    expect(missing.comparison.differences).toEqual([{ subject: 'local/tpl#a x', before: 'caught', now: 'not run' }]);
    expect(missing.stderr).toContain('local/tpl#a x: caught there, not run here');
  }, 60_000);

  test('an unknown --healthy is refused, also with nothing to probe', async () => {
    const args = ['probe', join(root, 'repo'), '--template', join(root, 'template'), '--healthy', 'none'];

    expect(await Bun.spawn(['bun', MAIN, ...args], { stdout: 'ignore', stderr: 'ignore' }).exited).not.toBe(0);
  }, 60_000);

  test('a file that is no report is refused', async () => {
    await writeFile(join(root, 'other.json'), '{}');

    await expect(readProbeReport(join(root, 'other.json'))).rejects.toThrow('written by --report');
  });
});
