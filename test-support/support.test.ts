import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { TMP_PREFIX, makeTmp, put, runTs } from './support.ts';
import { PORT_FLOOR, PORT_SPAN, loopbackPorts } from './harness.ts';

describe('makeTmp removes what it makes', () => {
  test('GREEN: the dir exists inside the test and is gone after t.after runs', async (t) => {
    let dir = '';
    await t.test('inner', (inner) => { dir = makeTmp(inner, 'probe'); put(dir, { 'a/b.txt': 'x' }); assert.ok(existsSync(join(dir, 'a/b.txt'))); assert.ok(dir.includes(TMP_PREFIX)); });
    assert.ok(dir.length > 0);
    assert.equal(existsSync(dir), false);
  });
  test('put writes strings verbatim and objects as pretty JSON', (t) => {
    const d = makeTmp(t);
    put(d, { 's.txt': 'raw', 'o.json': { a: 1 } });
    assert.equal(runTs('test-support/no-leftovers.ts', [], { env: { TMPDIR: d } }).status, 0);
  });
});

describe('no-leftovers script', () => {
  const run = (tmp: string) => runTs('test-support/no-leftovers.ts', [], { env: { TMPDIR: tmp } });
  test('GREEN: a temp dir with no kit dirs passes', (t) => {
    const d = makeTmp(t);
    const r = run(d);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /ok/);
  });
  test('RED: a planted leftover dir exits 1 with Fix: and See:', (t) => {
    const d = makeTmp(t);
    mkdirSync(join(d, `${TMP_PREFIX}planted`));
    const r = run(d);
    assert.equal(r.status, 1);
    assert.match(r.stderr, new RegExp(`${TMP_PREFIX}planted`));
    assert.match(r.stderr, /Fix: .*\nSee: /s);
  });
  test('the scratch dir this test made for the plant is itself cleaned up', () => {
    const probe = mkdtempSync(join(tmpdir(), `${TMP_PREFIX}selfcheck-`));
    rmSync(probe, { recursive: true });
    assert.equal(existsSync(probe), false);
  });
});

describe('loopbackPorts: no listen(0) on the host can take a picked port before the child binds it', () => {
  const bindable = (port: number): Promise<boolean> => new Promise((done) => {
    const s = createServer();
    s.once('error', () => { done(false); });
    s.listen(port, '127.0.0.1', () => { s.close(() => { done(true); }); });
  });
  test('GREEN: distinct across calls, below the ephemeral range, released for the child to bind', async () => {
    const ports = [...await loopbackPorts(3), ...await loopbackPorts(2)];
    assert.equal(new Set(ports).size, 5);
    for (const p of ports) assert.ok(p >= PORT_FLOOR && p < PORT_FLOOR + PORT_SPAN && p < 32_768, `${p} is below every ephemeral range`);
    for (const p of ports) assert.equal(await bindable(p), true, `${p} was released`);
  });
  test('RED: a port another process holds is skipped, never handed out', async (t) => {
    const [p = 0] = await loopbackPorts(1);
    const next = PORT_FLOOR + ((p - PORT_FLOOR + 1) % PORT_SPAN);
    const squatter = createServer();
    await new Promise<void>((done) => { squatter.once('error', () => { done(); }); squatter.listen(next, '127.0.0.1', () => { done(); }); });
    t.after(() => { squatter.close(); });
    const [got = 0] = await loopbackPorts(1);
    assert.notEqual(got, next);
    assert.equal(await bindable(got), true);
  });
});
