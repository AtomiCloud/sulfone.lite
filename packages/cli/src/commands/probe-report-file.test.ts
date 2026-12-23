import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, readdir, readlink, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { startReport } from './probe-report-file';

const MAIN = resolve(import.meta.dir, '../main.ts');

describe('--report', () => {
  let root: string;
  let report: string;
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'cyanprint-probe-report-'));
    report = join(root, 'report.json');
    await mkdir(join(root, 'repo'));
    await mkdir(join(root, 'source', 'probes'), { recursive: true });
    await writeFile(join(root, 'features.json'), JSON.stringify([{ template: 'local/tpl', name: 'a' }]));
  });
  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const probe = (...args: string[]) =>
    Bun.spawn(
      [
        ...['bun', MAIN, 'probe', join(root, 'repo'), '--probes', join(root, 'source')],
        ...['--features', join(root, 'features.json'), '--report', report, '--json', ...args],
      ],
      { stdout: 'pipe', stderr: 'pipe' },
    );
  const gate = (body: string, extra = '') =>
    writeFile(
      join(root, 'source', 'probes', 'a.ts'),
      `export default { contractVersion: 1, ${extra} probes: [{ name: 'green', description: 'd', kind: 'baseline', async run(repo) { ${body} } }] };\n`,
    );
  const reports = async () => (await readdir(root)).filter(name => name.startsWith('report'));

  test.each<[string, (started: string) => Promise<unknown>]>([
    ['probe', file => gate(`await Bun.write(${JSON.stringify(file)}, ''); await Bun.sleep(30_000);`)],
    ['setup', file => gate('', `setup: { pre: [${JSON.stringify(`touch ${file}; sleep 30`)}] },`)],
  ])(
    'a run that was killed in a %s leaves no earlier report',
    async (during, define) => {
      await gate('');
      expect(await probe().exited).toBe(0);
      expect((await Bun.file(report).json()).counts.proven).toBe(1);

      const started = join(root, `started-${during}`);
      await define(started);
      const killed = probe();
      for (let i = 0; i < 200 && !(await Bun.file(started).exists()); i++) {
        await Bun.sleep(100);
      }
      const reached = await Bun.file(started).exists();
      killed.kill('SIGTERM');

      expect(reached).toBe(true);
      expect(await killed.exited).toBe(143);
      expect(await reports()).toEqual([]);
    },
    60_000,
  );

  test('a run that was refused leaves no earlier report', async () => {
    await writeFile(report, '{}');

    expect(await probe('--parallel', 'many').exited).not.toBe(0);
    expect(await reports()).toEqual([]);
  }, 60_000);

  test('the same file can be compared with and written', async () => {
    await gate('');
    await probe().exited;
    await gate("throw new Error('red')");
    const second = probe('--compare', report);

    expect(await second.exited).toBe(1);
    expect((await Bun.file(report).json()).comparison.differences).toEqual([
      { subject: 'local/tpl#a green', before: 'proven', now: 'broken' },
    ]);
    expect(await reports()).toEqual(['report.json']);
  }, 60_000);

  test('a link stays a link, and a target that is no file is written to directly', async () => {
    const link = join(root, 'link.json');
    await symlink(report, link);
    await (
      await startReport(link)
    )({ a: 1 });
    expect(await readlink(link)).toBe(report);
    expect(await Bun.file(report).json()).toEqual({ a: 1 });

    await rm(report);
    await (
      await startReport(link)
    )({ a: 2 });
    expect(await readlink(link)).toBe(report);
    expect(await Bun.file(report).json()).toEqual({ a: 2 });

    await (
      await startReport('/dev/null')
    )({ a: 1 });
  });
});
