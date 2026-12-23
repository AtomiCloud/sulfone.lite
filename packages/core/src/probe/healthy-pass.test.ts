import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { exists } from '../util';
import type { HealthyMode } from './controls';
import type { ProbeExecutionOptions } from './executor';
import { executeMatrix } from './healthy-pass';
import { probeKey } from './matrix';
import { PrivateTmp } from './private-tmp';
import { resolveProbesFromSource } from './resolve';

// Every probe runs in its own process, so the definitions are real files (see executor.test.ts).

const NAMES = ['a', 'b', 'c', 'd'];
type Feature = { gate?: string; baseline?: string; mutation?: string; extra?: string; timeoutMs?: number };
/** `outside` is a directory of this run only, shared by its probes and outside every sandbox. */
type Case = (outside: string) => Record<string, Feature>;

let workRoot: string;
let repo: string;
let cases = 0;

beforeAll(async () => {
  workRoot = await mkdtemp(join(tmpdir(), 'cyanprint-healthy-pass-test-'));
  repo = join(workRoot, 'repo');
  await mkdir(repo, { recursive: true });
  for (const name of NAMES) {
    await writeFile(join(repo, `${name}.txt`), 'healthy\n', 'utf8');
  }
});

afterAll(async () => {
  await rm(workRoot, { recursive: true, force: true });
});

const runGate = (gate: string, red: string) =>
  `{ const r = await repo.exec(${JSON.stringify(gate)}); if (${red}) throw new Error(${JSON.stringify(gate)} + ' exited ' + r.exitCode); }`;
const sabotage = (name: string) =>
  `await repo.write('${name}.txt', 'sick'); ${runGate(`grep -q healthy ${name}.txt`, 'r.exitCode === 0')}`;

/** Features `a` to `d`: a healthy gate each, and a mutation that reddens its own gate. */
async function run(healthy: HealthyMode, define: Case, options: ProbeExecutionOptions = {}) {
  cases += 1;
  const source = join(workRoot, `source-${cases}`);
  const outside = join(options.sandboxRoot ?? workRoot, `outside-${cases}`);
  await mkdir(join(source, 'probes'), { recursive: true });
  await mkdir(outside, { recursive: true });
  const features = define(outside);
  for (const name of NAMES) {
    const { gate = `grep -q healthy ${name}.txt`, extra = '', timeoutMs = 60_000, ...bodies } = features[name] ?? {};
    await writeFile(
      join(source, 'probes', `${name}.ts`),
      `export default { contractVersion: 1, ${extra} probes: [
        { name: 'green', description: 'd', kind: 'baseline', timeoutMs: ${timeoutMs}, async run(repo, ctx) { ${bodies.baseline ?? runGate(gate, 'r.exitCode !== 0')} } },
        { name: 'red', description: 'd', kind: 'mutation', async run(repo, ctx) { ${bodies.mutation ?? sabotage(name)} } },
      ] };\n`,
      'utf8',
    );
  }
  const execution = await executeMatrix({
    repoPath: repo,
    features: await resolveProbesFromSource({
      sourceDir: source,
      features: NAMES.map(name => ({ template: 'local/tpl', name })),
    }),
    options: { controls: 'sweep-only', parallelism: 4, sandboxRoot: join(workRoot, 'sandboxes'), healthy, ...options },
  });
  const verdictsOf = (probe: string) =>
    NAMES.map(name => execution.verdicts.get(probeKey({ template: 'local/tpl', name }, probe)));
  return {
    ...execution,
    outside,
    green: verdictsOf('green'),
    red: verdictsOf('red'),
    sweepFailures: execution.controls.endSweep?.failures.map(failure => failure.feature.replace('local/tpl#', '')),
    spansOf: (role: string) => execution.spans.filter(span => span.role === role),
  };
}

const PROVEN = Array(4).fill('proven');
const BROKEN = Array(4).fill('broken');
const CAUGHT = Array(4).fill('caught');

