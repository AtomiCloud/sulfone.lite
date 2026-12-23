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

async function write(name: string, helper: string): Promise<string> {
  const probes = join(root, name, 'probes');
  await mkdir(join(probes, 'lib'), { recursive: true });
  await writeFile(
    join(probes, 'gate.ts'),
    `import { help } from './lib/helper';\nimport 'yaml';\nexport default help;\n`,
  );
  await writeFile(join(probes, 'lib/helper.ts'), helper);
  return join(probes, 'gate.ts');
}

test('the hash follows local imports and ignores where the source lives', async () => {
  const one = await identifyProbeCode(await write('one', 'export const help = 1;\n'));
  const copy = await identifyProbeCode(await write('copy', 'export const help = 1;\n'));
  const changed = await identifyProbeCode(await write('changed', 'export const help = 2;\n'));

  expect(one.sha256).toBe(copy.sha256 as string);
  expect(changed.sha256).not.toBe(one.sha256);
  expect(one.uncovered).toEqual(['yaml']);
});

test.each([
  ['a computed import', "const name = './' + 'helper.ts';\nexport const help = await import(name);\n"],
  ['a template import', 'const name = "x";\nexport const help = await import(`./${name}.ts`);\n'],
  ['a computed require', "const name = './x';\nexport const help = require(name);\n"],
  ['a file read by its place', "export const help = await Bun.file(import.meta.dir + '/x').text();\n"],
  ['a file read', "import { readFileSync } from 'node:fs';\nexport const help = readFileSync('x');\n"],
])('%s is reported as not covered', async (label, helper) => {
  const code = await identifyProbeCode(await write(label.replaceAll(' ', '-'), helper));

  expect(code.uncovered?.length).toBeGreaterThan(1);
});

test('a literal import() is followed, and a word in a comment means nothing', async () => {
  const helper = "// import(anything) or require(it)\nexport const help = await import('./more.ts');\n";
  const source = await write('literal', helper);
  await writeFile(join(root, 'literal/probes/lib/more.ts'), 'export default 1;\n');

  expect((await identifyProbeCode(source)).uncovered).toEqual(['yaml']);
});

test('a name put together from literals is followed like any other', async () => {
  const hashes: Array<string | undefined> = [];
  for (const value of [1, 2]) {
    const source = await write(`folded-${value}`, "export const help = await import('./' + 'more.ts');\n");
    await writeFile(join(root, `folded-${value}/probes/lib/more.ts`), `export default ${value};\n`);
    const code = await identifyProbeCode(source);
    hashes.push(code.uncovered?.length === 1 ? code.sha256 : `incomplete ${value}`);
  }

  expect(new Set(hashes).size).toBe(2);
});

test('a missing import yields no hash instead of a partial one', async () => {
  const source = await write('broken', `export * from './gone';\n`);

  expect((await identifyProbeCode(source)).sha256).toBeUndefined();
});
