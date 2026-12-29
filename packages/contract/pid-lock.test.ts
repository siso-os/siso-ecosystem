import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { makeTmp } from '../../test-support/support.ts';
import { together } from '../../test-support/together.ts';
import { clearDead, isPidAlive, takePidLock, withPidLock } from './pid-lock.ts';

const deadPid = (): string => spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' }).stdout;

/** Four processes over the files `lock`, `inside` and `tally` of `dir`. */
const four = (dir: string, body: string): Promise<string[]> => together([[], [], [], []], `
const { takePidLock, withPidLock } = await import(${JSON.stringify(join(import.meta.dirname, 'pid-lock.ts'))});
const { closeSync, existsSync, openSync, readFileSync, rmSync, writeFileSync } = await import('node:fs');
const [lock, inside, tally] = ['lock', 'inside', 'tally'].map((n) => ${JSON.stringify(dir)} + '/' + n);
await go();
${body}`);

test('a live holder keeps the lock, a dead one loses it, and release leaves nothing behind', (t) => {
  const dir = makeTmp(t, 'pid-lock'), path = join(dir, 'lock');
  const first = takePidLock(path);
  assert.equal(first.ok, true);
  assert.equal(readFileSync(path, 'utf8'), `${process.pid}\n`);
  assert.deepEqual(takePidLock(path), { ok: false, error: `pid ${process.pid} holds ${path}` });
  if (first.ok) { first.value(); first.value(); } // let go twice: a file already gone is no error
  for (const left of [`${deadPid()}\n`, '', 'not a pid\n', '0\n', '-1\n']) {
    writeFileSync(path, left);
    const next = takePidLock(path);
    assert.equal(next.ok, true, `left behind: ${JSON.stringify(left)}`);
    if (next.ok) next.value();
  }
  assert.deepEqual(readdirSync(dir), []);
});

test('a holder this user may not signal is alive, and a path that can never be a lock says why', (t) => {
  const dir = makeTmp(t, 'pid-lock-odd'), said = (path: string): string => { const got = takePidLock(path); return got.ok ? 'taken' : got.error; };
  writeFileSync(join(dir, 'init'), '1\n');
  assert.equal(said(join(dir, 'init')), `pid 1 holds ${join(dir, 'init')}`);
  mkdirSync(join(dir, 'folder'));
  assert.match(said(join(dir, 'folder')), /^cannot take .*EISDIR.*, read$/);
  assert.match(said(join(dir, 'missing', 'lock')), /^cannot take .*ENOENT.* open /);
  symlinkSync(join(dir, 'nowhere'), join(dir, 'dangling'));
  assert.match(said(join(dir, 'dangling')), /changed hands 50 times without being free$/);
  assert.deepEqual(readdirSync(dir).toSorted(), ['dangling', 'folder', 'init']);
});

test('a process that died while clearing a dead lock is a refusal that names the file to remove', (t) => {
  const path = join(makeTmp(t, 'pid-lock-stuck'), 'lock');
  writeFileSync(path, `${deadPid()}\n`);
  writeFileSync(`${path}.clearing`, `${deadPid()}\n`);
  const got = takePidLock(path);
  assert.equal(got.ok, false);
  assert.match(got.ok ? '' : got.error, /remove .*lock\.clearing$/);
});

test('a lock taken by a live process since it was seen dead is left alone', (t) => {
  const path = join(makeTmp(t, 'pid-lock-since'), 'lock');
  writeFileSync(path, `${process.pid}\n`);
  assert.equal(clearDead(path), null);
  assert.equal(readFileSync(path, 'utf8'), `${process.pid}\n`);
  assert.equal(existsSync(`${path}.clearing`), false);
});

test('nobody ever sees a lock file that names nobody', async (t) => {
  const dir = makeTmp(t, 'pid-lock-seen');
  const said = await four(dir, `
let taken = 0, nameless = 0;
const start = performance.now(), until = start + 300, limit = start + 6_000;
while (performance.now() < until || (taken === 0 && performance.now() < limit)) {
  const got = takePidLock(lock);
  if (got.ok) { taken++; got.value(); continue; }
  for (let i = 0; i < 20; i++) try { if (readFileSync(lock, 'utf8') === '') nameless++; } catch {}
}
process.stdout.write(JSON.stringify([taken, nameless]));`);
  const rows = said.map((s) => JSON.parse(s) as [number, number]);
  assert.ok(rows.every(([taken]) => taken > 0), JSON.stringify(rows));
  assert.deepEqual(rows.map(([, nameless]) => nameless), [0, 0, 0, 0]);
});

test('four real processes, with every holder crashing, are never inside together', async (t) => {
  const dir = makeTmp(t, 'pid-lock-race');
  const said = await four(dir, `
const dead = ${JSON.stringify(deadPid())};
let entered = 0, together = 0;
const start = performance.now(), until = start + 700, limit = start + 6_000;
while (performance.now() < until || (entered < 26 && performance.now() < limit)) {
  if (!takePidLock(lock).ok) continue;
  entered++;
  try { closeSync(openSync(inside, 'wx')); } catch { together++; }
  rmSync(inside, { force: true });
  writeFileSync(lock, dead); // the holder dies here
}
process.stdout.write(JSON.stringify([entered, together]));`);
  const rows = said.map((s) => JSON.parse(s) as [number, number]);
  assert.ok(rows.reduce((n, [entered]) => n + entered, 0) > 100, `entered ${JSON.stringify(rows)}`);
  assert.deepEqual(rows.map(([, both]) => both), [0, 0, 0, 0]);
});

test('withPidLock waits its turn, so no count is lost; a holder that stays is an error, and a throw still releases', async (t) => {
  const dir = makeTmp(t, 'pid-lock-turns');
  await four(dir, `
for (let i = 0; i < 25; i++) withPidLock(lock, 4_000, () => {
  writeFileSync(tally, String((existsSync(tally) ? Number(readFileSync(tally, 'utf8')) : 0) + 1));
});`);
  assert.equal(readFileSync(join(dir, 'tally'), 'utf8'), '100');
  const path = join(dir, 'lock');
  assert.throws(() => withPidLock(path, 1, () => { throw new Error('work failed'); }), /work failed/);
  assert.equal(existsSync(path), false);
  writeFileSync(path, `${process.pid}\n`);
  const [stays] = await together([[]], `
const { withPidLock } = await import(${JSON.stringify(join(import.meta.dirname, 'pid-lock.ts'))});
await go();
try { withPidLock(${JSON.stringify(path)}, 2, () => 'never'); } catch (e) { process.stdout.write(e.message); }`);
  assert.equal(stays, `pid ${process.pid} holds ${path} (tried 2 times)`);
});

test('isPidAlive treats EPERM as alive and rejects ESRCH or non-positive/non-integer pids', () => {
  assert.equal(isPidAlive(process.pid), true);
  assert.equal(isPidAlive(1), true);
  assert.equal(isPidAlive(Number(deadPid())), false);
  for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) assert.equal(isPidAlive(bad), false);
  const eperm = Object.assign(new Error('kill EPERM'), { code: 'EPERM' });
  const esrch = Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' });
  assert.equal(isPidAlive(42, () => { throw eperm; }), true);
  assert.equal(isPidAlive(42, () => { throw esrch; }), false);
});
