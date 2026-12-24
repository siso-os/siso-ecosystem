import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { sha256 } from '../contract/contract.api.ts';
import { onePassStep, wake } from './index.ts';
import { liveBin, remembered } from './live.api.ts';

/** A stand-in for the program that says what the test tells it to and writes down what it was asked. judge-live.test.ts tries the real one.
 *  `after`: its exit from the second recall on. */
function standIn(t: TestContext, code: number, answer: string, after = code): { root: string; bin: string; asked: () => string[] } {
  const root = mkdtempSync(join(tmpdir(), 'live-')), bin = join(root, 'program'), log = join(root, 'asked');
  t.after(() => { rmSync(root, { recursive: true, force: true }); });
  writeFileSync(join(root, 'a.txt'), 'one');
  writeFileSync(bin, `#!${process.execPath}
const fs = require('node:fs'), [, word] = process.argv.slice(2), input = word === 'keep' ? fs.readFileSync(0, 'utf8') : '';
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify([word, input]) + '\\n');
const asked = fs.readFileSync(${JSON.stringify(log)}, 'utf8').split('recall').length - 1;
if (word === 'recall') { process.stdout.write(${JSON.stringify(answer)}); process.exitCode = asked > 1 ? ${after} : ${code}; }
`, { mode: 0o755 });
  return { root, bin, asked: () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : []) };
}

test('it is off until SISO_LIVE=1, and then the work is simply done', async (t) => {
  const before = process.env['SISO_LIVE'];
  delete process.env['SISO_LIVE'];
  t.after(() => { if (before !== undefined) process.env['SISO_LIVE'] = before; });
  assert.equal(await liveBin(process.cwd()), null);
  const { root } = standIn(t, 0, 'kept');
  assert.equal(remembered({ root, about: 'q', bin: null }, (eyes) => eyes.bytes('a.txt').toString()), 'one');
});

test('an answer that holds is given without the work', (t) => {
  const { root, bin } = standIn(t, 0, 'kept');
  assert.equal(remembered({ root, about: 'q', bin }, () => assert.fail('no work is needed')), 'kept');
});

test('an answer worked out is handed over with everything the work saw', (t) => {
  const { root, bin, asked } = standIn(t, 3, '');
  const got = remembered({ root, about: 'q', bin }, (eyes) =>
    [eyes.bytes('a.txt').toString(), eyes.there('b'), eyes.names('.').includes('a.txt')].join(' '));
  assert.equal(got, 'one false true');
  const [, kept = ''] = asked();
  assert.ok(kept.includes(sha256('one')));
  assert.match(kept, /^\["keep","bytes [0-9a-f]{64} a\.txt\\nthere no b\\nnames [0-9a-f]{64} \.\\n\\none false true"\]$/);
});

test('a kept answer that turns out wrong is not given, and the memory is told', (t) => {
  const said = t.mock.method(process.stderr, 'write', () => true);
  for (const [after, words] of [[4, ['recall', 'recall', 'differ']], [0, ['recall', 'recall', 'differ']], [3, ['recall', 'recall']]] as const) {
    const { root, bin, asked } = standIn(t, 4, 'kept', after), before = said.mock.callCount();
    assert.equal(remembered({ root, about: 'q', bin }, () => 'worked out'), 'worked out');
    assert.deepEqual(asked().map((l) => l.slice(2, 8)), words, 'one that no longer says it was right to forget it');
    const lines = said.mock.calls.slice(before).map((c) => String(c.arguments[0]));
    assert.deepEqual(lines, after === 3 ? [] : ['siso-live: the kept answer to "q" was wrong; this one was worked out\n']);
  }
});

test('work that fails keeps nothing, and a program that cannot start is no reason to fail', (t) => {
  const { root, bin, asked } = standIn(t, 3, '');
  assert.throws(() => remembered({ root, about: 'q', bin }, () => { throw new Error('broken'); }), /broken/);
  assert.equal(asked().length, 1);
  assert.equal(remembered({ root, about: 'q', bin: join(root, 'nothing') }, () => 'done'), 'done');
});

/** A program for `live serve` that does what the lines of shell say. */
function serving(t: TestContext, lines: string): { bin: string; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'wake-')), bin = join(dir, 'program');
  t.after(() => { rmSync(dir, { recursive: true, force: true }); });
  writeFileSync(bin, `#!/bin/sh\ncd "$(dirname "$0")" || exit 9\n${lines}\n`, { mode: 0o755 });
  return { bin, dir };
}

test('a memory counts as awake when it says so or one already runs, and not when it fails, is not there or says nothing', async (t) => {
  const env = { PATH: process.env['PATH'] };
  assert.equal(await wake(serving(t, 'echo ready >&2; exec sleep 3').bin, env), true);
  assert.equal(await wake(serving(t, 'exit 0').bin, env), true);
  assert.equal(await wake(serving(t, 'exit 1').bin, env), false);
  assert.equal(await wake(join(serving(t, 'exit 0').dir, 'nothing'), env), false);
  assert.equal(await wake(serving(t, 'exec sleep 3').bin, env), false, 'silent for a second');
});

test('it is started apart: in the home folder, in a group of its own, with the few settings it needs and no git ones', async (t) => {
  const { bin, dir } = serving(t, 'env > env; echo "$OLDPWD" > from; echo $$ > pid; ps -o pgid= -p $$ > group; echo ready >&2');
  const needed = { HOME: '/h', PATH: process.env['PATH'] ?? '', TMPDIR: '/t', LANG: 'C', XDG_CONFIG_HOME: '/x', SISO_LIVE_DIR: '/s' };
  assert.equal(await wake(bin, { ...needed, GIT_DIR: '/g', CI: undefined }), true);
  const read = (f: string): string => readFileSync(join(dir, f), 'utf8').trim(), got = read('env').split('\n');
  for (const [k, v] of Object.entries(needed)) assert.ok(got.includes(`${k}=${v}`), k);
  assert.ok(!got.some((l) => l.startsWith('GIT_') || l.includes('undefined')));
  assert.equal(read('from'), homedir());
  assert.equal(read('group'), read('pid'));
});

test('who wakes it does not wait for it to end', (t) => {
  const { bin, dir } = serving(t, 'echo $$ > pid; echo ready >&2; exec sleep 8');
  const code = `import { wake } from ${JSON.stringify(join(import.meta.dirname, 'index.ts'))};
    process.stdout.write(String(await wake(process.argv[1], process.env)));`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code, bin], { encoding: 'utf8', timeout: 20_000 });
  assert.equal(r.stdout, 'true', r.stderr);
  assert.ok(process.kill(Number(readFileSync(join(dir, 'pid'), 'utf8')), 'SIGTERM'), 'the program outlives who woke it');
});

test('without being told so, a step does not ask the memory', () => {
  assert.deepEqual([onePassStep('p').cmd[1], onePassStep('p', true).cmd[1]], ['check', 'live']);
});
