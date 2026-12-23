import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { identifyProbeCode } from './probe-code';

let root: string;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'cyanprint-probe-code-test-'));
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

async function write(name: string, helper: string): Promise<{ kind: 'file'; modulePath: string; bundled: false }> {
  const probes = join(root, name, 'probes');
  await mkdir(join(probes, 'lib'), { recursive: true });
  await writeFile(
    join(probes, 'gate.ts'),
    `import { help } from './lib/helper';\nimport 'yaml';\nexport default help;\n`,
  );
  await writeFile(join(probes, 'lib/helper.ts'), helper);
  return { kind: 'file', modulePath: join(probes, 'gate.ts'), bundled: false };
}

test('the hash follows local imports and ignores where the source lives', async () => {
  const one = await identifyProbeCode(await write('one', 'export const help = 1;\n'));
  const copy = await identifyProbeCode(await write('copy', 'export const help = 1;\n'));
  const changed = await identifyProbeCode(await write('changed', 'export const help = 2;\n'));

  expect(one.sha256).toBe(copy.sha256 as string);
  expect(changed.sha256).not.toBe(one.sha256);
  expect(one.uncovered).toEqual(['yaml']);
});

test('a missing import yields no hash instead of a partial one', async () => {
  const source = await write('broken', `export * from './gone';\n`);

  expect((await identifyProbeCode(source)).sha256).toBeUndefined();
});