describe.each(['safe', 'fast'] as const)('healthy mode %s', mode => {
  test('a healthy matrix is proven, trusted, and swept only after the last mutation', async () => {
    const result = await run(mode, () => ({ a: { mutation: `await Bun.sleep(1500); ${sabotage('a')}` } }));

    expect([result.green, result.red]).toEqual([PROVEN, CAUGHT]);
    expect(result.controls).toMatchObject({
      ledger: 'trusted',
      healthy: { mode },
      endSweep: { ran: true, failures: [] },
    });
    expect(result.spansOf('baseline')).toHaveLength(4);
    expect(result.spansOf('sweep')).toHaveLength(4);
    const lastMutationEnd = Math.max(...result.spansOf('mutation').map(span => span.endedAt));
    expect(Math.min(...result.spansOf('sweep').map(span => span.startedAt))).toBeGreaterThanOrEqual(lastMutationEnd);
    expect(result.runs.filter(each => each.kind === 'sweep')).toHaveLength(mode === 'safe' ? 1 : 4);
  }, 60_000);

  test('the first time, the features run side by side', async () => {
    const meet = (name: string, outside: string) =>
      `touch ${outside}/${name}; for i in $(seq 200); do test $(ls ${outside} | wc -l) = 4 && exit 0; sleep .1; done; exit 1`;
    const result = await run(mode, outside =>
      Object.fromEntries(
        NAMES.map(name => [name, { gate: meet(name, outside), mutation: `await repo.read('a.txt');` }]),
      ),
    );

    expect(result.green).toEqual(PROVEN);
  }, 90_000);

  // Red wherever it shows up is red in the report, whatever the other run said.
  test.each<[string, Case, string[] | undefined]>([
    ['always', () => ({ b: { gate: 'false' } }), ['b']],
    ['only the first time', out => ({ b: { gate: `test -e ${out}/seen || ! touch ${out}/seen` } }), []],
    ['only the second time', out => ({ b: { gate: `test ! -e ${out}/seen && touch ${out}/seen` } }), ['b']],
    [
      'only after a mutation spoiled the machine',
      out => ({
        a: { mutation: `await Bun.sleep(2000); await repo.exec('touch ${out}/full'); ${sabotage('a')}` },
        b: { gate: `test ! -e ${out}/full` },
      }),
      ['b'],
    ],
    ['by a crash', () => ({ b: { baseline: 'process.exit(42);' } }), ['b']],
    ['by a timeout', () => ({ b: { baseline: 'await Bun.sleep(5000);', timeoutMs: 1000 } }), ['b']],
    [
      'for want of what an earlier feature leaves',
      () => ({ a: { gate: 'touch tool' }, b: { gate: 'test -e tool' } }),
      mode === 'safe' ? [] : ['b'],
    ],
  ])(
    'a gate red %s breaks every healthy verdict and its own mutation',
    async (_, define, sweepFailures) => {
      const result = await run(mode, define);

      expect(result.green).toEqual(BROKEN);
      expect(result.red[1]).toBe('broken');
      expect(result.sweepFailures).toEqual(sweepFailures);
      expect(result.controls.ledger).toBe(sweepFailures?.length ? 'untrusted' : 'trusted');
    },
    60_000,
  );

  test('nothing runs next to a feature that runs alone', async () => {
    const result = await run(mode, () => ({ b: { extra: 'runsAlone: true,' }, c: { extra: 'runsAlone: true,' } }));

    const alone = result.spans.filter(span => /#[bc]$/.test(span.feature));
    const overlaps = alone.filter(one =>
      result.spans.some(other => one !== other && one.startedAt < other.endedAt && other.startedAt < one.endedAt),
    );
    expect([alone.length, overlaps]).toEqual([6, []]);
    expect(result.green).toEqual(PROVEN);
  }, 60_000);

  test('a failed setup.pre proves nothing', async () => {
    const result = await run(mode, () => ({ b: { extra: `setup: { pre: ['exit 3'] },` } }));

    expect([result.green, result.red]).toEqual([BROKEN, BROKEN]);
    expect(result.controls).toMatchObject({ ledger: 'untrusted', endSweep: { ran: false } });
  }, 60_000);

  test('it is the reference when only one probe may run, or with setup.post', async () => {
    const one = await run(mode, () => ({}), { parallelism: 1 });
    // Only the first sandbox, which is the first healthy run's.
    const post = await run(mode, () => ({
      a: { extra: `setup: { post: ['case $PWD in *run-1) touch contaminated;; esac'] },` },
      b: { gate: 'test ! -e contaminated' },
    }));

    for (const result of [one, post]) {
      expect(result.controls.healthy).toMatchObject({ mode: 'one-by-one' });
      expect(result.runs.filter(each => each.kind !== 'mutation')).toHaveLength(2);
    }
    expect([one.green, post.green]).toEqual([PROVEN, BROKEN]);
  }, 60_000);

  test('it needs sweep-only', async () => {
    await expect(run(mode, () => ({}), { controls: 'hash-sweep' })).rejects.toThrow('sweep-only');
  });
});

/** Set or read an extended attribute of the sandbox's file `x` with the C library: not every machine has a tool for it. */
const attribute = (call: 'set' | 'get') =>
  `const { dlopen, ptr } = await import('bun:ffi');
   const args = ['cstring', 'cstring', 'ptr', 'u64', 'i32'];
   const { symbols } = dlopen('libc.so.6', { setxattr: { args, returns: 'i32' }, getxattr: { args: args.slice(0, 4), returns: 'i64' } });
   const found = Number(symbols.${call}xattr(Buffer.from(ctx.sandboxPath + '/x\\0'), Buffer.from('user.test\\0'), ptr(Buffer.from('v')), 1${call === 'set' ? ', 0' : ''}));`;
const otherGroup = process.getgroups?.().find(group => group !== process.getgid?.());

/**
 * What one feature leaves in the repo and another one trips over. `safe` runs the healthy
 * probes one after the other in one real sandbox, as the reference does; `fast` never does.
 */
const LEFTOVERS: Array<[string, Case]> = [
  ['a file', () => ({ a: { gate: 'mkdir -p out && touch out/junk' }, c: { gate: 'test ! -e out/junk' } })],
  [
    'an old write time',
    () => ({
      a: { gate: 'touch -t 200001010000 x' },
      b: { gate: 'test ! -e x || test $(stat -c %Y x) -gt 1000000000' },
    }),
  ],
  [
    'a write time set to a round second',
    () => ({
      a: {
        baseline: `const at = Math.floor(Date.now() / 1000) + 1; await Bun.sleep(1200); await repo.exec('touch -d @' + at + ' x');`,
      },
      b: { gate: `test ! -e x || ! stat -c %y x | grep -q '[.]000000000 '` },
    }),
  ],
  [
    'an unchanged file written again',
    () => ({
      a: { gate: 'sleep 3; echo healthy > a.txt' },
      c: { gate: 'test $(stat -c %Y a.txt) -le $(( $(stat -c %Y b.txt) + 1 ))' },
    }),
  ],
  [
    'a file still too young',
    () => ({ a: { gate: 'touch x' }, c: { gate: 'test ! -e x || test $(( $(date +%s) - $(stat -c %Y x) )) -ge 300' } }),
  ],
  [
    'a file already too old',
    () => ({
      a: { gate: 'touch x' },
      b: { gate: 'sleep 2' },
      c: { gate: 'test ! -e x || test $(( $(date +%s) - $(stat -c %Y x) )) -lt 2' },
    }),
  ],
  ['a mode', () => ({ a: { gate: 'chmod 600 a.txt' }, b: { gate: 'test $(stat -c %a a.txt) != 600' } })],
  ...(otherGroup === undefined
    ? []
    : ([
        [
          'a group',
          () => ({
            a: { gate: `chgrp ${otherGroup} a.txt` },
            b: { gate: 'test $(stat -c %g a.txt) = $(stat -c %g b.txt)' },
          }),
        ],
      ] satisfies typeof LEFTOVERS)),
  ...(process.platform !== 'linux'
    ? []
    : ([
        [
          'an extended attribute',
          () => ({
            a: {
              baseline: `await repo.write('x', 'x'); ${attribute('set')} if (found !== 0) throw new Error('not set');`,
            },
            b: { baseline: `${attribute('get')} if (found >= 0) throw new Error('it is there');` },
          }),
        ],
      ] satisfies typeof LEFTOVERS)),
  ['a hard link', () => ({ a: { gate: 'ln -f a.txt link' }, b: { gate: 'test $(stat -c %h a.txt) = 1' } })],
  [
    'something that depends on earlier leftovers',
    () => ({
      a: { gate: 'touch first' },
      b: { gate: 'test ! -e first || touch second' },
      c: { gate: 'test ! -e second' },
    }),
  ],
  [
    'a tree that is tripped over once',
    out => ({
      a: { gate: 'touch first' },
      c: { gate: `test ! -e first || test -e ${out}/seen || ! touch ${out}/seen` },
    }),
  ],
];

describe('leftovers in the repo', () => {
  test.each(LEFTOVERS)(
    '%s: safe is as red as the reference, fast does not see it',
    async (_, define) => {
      const [reference, safe, fast] = [
        await run('one-by-one', define),
        await run('safe', define),
        await run('fast', define),
      ];

      expect(reference.green).toEqual(BROKEN);
      expect([safe.green, safe.red]).toEqual([reference.green, reference.red]);
      expect(safe.controls.ledger).toBe('untrusted');
      expect([fast.green, fast.controls.ledger]).toEqual([PROVEN, 'trusted']);
    },
    90_000,
  );

  test('a red that no real order shows is not made up', async () => {
    const define: Case = () => ({
      a: { gate: 'touch first' },
      b: { gate: 'test -e first || touch second' },
      c: { gate: 'test ! -e second' },
    });

    for (const mode of ['one-by-one', 'safe', 'fast'] as const) {
      expect((await run(mode, define)).green).toEqual(PROVEN);
    }
  }, 90_000);

  test('a probe that no longer applies after the others is not proven', async () => {
    const define: Case = () => ({
      a: { gate: 'touch first' },
      b: {
        baseline: `if ((await repo.glob('first')).length > 0) throw Object.assign(new Error('n/a'), { cyanprintProbeInapplicable: true });`,
      },
    });
    const [reference, safe] = [await run('one-by-one', define), await run('safe', define)];

    expect(reference.green[1]).toBe('invalid');
    expect(safe.green).toEqual(reference.green);
  }, 60_000);

  // `safe` sends the features through a shared sandbox once, not twice: after the last mutation.
  test.each<[string, Case]>([
    [
      'shows only the first time a feature ever runs',
      out => ({ a: { gate: `test -e ${out}/warm || touch ${out}/warm x` }, b: { gate: 'test ! -e x' } }),
    ],
    [
      'is hidden by something a mutation did outside its sandbox',
      out => ({
        a: { gate: 'touch x' },
        b: {
          gate: `test ! -e x || test -e ${out}/flag; r=$?; touch ${out}/ready; exit $r`,
          mutation: `await repo.exec('for i in $(seq 100); do test -e ${out}/ready && break; sleep .1; done; touch ${out}/flag'); ${sabotage('b')}`,
        },
      }),
    ],
  ])(
    'a fault that %s: only the reference sees it',
    async (_, define) => {
      expect((await run('one-by-one', define)).green).toEqual(BROKEN);
      expect((await run('safe', define)).green).toEqual(PROVEN);
    },
    60_000,
  );
});

test('safe finds a cache that one feature poisons for a later one', async () => {
  const result = await run('safe', out => ({
    a: { gate: `for i in $(seq 30); do test -e ${out}/ready && break; sleep .1; done; touch ${out}/hazard` },
    b: {
      gate: `test ! -e ${out}/hazard; r=$?; touch ${out}/ready; exit $r`,
      mutation: `await repo.exec('for i in $(seq 150); do test -e ${out}/hazard -a -e ${out}/ready && break; sleep .1; done; rm -f ${out}/hazard ${out}/ready'); ${sabotage('b')}`,
    },
  }));

  expect(result.green).toEqual(BROKEN);
}, 60_000);

test('one probe at a time, hash-sweep stops the controls of a mutation at the first that no longer applies', async () => {
  const sick = (out: string) => `test ! -e d-sick || test -e ${out}/poison`;
  const result = await run(
    'one-by-one',
    out => ({
      a: { mutation: `await repo.exec('touch trigger ${out}/poison');` },
      b: {
        baseline: `if ((await repo.glob('trigger')).length > 0) throw Object.assign(new Error('n/a'), { cyanprintProbeInapplicable: true });`,
      },
      c: { gate: `test ! -e trigger || rm -f ${out}/poison` },
      d: { gate: sick(out), mutation: `await repo.write('d-sick', 'x'); ${runGate(sick(out), 'r.exitCode === 0')}` },
    }),
    { controls: 'hash-sweep', parallelism: 1 },
  );

  expect([result.red[0], result.red[3]]).toEqual(['broken', 'missed']);
}, 60_000);

// Mounting needs root: CI runs this file once more with it (`bun run test:private-tmp`).
describe.skipIf(process.getuid?.() !== 0)('as root, healthy probes side by side have a private /tmp', () => {
  const sandboxRoot = join(homedir(), '.cyan', `private-tmp-test-${process.pid}`); // Not below `/tmp` itself.
  const machineMounts = process.platform === 'linux' ? readFileSync('/proc/self/mountinfo', 'utf8') : '';
  const nameOf = (outside: string) => `/tmp/cyanprint-${process.pid}-${outside.split('-').at(-1)}`;

  afterEach(async () => {
    expect(await readFile('/proc/self/mountinfo', 'utf8')).toBe(machineMounts);
  });
  afterAll(async () => {
    await rm(sandboxRoot, { recursive: true, force: true });
  });

  test.each(['safe', 'fast'] as const)(
    '%s: a file there cannot make another gate green',
    async mode => {
      const result = await run(
        mode,
        out => ({ a: { gate: `touch ${nameOf(out)}` }, b: { gate: `sleep 2; test -e ${nameOf(out)}` } }),
        { sandboxRoot },
      );

      expect(result.controls.healthy).toEqual({ mode });
      expect(result.green).toEqual(BROKEN);
      expect(await exists(nameOf(result.outside))).toBe(false);
    },
    60_000,
  );

  test.each(['safe', 'fast'] as const)(
    '%s: the end sweep meets what all runs left there',
    async mode => {
      const byItself = await run(mode, out => ({ a: { gate: `mkdir ${nameOf(out)}` } }), { sandboxRoot });
      const byLater = await run(
        mode,
        out => ({ b: { gate: `test ! -e ${nameOf(out)}` }, c: { gate: `touch ${nameOf(out)}` } }),
        { sandboxRoot },
      );
      const byMutation = await run(
        mode,
        out => ({
          a: { mutation: `await Bun.sleep(2000); await repo.exec('touch ${nameOf(out)}'); ${sabotage('a')}` },
          b: { gate: `test ! -e ${nameOf(out)}` },
        }),
        { sandboxRoot },
      );
      await rm(nameOf(byMutation.outside), { force: true });

      expect([byItself, byLater, byMutation].map(result => result.sweepFailures)).toEqual([['a'], ['b'], ['b']]);
    },
    60_000,
  );

  test('a deletion there reaches the end sweep, not the machine', async () => {
    const file = `/tmp/cyanprint-${process.pid}-kept`;
    await writeFile(file, 'x', 'utf8');
    try {
      const result = await run('safe', () => ({ a: { gate: `rm -f ${file}` }, c: { gate: `test -e ${file}` } }), {
        sandboxRoot,
      });

      expect(result.sweepFailures).toEqual(['c']);
      expect(await exists(file)).toBe(true);
    } finally {
      await rm(file, { force: true });
    }
  }, 60_000);

  test('it costs little', async () => {
    const tmp = await PrivateTmp.open(sandboxRoot, 1);
    if ('unavailable' in tmp) {
      throw new Error(tmp.unavailable);
    }
    const time = async (argv: string[]): Promise<number> => {
      const startedAt = performance.now();
      for (let count = 0; count < 20; count += 1) {
        expect(await Bun.spawn(argv).exited).toBe(0);
      }
      return (performance.now() - startedAt) / 20;
    };
    const [plain, wrapped] = [await time(['true']), await time(tmp.view('cost')(['true']))];
    console.log(`private /tmp: ${(wrapped - plain).toFixed(1)} ms per probe`);

    expect(wrapped - plain).toBeLessThan(250);
  }, 60_000);
});

describe.each(['one-by-one', 'safe', 'fast'] as const)(
  'the end sweep, %s: a healthy probe that does not apply',
  mode => {
    const inapplicableIf = (condition: string) =>
      `if (${condition}) throw Object.assign(new Error('n/a'), { cyanprintProbeInapplicable: true });`;

    test('is a fault when it did apply before the mutations', async () => {
      const result = await run(mode, out => ({
        a: {
          baseline: `const seen = await repo.exec('test -e ${out}/gone'); ${inapplicableIf('seen.exitCode === 0')} await repo.exec('touch ${out}/ready');`,
          // Only once the healthy probe of `a` had its first turn.
          mutation: `await repo.exec('for i in $(seq 200); do test -e ${out}/ready && break; sleep .1; done; touch ${out}/gone'); ${sabotage('a')}`,
        },
      }));

      expect(result.controls.ledger).toBe('untrusted');
      expect(result.sweepFailures).toEqual(['a']);
      expect(result.controls.untrustedReason).toContain('no longer applies: n/a');
    }, 60_000);

    test('is no fault when it never applied', async () => {
      const result = await run(mode, () => ({ a: { baseline: inapplicableIf('true') } }));

      expect(result.green[0]).toBe('invalid');
      expect(result.controls).toMatchObject({ ledger: 'trusted', endSweep: { ran: true, failures: [] } });
    }, 60_000);
  },
);

// With `setup.post` every mode is the default one.
test('the end sweep: a probe without a first outcome lost nothing', async () => {
  const result = await run('one-by-one', () => ({
    a: {
      extra: `setup: { post: ['case $PWD in *run-1) exit 3;; esac'] },`,
      baseline: `throw Object.assign(new Error('n/a'), { cyanprintProbeInapplicable: true });`,
    },
  }));

  expect(result.green[0]).toBe('broken');
  expect(result.controls.endSweep).toMatchObject({ ran: true, failures: [] });
}, 60_000);
