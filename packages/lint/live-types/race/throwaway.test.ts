// What the races may delete and kill. Nothing here deletes or kills anything but folders of this test: the refusals get a pretend one.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync,
  symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { makeTmp } from '../../../../test-support/harness.ts';
import { clear, end, removeIn, residentsOf, throwaway } from './throwaway.ts';

const HERE = fileURLToPath(new URL('.', import.meta.url)), TEMP = realpathSync(tmpdir());

test('clear: a folder that this run was given, once, with what is shut in it', () => {
  const dir = throwaway('lint-race-'), shut = join(dir, 'shut');
  assert.equal(dirname(dir), TEMP);
  assert.equal(realpathSync(dir), dir);
  mkdirSync(join(shut, 'deep'), { recursive: true, mode: 0o700 });
  writeFileSync(join(shut, 'deep/f'), 'x', { mode: 0 });
  chmodSync(shut, 0);
  clear(dir);
  assert.equal(existsSync(dir), false);
  mkdirSync(dir);
  const del: string[] = [];
  assert.throws(() => { clear(dir, (d) => { del.push(d); }); }, /this run did not make it/);
  rmdirSync(dir);
  assert.equal(del.length, 0);
});

test('clear: every other folder is refused before anything is touched', (t) => {
  const del: string[] = [], no = (dir: string, why: RegExp): void => { assert.throws(() => { clear(dir, (d) => { del.push(d); }); }, why, dir); };
  const mine = throwaway('live-'), other = realpathSync(makeTmp(t, 'throwaway')), inside = join(mine, 'live-abc123');
  mkdirSync(inside);
  const link = join(TEMP, `lint-race-${basename(mine).slice(-3)}abc`);
  no('/', /not directly inside the temp folder|no name of ours/);
  no(TEMP, /not directly inside the temp folder/);
  no(dirname(TEMP), /not directly inside the temp folder/);
  no(homedir(), /leads elsewhere|not directly inside the temp folder/);
  // The mutation tool works in a folder of its own, directly inside the temp folder.
  no(process.cwd(), /not directly inside the temp folder|no name of ours/);
  no('', /no whole path/);
  no('.', /no whole path/);
  no(basename(mine), /no whole path/);
  no(`${mine}/`, /leads elsewhere/);
  no(`${mine}/..`, /leads elsewhere/);
  no(inside, /not directly inside the temp folder/);
  no(other, /no name of ours/);
  for (const to of [HERE, mine]) {
    symlinkSync(to, link);
    try { no(link, /leads elsewhere/); } finally { unlinkSync(link); }
  }
  // Ours, but it was moved and something else took its place.
  renameSync(mine, `${mine}-moved`);
  symlinkSync(HERE, mine);
  try { no(mine, /leads elsewhere/); } finally { unlinkSync(mine); renameSync(`${mine}-moved`, mine); }
  assert.equal(del.length, 0);
  clear(mine, (d) => { del.push(d); });
  assert.deepEqual(del, [mine]);
  rmdirSync(inside);
  rmdirSync(mine);
});

test('removeIn: what is in the tree, never the tree or anything beside it', (t) => {
  const tree = makeTmp(t, 'tree'), del: string[] = [];
  for (const f of ['', '.', './', '..', '../x', 'a/..', 'a/../..', '/', tree, dirname(tree)])
    assert.throws(() => { removeIn(tree, f, (p) => { del.push(p); }); }, /refused to delete/, f);
  assert.throws(() => { removeIn('', 'a', (p) => { del.push(p); }); }, /refused to delete/);
  assert.equal(del.length, 0);
  mkdirSync(join(tree, 'a/..b'), { recursive: true });
  writeFileSync(join(tree, '..c'), 'x');
  removeIn(tree, '..c');
  removeIn(tree, 'a');
  assert.deepEqual(readdirSync(tree), []);
});

test('end: one process, never a group or everything; residentsOf: only a whole path', async () => {
  const killed: number[] = [], kill = (pid: number, signal: string): void => { assert.equal(signal, 'SIGKILL'); killed.push(pid); };
  for (const pid of [undefined, 0, -1, 1, -5, Number.NaN, 2.5, process.pid]) assert.throws(() => { end(pid, kill); }, /refused to kill/, String(pid));
  assert.equal(killed.length, 0);
  end(2, kill);
  assert.deepEqual(killed, [2]);
  const child = spawn('sleep', ['30'], { stdio: 'ignore' }), gone = once(child, 'exit');
  end(child.pid);
  assert.deepEqual(await gone, [null, 'SIGKILL']);
  for (const c of ['', ' serve', 'serve', 'serve ', 'serve /', 'serve /tmp', 'serve tree/x']) await assert.rejects(residentsOf(c), /refused to look for/, c);
  assert.deepEqual(await residentsOf(join(TEMP, 'no-such-program serve')), []);
});

test('no other file of the races deletes a folder or kills by number', () => {
  for (const f of readdirSync(HERE).filter((n) => n.endsWith('.ts') && !n.endsWith('.test.ts') && n !== 'throwaway.ts')) {
    const text = readFileSync(join(HERE, f), 'utf8');
    assert.doesNotMatch(text, /rmSync\([^;]*recursive|rm -r|chmod'|mkdtempSync|pgrep|pkill|(?:clear|end|removeIn)\([^;]*dirname/, f);
    for (const [kill] of text.matchAll(/process\.kill\([^)]*\)/g)) assert.equal(kill, 'process.kill(pid, 0)', f);
  }
});
