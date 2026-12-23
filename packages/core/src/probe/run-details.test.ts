import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { $ } from 'bun';
import { readCommands } from './probe-process';
import { identifyInputs } from './run-details';
import { runProbeMatrix } from './run-probes';

describe('cost details are optional', () => {
  let root: string;
  let repo: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'run-details-'));
    repo = join(root, 'repo');
    await mkdir(join(repo, 'probes'), { recursive: true });
    await $`git init -q -b main ${repo}`;
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  /** One healthy probe that runs `command`. */
  const define = async (command: string): Promise<void> => {
    await writeFile(
      join(repo, 'probes/gate.ts'),
      `export default { contractVersion: 1, probes: [{ name: 'healthy', description: 'd', kind: 'baseline',
        async run(repo) { const { exitCode } = await repo.exec(${JSON.stringify(command)}); if (exitCode !== 0) throw new Error('red'); } }] };`,
    );
    await $`git add -A && git -c user.name=t -c user.email=t@example.invalid -c commit.gpgsign=false commit -q --no-verify -m x`.cwd(
      repo,
    );
  };
  const run = () =>
    runProbeMatrix({
      repoPath: repo,
      features: [{ template: 'local/tpl', name: 'gate' }],
      probeSources: { mode: 'explicit-source', dir: repo },
    });

  test('the git tree is reported when it can be read', async () => {
    await define('true');

    const { report, details } = await run();

    expect(report.features[0]?.probes[0]?.verdict).toBe('proven');
    expect(details.environment.trackedTree).toBe((await $`git rev-parse HEAD^{tree}`.cwd(repo).text()).trim());
  }, 60_000);

  test('no git tree after the run: only that field is missing', async () => {
    await define(`git -C '${repo}' symbolic-ref HEAD refs/heads/unborn`);

    const { report, details } = await run();

    expect(report.features[0]?.probes[0]?.verdict).toBe('proven');
    expect(details.environment).not.toHaveProperty('trackedTree');
    expect(details.probes[0]?.runs.every(({ commands }) => commands?.length === 1)).toBe(true);
  }, 60_000);

  test('no git tree before the run: collecting it does not throw', async () => {
    expect((await identifyInputs(repo, [])).trackedTree).toBeUndefined();
  });

  test.each(['not json', '{"length":1}', '[1]', 'null'])('noted commands that read %p are left out', async content => {
    const path = join(root, 'commands.json');
    await writeFile(path, content);

    expect(await readCommands(path)).toBeUndefined();
    expect(await Bun.file(path).exists()).toBe(false);
  });

  test('a file of commands that cannot be read or removed is left out', async () => {
    const path = join(root, 'a-directory');
    await mkdir(path);

    expect(await readCommands(path)).toBeUndefined();
  });
});
