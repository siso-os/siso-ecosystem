// Catches: a file that is called green although it ended the process itself with exit 0, and so hid the tests that had not run or had failed.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { makeTmp, put } from '../../test-support/harness.ts';
import { mapBounded } from '../contract/contract.api.ts';
import { invoke } from './exec.ts';
import { parseEvents } from './parse.ts';
import { eventLine } from './reporter.ts';

const HEAD = "import { describe, test } from 'node:test'; import assert from 'node:assert'; void describe;\n";
const RED = "test('hidden', () => { assert.equal(1, 2); });\n", EXIT = 'process.exit(0);';
const FILES: Readonly<Record<string, string>> = {
  whole: "test('a', () => {}); describe('s', () => { test('b', () => {}); });",
  'whole-and-prints': "test('a', () => { process.stdout.write('# tests 1\\n# pass 1\\n'); });",
  // Healthy, though something ends itself with 0 or is still going when the tests are done.
  'whole-with-a-child': "import { spawnSync } from 'node:child_process';\n"
    + "test('a', () => { assert.equal(spawnSync(process.execPath, ['-e', 'process.exit(0)']).status, 0); });",
  'whole-with-a-worker': "import { Worker } from 'node:worker_threads';\n"
    + "test('a', () => new Promise((r) => { new Worker('process.exit(0)', { eval: true }).on('exit', r); }));",
  'whole-with-a-timer': "test('a', () => { setTimeout(() => {}, 400); });",
  'before-the-first': `${EXIT}\n${RED}`,
  'second-of-three': `test('a', () => {}); test('b', () => { ${EXIT} });\n${RED}`,
  'in-a-suite': `describe('s', () => { test('a', () => {}); test('b', () => { ${EXIT} });\n${RED} });`,
  'after-a-pause': `test('a', () => {}); test('b', async () => { await new Promise((r) => { setTimeout(r, 300); }); ${EXIT} });\n${RED}`,
  'in-an-import': `import './program.ts';\n${RED}`,
  'in-a-late-import': `test('a', () => {}); test('b', async () => { await import('./program.ts'); });\n${RED}`,
  'after-the-last': `import { after } from 'node:test'; test('a', () => {}); after(() => { ${EXIT} });`,
  'from-a-timer': `setTimeout(() => { ${EXIT} }, 100); test('a', () => new Promise((r) => { setTimeout(r, 5000); }));\n${RED}`,
};
const names = Object.keys(FILES), whole = names.filter((n) => n.startsWith('whole'));
const fileOf = (n: string): string => `t/${n}.test.ts`;

test('a file is green only when its root test ended: ending the process with exit 0 is red, wherever and whenever', async (t) => {
  const root = makeTmp(t, 'root-ended');
  put(root, { 'package.json': { type: 'module' }, 't/program.ts': `${EXIT}\n`, ...Object.fromEntries(names.map((n) => [fileOf(n), HEAD + FILES[n]])) });
  const o = { root, reporter: join(import.meta.dirname, 'reporter.ts'), timeoutMs: 20_000, tracer: null, scratch: root };
  const alone = await mapBounded(names, 4, async (n) => (await invoke({ files: [fileOf(n)], isolation: 'process' }, o)).results);
  const said = alone.flat();
  assert.deepEqual(said.filter((r) => r.ok).map((r) => r.file), whole.map(fileOf));
  for (const r of said.filter((x) => !x.ok)) assert.match(r.errors[0] ?? '', /^the process ended before all its tests were done: exit 0 is no green$/, r.file);
  // Files in one process: when one ends it, nobody knows of any of them whether it was done.
  const shared = await mapBounded(['whole', 'second-of-three', 'in-an-import', 'after-a-pause'], 4, async (n) =>
    (await invoke({ files: [fileOf('whole-and-prints'), fileOf(n)], isolation: 'none' }, o)).results.map((r) => r.ok));
  assert.deepEqual(shared, [[true, true], [false, false], [false, false], [false, false]]);
  // Several files under one `node --test`: only the one that ended itself is red.
  const several = await invoke({ files: [fileOf('whole'), fileOf('second-of-three')], isolation: 'process' }, o);
  assert.deepEqual(several.results.map((r) => r.ok), [true, false]);
});

test('a file\'s own end travels from node\'s event to the runner, and nothing else passes for one', () => {
  const at = (type: string): unknown => ({ type, data: { file: '/r/a.test.ts', name: 'a' } });
  const kinds = (types: readonly string[]): string[] => parseEvents(types.map((x) => eventLine(at(x))).join('')).map((e) => `${e.t} ${e.file}`);
  assert.deepEqual(kinds(['test:pass', 'test:summary']), ['pass /r/a.test.ts', 'end /r/a.test.ts']);
  assert.deepEqual(kinds(['test:enqueue', 'test:complete', 'test:diagnostic']), []);
  assert.deepEqual(parseEvents('{"t":"begin","file":"/r/a.test.ts"}\n{"t":"end"}\n').map((e) => [e.t, e.file]), [['end', '']]);
});
