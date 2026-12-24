import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { sha256 } from '../contract/contract.api.ts';
import { liveBin, remembered } from './live.api.ts';

/** A stand-in for the program that says what the test tells it to and writes down what it was asked. judge-live.test.ts tries the real one. */
function standIn(t: TestContext, code: number, answer: string): { root: string; bin: string; asked: () => string[] } {
  const root = mkdtempSync(join(tmpdir(), 'live-')), bin = join(root, 'program'), log = join(root, 'asked');
  t.after(() => { rmSync(root, { recursive: true, force: true }); });
  writeFileSync(join(root, 'a.txt'), 'one');
  writeFileSync(bin, `#!${process.execPath}
const fs = require('node:fs'), [, word] = process.argv.slice(2), input = word === 'keep' ? fs.readFileSync(0, 'utf8') : '';
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify([word, input]) + '\\n');
if (word === 'recall') { process.stdout.write(${JSON.stringify(answer)}); process.exitCode = ${code}; }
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
  const { root, bin, asked } = standIn(t, 4, 'kept');
  assert.equal(remembered({ root, about: 'q', bin }, () => 'worked out'), 'worked out');
  assert.deepEqual(asked().map((l) => l.slice(2, 8)), ['recall', 'recall', 'differ']);
});

test('work that fails keeps nothing, and a program that cannot start is no reason to fail', (t) => {
  const { root, bin, asked } = standIn(t, 3, '');
  assert.throws(() => remembered({ root, about: 'q', bin }, () => { throw new Error('broken'); }), /broken/);
  assert.equal(asked().length, 1);
  assert.equal(remembered({ root, about: 'q', bin: join(root, 'nothing') }, () => 'done'), 'done');
});
