import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { exists } from '../util';
import { executeProbeMatrix, type ProbeExecutionOptions } from './executor';
import { probeKey } from './matrix';
import { resolveProbesFromSource } from './resolve';

// Every probe runs in its own process, so the definitions are real files (see executor.test.ts).

let workRoot: string;
let repo: string;
let outside: string;
let cases = 0;

beforeAll(async () => {
  workRoot = await mkdtemp(join(tmpdir(), 'cyanprint-healthy-pass-test-'));
  repo = join(workRoot, 'repo');
  outside = join(workRoot, 'outside');
  await mkdir(repo, { recursive: true });
  await mkdir(outside, { recursive: true });
  for (const name of ['a', 'b', 'c']) {
    await writeFile(join(repo, `${name}.txt`), 'healthy\n', 'utf8');
  }
});

afterAll(async () => {
  await rm(workRoot, { recursive: true, force: true });
});

type Feature = { gate?: string; baseline?: string; mutation?: string; setup?: string };

const runGate = (gate: string, red: string) =>
  `const r = await repo.exec(${JSON.stringify(gate)}); if (${red}) throw new Error(${JSON.stringify(gate)} + ' exited ' + r.exitCode);`;

/** Run a matrix of features `a`, `b`, `c`: a healthy gate each, and a mutation that reddens its own gate. */
async function sweep(features: Record<string, Feature>, options: ProbeExecutionOptions = {}) {
  cases += 1;
  const source = join(workRoot, `source-${cases}`);
  await mkdir(join(source, 'probes'), { recursive: true });
  const names = ['a', 'b', 'c'];
  for (const name of names) {
    const own = `grep -q healthy ${name}.txt`;
    const { gate = own, setup = '', ...bodies } = features[name] ?? {};
    const baseline = bodies.baseline ?? runGate(gate, 'r.exitCode !== 0');
    const mutation = bodies.mutation ?? `await repo.write('${name}.txt', 'sick'); ${runGate(own, 'r.exitCode === 0')}`;
    await writeFile(
      join(source, 'probes', `${name}.ts`),
      `export default { contractVersion: 1, ${setup} probes: [
        { name: 'green', description: 'd', kind: 'baseline', async run(repo) { ${baseline} } },
        { name: 'red', description: 'd', kind: 'mutation', async run(repo) { ${mutation} } },
      ] };\n`,
      'utf8',
    );
  }
  const execution = await executeProbeMatrix({
    repoPath: repo,
    features: await resolveProbesFromSource({
      sourceDir: source,
      features: names.map(name => ({ template: 'local/tpl', name })),
    }),
    options: { controls: 'sweep-only', parallelism: 4, sandboxRoot: join(workRoot, 'sandboxes'), ...options },
  });
  const verdicts = names.flatMap(name =>
    ['green', 'red'].map(probe => execution.verdicts.get(probeKey({ template: 'local/tpl', name }, probe))),
  );
  return { ...execution, verdicts, endSweep: execution.controls.endSweep };
}

const ALL_GOOD = ['proven', 'caught', 'proven', 'caught', 'proven', 'caught'] as const;

