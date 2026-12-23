import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { exists } from '../util';
import { executeProbeMatrix, type ProbeExecutionOptions } from './executor';
import { probeKey } from './matrix';
import { PrivateTmp } from './private-tmp';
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
    [
      'an extended attribute',
      `touch x && ${process.execPath} -e '${[
        'const { dlopen } = require("bun:ffi")',
        'const libc = dlopen("libc.so.6", { setxattr: { args: ["cstring", "cstring", "cstring", "u64", "i32"], returns: "i32" } })',
        'process.exit(libc.symbols.setxattr(Buffer.from("x\\0"), Buffer.from("user.note\\0"), Buffer.from("1\\0"), 1, 0) ? 1 : 0)',
      ].join(';')}'`,
    ],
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

  // Each of these was red in one shared sandbox and once green in a parallel sweep.
  const once = (first: string, later: string): Feature => {
    const sentinel = join(outside, `once-${cases}`);
    return { gate: `if [ -e ${sentinel} ]; then ${later}; else touch ${sentinel} && ${first}; fi` };
  };
  test.each<[string, () => Feature, string]>([
    ['an old write time', () => ({ gate: 'touch -t 200001010000 x' }), 'test ! -e x || test x -nt a.txt'],
    ['a write time in the future', () => ({ gate: 'touch -t 209901010000 x' }), 'test ! -e x || test ! x -nt a.txt'],
    // The pause is for the reference: some shells compare whole seconds.
    ['an unchanged file written again', () => ({ gate: 'sleep 1.1; echo healthy > a.txt' }), 'test ! a.txt -nt b.txt'],
    ['something only its first run leaves', () => once('touch bad', 'touch good'), 'test ! -e bad'],
    ['something only its later runs leave', () => once('touch good', 'touch bad'), 'test ! -e bad'],
    ['something only its first run leaves, with a pipe', () => once('touch bad && mkfifo p', 'true'), 'test ! -e bad'],
  ])(
    '%s breaks a later feature in parallel as it does one by one',
    async (_label, leave, need) => {
      const reference = await sweep({ a: leave(), c: { gate: need } }, { parallelism: 1 });
      const run = await sweep({ a: leave(), c: { gate: need } });

      // One by one it shows as a broken baseline or as a failed sweep, depending on which run left it.
      expect(reference.verdicts.includes('broken') || reference.controls.ledger === 'untrusted').toBe(true);
      const greener = run.verdicts.filter(
        (verdict, index) => reference.verdicts[index] === 'broken' && verdict !== 'broken',
      );
      expect(greener).toEqual([]);
      expect(run.controls.ledger).toBe('untrusted');
      expect(run.endSweep?.failures.map(failure => failure.feature)).toEqual(['local/tpl#c']);
    },
    60_000,
  );

  test('a tool that only sees whole seconds still sees which feature wrote first', async () => {
    const run = await sweep({
      a: { gate: 'touch x' },
      b: { gate: 'touch y' },
      c: {
        gate: 'test ! -e x || test "$(stat -c %Y b.txt)" -ge "$(stat -c %Y x)" || test "$(stat -c %Y x)" -ge "$(stat -c %Y y)"',
      },
    });

    expect(run.endSweep?.failures.map(failure => failure.feature)).toEqual(['local/tpl#c']);
  }, 60_000);

  // Changing a group needs a second one to change to.
  const otherGroup = process.getgroups?.().find(group => group !== process.getgid?.());
  test.skipIf(otherGroup === undefined)(
    'another group on a file breaks a later feature in parallel as it does one by one',
    async () => {
      const run = await sweep({
        a: { gate: `touch x && chgrp ${otherGroup} x` },
        c: { gate: `test "$(stat -c %g x)" != ${otherGroup}` },
      });

      expect(run.endSweep?.failures.map(failure => failure.feature)).toEqual(['local/tpl#c']);
    },
    60_000,
  );

  test('who wrote a file last is learned, not taken for a real difference', async () => {
    // From its first run nobody can tell whether `b` writes `out` again when it is already there.
    const run = await sweep({
      a: { gate: 'echo same > out' },
      b: { gate: 'echo same > out && sleep 1' },
      c: { gate: 'touch mark && test ! -e out || test mark -nt out' },
    });

    expect(run.verdicts).toEqual([...ALL_GOOD]);
    expect(run.endSweep?.sequentialFrom).toBeUndefined();
    // `c` was already done when `b` showed it, so it ran again in the right tree.
    expect(run.spans.filter(span => span.role === 'sweep' && span.feature === 'local/tpl#c')).toHaveLength(2);
  }, 60_000);

  test.each([
    ['the first time', 'test -e mark || echo healthy > a.txt'],
    ['in a used tree', 'test ! -e mark || echo healthy > a.txt'],
  ])(
    'an unchanged file touched only %s is not taken for a real difference either',
    async (_label, gate) => {
      const run = await sweep({ a: { gate: 'touch mark' }, b: { gate } });

      expect(run.verdicts).toEqual([...ALL_GOOD]);
      expect(run.endSweep?.sequentialFrom).toBeUndefined();
    },
    60_000,
  );

  test('one at a time, every healthy probe runs in one shared sandbox, twice', async () => {
    const run = await sweep(
      { a: { gate: 'pwd > where' }, c: { gate: 'test "$(cat where)" = "$PWD"' } },
      { parallelism: 1 },
    );

    expect(run.verdicts).toEqual([...ALL_GOOD]);
    expect(run.endSweep?.inOneSandbox).toContain('one probe at a time');
    const spans = run.spans.toSorted((left, right) => left.startedAt - right.startedAt);
    expect(spans.map(span => `${span.role} ${span.feature.slice(-1)}`)).toEqual([
      ...['baseline a', 'baseline b', 'baseline c'],
      ...['mutation a', 'mutation b', 'mutation c'],
      ...['sweep a', 'sweep b', 'sweep c'],
    ]);
  }, 60_000);

  test('a feature that runs alone has nothing next to it', async () => {
    const run = await sweep({ b: { setup: 'runsAlone: true,' } });

    expect(run.verdicts).toEqual([...ALL_GOOD]);
    const [own, others] = [true, false].map(wanted =>
      run.spans.filter(span => (span.feature === 'local/tpl#b') === wanted),
    );
    expect(own).toHaveLength(3);
    expect(
      own?.every(span => others?.every(other => other.endedAt <= span.startedAt || other.startedAt >= span.endedAt)),
    ).toBe(true);
  }, 60_000);

  test('with setup.post the sweep stays in one sandbox', async () => {
    const setup = `setup: { post: ['mkdir -p d && chmod 700 d'] },`;
    const run = await sweep({
      a: { setup, gate: 'chmod 755 d' },
      b: { gate: 'test "$(ls -ld d | cut -c1-10)" = drwx------' },
    });

    expect(run.endSweep?.inOneSandbox).toContain('setup.post');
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

// Mounting needs root: CI runs this file once more with it (`bun run test:private-tmp`).
describe.skipIf(process.getuid?.() !== 0)('as root, every sandbox has a private /tmp', () => {
  let sandboxRoot: string;
  let name: string;
  const machineMounts = process.platform === 'linux' ? readFileSync('/proc/self/mountinfo', 'utf8') : '';

  beforeAll(async () => {
    // Not below `/tmp` itself, like the engine's own default.
    sandboxRoot = join(homedir(), '.cyan', `private-tmp-test-${process.pid}`);
    await mkdir(sandboxRoot, { recursive: true });
  });
  beforeEach(() => {
    name = `/tmp/cyanprint-private-tmp-${process.pid}-${cases}`;
  });
  afterEach(async () => {
    expect(await readFile('/proc/self/mountinfo', 'utf8')).toBe(machineMounts);
  });
  afterAll(async () => {
    await rm(sandboxRoot, { recursive: true, force: true });
  });

  test('probes side by side do not meet there, and the machine never sees it', async () => {
    const barrier = (own: string) =>
      `touch ${sandboxRoot}/${own} && for i in $(seq 100); do test -e ${sandboxRoot}/a -a -e ${sandboxRoot}/b && break; sleep .1; done`;
    const run = await sweep(
      {
        a: { gate: `touch ${name} && ${barrier('a')}; sleep 1` },
        b: { gate: `${barrier('b')}; test -e ${sandboxRoot}/swept || test ! -e ${name}` },
        c: { mutation: `await repo.write('c.txt', 'sick'); await repo.exec('touch ${sandboxRoot}/swept');` },
      },
      { sandboxRoot },
    );

    expect(run.details.sharedTmp).toBeUndefined();
    expect(run.verdicts).toEqual([...ALL_GOOD]);
    expect(await exists(name)).toBe(false);
  }, 60_000);

  test('the sweep still meets what any earlier run left there', async () => {
    const byHealthy = await sweep(
      { a: { gate: 'true' }, b: { gate: `test ! -e ${name}` }, c: { gate: `touch ${name}` } },
      { sandboxRoot },
    );
    const byMutation = await sweep(
      {
        a: { mutation: `await repo.write('a.txt', 'sick'); await repo.exec('touch ${name}');` },
        b: { gate: `test ! -e ${name}` },
      },
      { sandboxRoot },
    );

    for (const run of [byHealthy, byMutation]) {
      expect(run.verdicts[2]).toBe('proven');
      expect(run.endSweep?.failures.map(failure => failure.feature)).toEqual(['local/tpl#b']);
    }
  }, 60_000);

  test('a deletion there reaches the sweep, not the machine', async () => {
    await writeFile(name, 'x', 'utf8');
    try {
      const run = await sweep({ a: { gate: `rm -f ${name}` }, c: { gate: `test -e ${name}` } }, { sandboxRoot });

      expect(run.verdicts[4]).toBe('proven');
      expect(run.endSweep?.failures.map(failure => failure.feature)).toEqual(['local/tpl#c']);
      expect(await exists(name)).toBe(true);
    } finally {
      await rm(name, { force: true });
    }
  }, 60_000);

  test('something new there in the sweep reaches the features after it, random names do not count', async () => {
    const usual = await sweep({ a: { gate: 'd=$(mktemp -d) && echo x > "$d/f"' } }, { sandboxRoot });
    const later = await sweep(
      {
        a: { gate: `if [ -e ${name} ]; then touch ${name}.2; else touch ${name}; fi` },
        c: { gate: `test ! -e ${name}.2` },
      },
      { sandboxRoot },
    );

    expect(usual.endSweep?.sequentialFrom).toBeUndefined();
    expect(later.endSweep?.sequentialFrom?.reason).toContain(`${name}.2`);
    expect(later.endSweep?.failures.map(failure => failure.feature)).toEqual(['local/tpl#c']);
  }, 60_000);

  test('it costs little', async () => {
    const tmp = await PrivateTmp.open(sandboxRoot, 1);
    if (!(tmp instanceof PrivateTmp)) {
      throw new Error(tmp.unavailable);
    }
    const time = async (argv: string[]): Promise<number> => {
      const startedAt = performance.now();
      for (let count = 0; count < 20; count += 1) {
        expect(await Bun.spawn(argv).exited).toBe(0);
      }
      return (performance.now() - startedAt) / 20;
    };
    const [plain, wrapped] = [await time(['true']), await time(tmp.wrap('cost', 'cost', ['true']))];
    console.log(`private /tmp: ${(wrapped - plain).toFixed(1)} ms per probe`);

    expect(wrapped - plain).toBeLessThan(250);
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
