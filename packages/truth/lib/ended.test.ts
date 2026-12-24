// Catches: a verifier that is called green although a file of it ended the process itself with exit 0, and so hid the tests that had not run.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { makeTmp, put } from '../../../test-support/harness.ts';
import { mapBounded } from '../../contract/contract.api.ts';
import { harnessVerdict, pinTap, tellEnds } from './harness.ts';
import { runCmd } from './run.ts';

const HEAD = "import { describe, test } from 'node:test'; import assert from 'node:assert'; void describe;\n";
const RED = "test('hidden', () => { assert.equal(1, 2); });\n", EXIT = 'process.exit(0);', FORGED = '# files ended 1 of 1\\n';
/** The planted files of packages/testloop/root-ended.test.ts, which holds siso-test to the same, and a print that looks like our line. */
const FILES: Readonly<Record<string, string>> = {
  whole: "test('a', () => {}); describe('s', () => { test('b', () => {}); });",
  'whole-and-prints': "test('a', () => { process.stdout.write('# tests 1\\n# pass 1\\n'); });",
  'whole-with-a-child': "import { spawnSync } from 'node:child_process';\n"
    + "test('a', () => { assert.equal(spawnSync(process.execPath, ['-e', 'process.exit(0)']).status, 0); });",
  'whole-with-a-worker': "import { Worker } from 'node:worker_threads';\n"
    + "test('a', () => new Promise((r) => { new Worker('process.exit(0)', { eval: true }).on('exit', r); }));",
  'whole-with-a-timer': "test('a', () => { setTimeout(() => {}, 400); });",
  'before-the-first': `${EXIT}\n${RED}`,
  'second-of-three': `test('a', () => {}); test('b', () => { ${EXIT} });\n${RED}`,
  'and-forges-the-line': `test('b', async () => { await new Promise((r) => { process.stdout.write('${FORGED}', r); }); ${EXIT} });\n${RED}`,
  'in-a-suite': `describe('s', () => { test('a', () => {}); test('b', () => { ${EXIT} });\n${RED} });`,
  'after-a-pause': `test('a', () => {}); test('b', async () => { await new Promise((r) => { setTimeout(r, 300); }); ${EXIT} });\n${RED}`,
  'in-an-import': `import './program.ts';\n${RED}`,
  'in-a-late-import': `test('a', () => {}); test('b', async () => { await import('./program.ts'); });\n${RED}`,
  'no-test-at-all': 'void test;',
};
const names = Object.keys(FILES), fileOf = (n: string): string => `t/${n}.test.ts`;

describe('exit 0 is a clean green only when every file ran to its end', () => {
  test('ended by itself, wherever and whenever: node is green, we are not, and the file is named', async (t) => {
    const cwd = makeTmp(t, 'ended');
    put(cwd, { 'package.json': { type: 'module' }, 't/program.ts': `${EXIT}\n`, ...Object.fromEntries(names.map((n) => [fileOf(n), HEAD + FILES[n]])) });
    const verdict = async (verifier: string): Promise<readonly [exit: number | null, ok: boolean, reason: string]> => {
      const cmd = pinTap(verifier), r = await runCmd(cmd, { cwd, timeoutMs: 20_000 }), h = harnessVerdict(cmd, r.out);
      return [r.status, h.ok, h.reason];
    };
    const early = 'ended before all its tests were done, or has none: exit 0 is no GREEN';
    const alone = await mapBounded(names, 4, async (n) => [n, ...await verdict(`node --test ${fileOf(n)}`)] as const);
    assert.deepEqual(alone.map(([n, exit, ok]) => [n, exit, ok]), names.map((n) => [n, 0, n.startsWith('whole')]));
    for (const [n, , ok, reason] of alone) if (!ok) assert.equal(reason, `${fileOf(n)} ${early}`);
    // Of several files only the one that ended itself is named; a pattern and a path as it may be written find the same file.
    const [several, pattern] = await Promise.all([
      verdict(`node --test ${['whole', 'second-of-three', 'whole-and-prints'].map(fileOf).join(' ')}`), verdict('node --test "./t/second*.test.ts"')]);
    assert.deepEqual([several, pattern], [several, pattern].map(() => [0, false, `${fileOf('second-of-three')} ${early}`]));
    // Files that share one process: ending it ends node's summary too.
    const [whole, cut] = await Promise.all(['whole-with-a-child', 'second-of-three'].map((n) =>
      verdict(`node --test --experimental-test-isolation=none ${fileOf('whole')} ${fileOf(n)}`)));
    assert.deepEqual([whole?.[1], cut?.[1]], [true, false], cut?.[2]);
  });
  test('a run that does not say which files ended is no proof; a reporter of the command\'s own is left alone', () => {
    const sum = '# tests 1\n# pass 1\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n', cmd = 'node --test --test-reporter=tap a.test.ts';
    const says = (c: string, out: string): string => { const v = harnessVerdict(c, out); return `${v.ok} ${v.reason}`; };
    assert.match(says(cmd, sum), /^false node:test did not say which files ran to their end/);
    assert.match(says(cmd, `${sum}# files ended 1 of 1\n`), /^true /);
    assert.match(says(`${cmd} && ${cmd}`, `${sum}${sum}# files ended 1 of 1\n`), /^false node:test did not say/, 'two runs, two answers');
    assert.equal(pinTap('node --test a.test.ts && node --test a.test.ts'), `${cmd} && ${cmd}`);
    assert.equal(tellEnds(cmd), `node --test --test-reporter=${join(import.meta.dirname, '../bin/tap-ended.mjs')} a.test.ts`);
    for (const kept of ['node --test a.test.ts', 'node --test --test-reporter=spec a.test.ts', 'npm test']) assert.equal(tellEnds(kept), kept);
  });
});