describe('healthy probes run in parallel, feature by feature', () => {
  test('a healthy matrix is proven, trusted, and swept only after the last mutation', async () => {
    const run = await sweep({ a: { mutation: `await Bun.sleep(1500); await repo.write('a.txt', 'sick');` } });

    expect(run.verdicts).toEqual([...ALL_GOOD]);
    expect(run.controls.ledger).toBe('trusted');
    expect(run.endSweep).toMatchObject({ ran: true, failures: [] });
    expect(run.endSweep?.sequentialFrom).toBeUndefined();
    const spans = (role: string) => run.spans.filter(span => span.role === role);
    expect(spans('sweep')).toHaveLength(3);
    const lastMutationEnd = Math.max(...spans('mutation').map(span => span.endedAt));
    expect(Math.min(...spans('sweep').map(span => span.startedAt))).toBeGreaterThanOrEqual(lastMutationEnd);
  }, 60_000);

  test('a red gate fails the baseline, its own mutation, and the sweep', async () => {
    const run = await sweep({ b: { gate: 'false' } });

    expect(run.verdicts).toEqual(['broken', 'caught', 'broken', 'broken', 'broken', 'caught']);
    expect(run.controls.ledger).toBe('untrusted');
    expect(run.endSweep?.failures.map(failure => failure.feature)).toEqual(['local/tpl#b']);
  }, 60_000);

  test('a gate broken by what an earlier feature left behind is still found', async () => {
    const run = await sweep({ a: { gate: 'mkdir -p out && touch out/junk' }, c: { gate: 'test ! -e out/junk' } });

    expect(run.verdicts).toEqual(['broken', 'caught', 'broken', 'caught', 'broken', 'broken']);
    expect(run.controls.ledger).toBe('untrusted');
    expect(run.endSweep?.failures.map(failure => failure.feature)).toEqual(['local/tpl#c']);
    expect(run.reasons.get(probeKey({ template: 'local/tpl', name: 'c' }, 'green'))?.message).toContain(
      'not after the features before it ran in the same tree',
    );
  }, 60_000);

  test('a gate that is green only thanks to an earlier feature is found', async () => {
    const run = await sweep({ a: { gate: 'touch tool' }, c: { gate: 'test -e tool' } });

    expect(run.verdicts[4]).toBe('broken');
  }, 60_000);

  test('leftovers that react to earlier leftovers put the sweep back in sequence', async () => {
    const run = await sweep({
      a: { gate: 'touch first' },
      b: { gate: 'test ! -e first || touch second' },
      c: { gate: 'test ! -e second' },
    });

    expect(run.endSweep?.sequentialFrom?.feature).toBe('local/tpl#c');
    expect(run.endSweep?.failures.map(failure => failure.feature)).toEqual(['local/tpl#c']);
  }, 60_000);

  test('a red seen only in a wrongly predicted tree is dropped', async () => {
    // Alone, `b` leaves `second`; after `a` it does not, so `c` never meets it in sequence.
    const run = await sweep({
      a: { gate: 'touch first' },
      b: { gate: 'test -e first || touch second' },
      c: { gate: 'test ! -e second' },
    });

    expect(run.verdicts).toEqual([...ALL_GOOD]);
    expect(run.controls.ledger).toBe('trusted');
    expect(run.endSweep?.sequentialFrom?.feature).toBe('local/tpl#c');
  }, 60_000);

  test.each([
    ['a hard link', 'echo old > one && ln one two'],
    ['a pipe', 'mkfifo pipe'],
    ['another mode on the repo directory', 'chmod 700 .'],
  ])(
    '%s left behind keeps the sweep in one real sandbox',
    async (_label, gate) => {
      const run = await sweep({ a: { gate } });

      expect(run.verdicts).toEqual([...ALL_GOOD]);
      expect(run.endSweep?.sequentialFrom?.feature).toBe('local/tpl#b');
    },
    60_000,
  );

  test('the same file installed under another umask does not cost the parallel sweep', async () => {
    const install = (umask: string) => `umask ${umask}; test -e tool || echo x > tool`;
    const run = await sweep({
      a: { gate: install('022') },
      b: { gate: install('002') },
      c: { gate: 'test ! -g tool' },
    });

    expect(run.verdicts).toEqual([...ALL_GOOD]);
    expect(run.endSweep?.sequentialFrom).toBeUndefined();
  }, 60_000);

  test('a red start is never replaced by "inapplicable" in the sweep', async () => {
    const inapplicable =
      "const e = new Error('n/a'); Object.defineProperty(e, 'cyanprintProbeInapplicable', { value: true }); throw e;";
    const run = await sweep({
      a: { gate: 'touch marker' },
      b: { baseline: `if ((await repo.glob('marker')).length > 0) { ${inapplicable} } throw new Error('red');` },
    });

    expect(run.verdicts.slice(2, 4)).toEqual(['broken', 'broken']);
  }, 60_000);

  test.each([
    [
      'content copied over a symlinked directory',
      { pre: 'mkdir target && echo x > target/f && ln -s target d' },
      'rm d && mkdir d && cp target/f d/f',
      'test -L d || test ! -e d/f',
    ],
    [
      'a directory mode',
      { pre: 'mkdir d && chmod 700 d' },
      'chmod 700 d',
      'test "$(ls -ld d | cut -c1-10)" != drwx------',
    ],
    [
      'a file only announced to git',
      { pre: 'true' },
      'test -e x || touch x; git add -N x',
      'test -z "$(git diff --cached --ita-invisible-in-index --name-only)"',
    ],
  ])(
    '%s left behind reaches the features after it',
    async (_label, setup, leave, need) => {
      const announced = leave.includes('add -N');
      const run = await sweep({
        a: { setup: `setup: { pre: [${JSON.stringify(setup.pre)}] },`, gate: leave },
        b: { gate: announced ? 'touch x && git add x' : need },
        c: { gate: need },
      });

      expect(run.controls.ledger).toBe('untrusted');
      expect(run.endSweep?.failures.map(failure => failure.feature)).toContain('local/tpl#c');
    },
    60_000,
  );

  test('a feature that puts a file back does not cost the parallel sweep', async () => {
    const run = await sweep({
      a: { gate: 'echo healthy again > c.txt' },
      b: { gate: 'echo healthy > c.txt' },
      c: { gate: 'test "$(cat c.txt)" = healthy' },
    });

    expect(run.verdicts).toEqual([...ALL_GOOD]);
    expect(run.endSweep?.sequentialFrom).toBeUndefined();
  }, 60_000);

  test('with setup.post the sweep stays in one sandbox', async () => {
    const setup = `setup: { post: ['mkdir -p d && chmod 700 d'] },`;
    const run = await sweep({
      a: { setup, gate: 'chmod 755 d' },
      b: { gate: 'test "$(ls -ld d | cut -c1-10)" = drwx------' },
    });

    expect(run.endSweep?.sequentialFrom?.reason).toContain('setup.post');
    expect(run.endSweep?.failures.map(failure => failure.feature)).toEqual(['local/tpl#b']);
  }, 60_000);

  test('leftovers that cannot be reproduced put the sweep back in sequence, without a false alarm', async () => {
    const run = await sweep({
      a: { gate: 'pwd > where' },
      c: { gate: 'test ! -e where || test "$(cat where)" = "$PWD"' },
    });

    expect(run.verdicts).toEqual([...ALL_GOOD]);
    expect(run.endSweep?.sequentialFrom).toMatchObject({ feature: 'local/tpl#b' });
    expect(run.endSweep?.sequentialFrom?.reason).toContain('absolute path of its sandbox');
  }, 60_000);

  test('a machine that breaks during the matrix makes the ledger untrusted', async () => {
    const broken = join(outside, 'broken');
    const run = await sweep({
      b: { gate: `test ! -e ${broken}` },
      a: { mutation: `await Bun.sleep(2500); await repo.exec('touch ${broken}');` },
    });

    expect(run.verdicts[2]).toBe('proven');
    expect(run.controls.ledger).toBe('untrusted');
    expect(run.endSweep?.failures.map(failure => failure.feature)).toEqual(['local/tpl#b']);
  }, 60_000);

  test('leftover symlinks are never written through', async () => {
    const escape = join(outside, 'escape');
    await mkdir(escape);
    const run = await sweep({
      a: { gate: `ln -s ${escape} link` },
      b: { gate: 'test -e link || (mkdir link && touch link/file)' },
    });

    expect(run.verdicts).toEqual([...ALL_GOOD]);
    expect(await exists(join(escape, 'file'))).toBe(false);
  }, 60_000);

  test('setup.post failing leaves nothing proven and no claim of a sweep', async () => {
    const run = await sweep({ b: { setup: `setup: { post: ['exit 3'] },` } });

    expect(run.verdicts).toEqual(Array(6).fill('broken'));
    expect(run.endSweep).toMatchObject({ ran: false });
    expect(run.controls.ledger).toBe('untrusted');
  }, 60_000);
});

describe('run details', () => {
  test('carry durations and what identifies each proof', async () => {
    const { details } = await sweep({});

    expect(details.environment.trackedTree).toMatch(/^[0-9a-f]{40}$/);
    expect(details.environment.pathSha256).toMatch(/^[0-9a-f]{64}$/);
    const green = details.probes.find(probe => probe.name === 'a' && probe.probe === 'green');
    expect(green?.code?.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(green?.runs.map(run => [run.role, run.commands])).toEqual([
      ['baseline', ['grep -q healthy a.txt']],
      ['sweep', ['grep -q healthy a.txt']],
    ]);
    expect(green?.runs.every(run => run.durationMs > 0 && (run.footprint?.cpuSeconds ?? 0) > 0)).toBe(true);
    expect(details.footprint?.cpuSeconds).toBeGreaterThan(0);
  }, 60_000);

  test('a matrix that does not fit in memory runs one probe at a time instead', async () => {
    const run = await sweep({}, { maxMemoryMb: 1 });

    expect(run.verdicts).toEqual([...ALL_GOOD]);
    expect(run.details.memoryLimitMb).toBe(1);
    const spans = run.spans.toSorted((left, right) => left.startedAt - right.startedAt);
    expect(spans.every((span, index) => index === 0 || span.startedAt >= (spans[index - 1]?.endedAt ?? 0))).toBe(true);
  }, 60_000);
});
