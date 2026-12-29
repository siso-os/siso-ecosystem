import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { join } from 'node:path';
import { test } from 'node:test';
import { makeTmp } from '../../test-support/support.ts';
import { createFlightRecorder, emitReplayTest, parseFlightBundle, REDACTED, redactFlightData, type FlightRecorder } from './flight-recorder.ts';

// Joined at run time, so no credential-shaped literal is ever committed.
const PLANTED = {
  bearer: ['abcDEF123456', 'ghiJKL789'].join('.'),
  jwt: ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiIxMjM0NTY3ODkwIn0', 'c2lnbmF0dXJlLXZhbHVl'].join('.'),
  apiKey: ['sk', 'test', 'Zz9Yy8Xx7Ww6Vv5Uu4Tt3'].join('_'),
  github: ['ghp', 'a1B2c3D4e5'.repeat(4)].join('_'),
  password: 'hunter2-correct-horse',
  cookie: ['sid', 's3ss10n-value'].join('='),
  email: 'pat.doe@mail.example.org',
  pem: ['-----BEGIN PRIVATE', 'KEY-----\nMIIEplanted\n-----END PRIVATE', 'KEY-----'].join(' '),
  dbPass: 'pgp4ssw0rd',
};
const make = (maxEvents = 100, maxBytes = 100_000): FlightRecorder => {
  let clock = 1000;
  return createFlightRecorder({ maxEvents, maxBytes, now: () => { clock += 1; return clock; } });
};
const leaks = (text: string): string[] => Object.entries(PLANTED)
  .filter(([, v]) => text.includes(v) || text.includes(JSON.stringify(v).slice(1, -1))).map(([k]) => k);

test('the ring never grows past maxEvents, wraps in order, and counts what it let go', () => {
  const r = make(4);
  for (let i = 1; i <= 10_003; i++) {
    r.record({ kind: 'state', name: `s${i}`, data: { i } });
    assert.ok(r.size <= 4);
  }
  const b = r.snapshot('wrap');
  assert.deepEqual(b.events.map((e) => e.seq), [10_000, 10_001, 10_002, 10_003]);
  assert.deepEqual({ recorded: b.recorded, dropped: b.dropped }, { recorded: 10_003, dropped: 9_999 });
});

test('the ring never holds more than maxBytes, whatever the size of one event', () => {
  const r = make(1000, 2048);
  for (let i = 0; i < 500; i++) {
    r.record({ kind: 'job', name: 'job', data: Array.from({ length: i % 90 }, () => 'word') });
    assert.ok(r.bytes <= 2048 && r.bytes === r.snapshot('x').events.reduce((n, e) => n + Buffer.byteLength(JSON.stringify(e)), 0));
  }
  r.record({ kind: 'job', name: 'huge', data: Array.from({ length: 90 }, () => 'y '.repeat(500)) });
  assert.deepEqual(Object.keys(r.snapshot('x').events.at(-1)?.data ?? {}), ['oversizedBytes']);
  assert.throws(() => make(0), /INVALID_MAX_EVENTS/);
  assert.throws(() => make(1, 10), /INVALID_MAX_BYTES/);
});

test('no planted secret survives, however deep or in whatever form it arrives', () => {
  const r = make();
  const headers = { Authorization: `Bearer ${PLANTED.bearer}`, cookie: PLANTED.cookie, 'x-api-key': PLANTED.apiKey, accept: 'text/html' };
  r.record({ kind: 'http', name: `GET /reset?token=${PLANTED.apiKey}&page=2`, data: { a: [{ b: { c: { headers } } }] } });
  r.record({ kind: 'http', name: 'raw headers', data:
    { rawHeaders: ['Accept', 'text/html', 'Cookie', PLANTED.cookie], list: [{ name: 'set-cookie', value: PLANTED.cookie }] } });
  r.record({ kind: 'http', name: 'body as text', data: JSON.stringify({ user: { password: PLANTED.password, email: PLANTED.email }, keep: 'yes' }) });
  r.record({ kind: 'http', name: 'body in a body', data: JSON.stringify({ body: JSON.stringify({ password: PLANTED.password }) }) });
  r.record({ kind: 'db', name: 'connect', data: new Map([['url', `postgres://app:${PLANTED.dbPass}@db.example.org/app`]]) });
  const cause = new Error(`jwt ${PLANTED.jwt} for ${PLANTED.email}`);
  r.record({ kind: 'error', name: 'boom', data: new Error(`Cookie: ${PLANTED.cookie}\npush failed with ${PLANTED.github}`, { cause }) });
  r.record({ kind: 'state', name: 'keys', data:
    { note: `x ${PLANTED.pem} y`, [PLANTED.email]: 1, env: `API_KEY=${PLANTED.apiKey} PASSWORD='${PLANTED.password}'` } });
  r.record({ kind: 'state', name: 'cut', data: `${'w '.repeat(8190)}${PLANTED.pem}` });
  const text = JSON.stringify(r.snapshot(`crash for ${PLANTED.email}`));
  assert.deepEqual(leaks(text), []);
  assert.ok(text.includes('text/html') && text.includes('page=2') && text.includes('keep'), 'what is not secret stays readable');
  assert.equal(leaks(JSON.stringify(PLANTED)).length, Object.keys(PLANTED).length, 'the leak check itself can see every planted secret');
});

test('extra redactors run, one that throws hides the value, and hostile objects do not break the recorder', () => {
  const extra = [(s: string): string => s.replace(/CUST-\d+/g, REDACTED)];
  assert.deepEqual(redactFlightData({ id: 'CUST-42 ok' }, extra), { id: `${REDACTED} ok` });
  assert.equal(redactFlightData('visible', [() => { throw new Error('bad redactor'); }]), '[REDACTION_FAILED]');
  const loop: Record<string, unknown> = { n: 1n, f: () => 1, u: undefined, nan: Number.NaN, at: new Date(0), raw: Buffer.from('secret') };
  loop['self'] = loop;
  assert.deepEqual(redactFlightData(loop), {
    at: '1970-01-01T00:00:00.000Z', f: '[function]', n: '1', nan: 'NaN', raw: '[6 bytes]', self: '[CIRCULAR]', u: null,
  });
  assert.equal(redactFlightData({ get x(): string { throw new Error('getter'); } }), '[REDACTION_FAILED]');
  const polluted = redactFlightData(JSON.parse('{"__proto__":{"admin":true}}'));
  assert.equal(JSON.stringify(polluted), '{"[__proto__]":{"admin":true}}');
});

test('a snapshot is deterministic, ignores key order, and an edited bundle is refused', () => {
  const run = (data: unknown): string => {
    const r = make();
    r.record({ kind: 'db', name: 'q', data });
    return JSON.stringify(r.snapshot('same'));
  };
  const text = run({ a: 1, b: 2 });
  assert.equal(run({ b: 2, a: 1 }), text);
  assert.equal(JSON.stringify(parseFlightBundle(text)), text);
  assert.throws(() => parseFlightBundle(text.replace('"a":1', '"a":9')), /FLIGHT_BUNDLE_DIGEST_MISMATCH/);
  assert.throws(() => parseFlightBundle('{}'), /NOT_A_FLIGHT_BUNDLE/);
});

test('the emitted test parses, fails on the handler that crashed, and passes on the fixed one', (t) => {
  const r = make();
  r.record({ kind: 'http', name: 'POST /cart', data: { qty: 2, note: '`${1}` */ \u2028 "quoted"' } });
  r.record({ kind: 'job', name: 'price', data: { qty: 0 } });
  r.record({ kind: 'error', name: 'RangeError', data: { message: 'division by zero' } });
  const source = emitReplayTest(r.snapshot('nightly crash\n"); process.exit(0); ("'), { module: './handler.ts', handler: 'onEvent' });
  assert.ok(stripTypeScriptTypes(source).includes('captured'));
  const dir = makeTmp(t), file = join(dir, 'replay.test.ts');
  writeFileSync(file, source);
  const env = { PATH: process.env['PATH'] ?? '', TZ: 'UTC' };
  const runWith = (body: string): { readonly status: number | null; readonly out: string } => {
    writeFileSync(join(dir, 'handler.ts'), `export function onEvent(e: { readonly data: unknown }): void { const d = e.data as { qty: number }; ${body} }\n`);
    const ran = spawnSync(process.execPath, ['--test', '--test-reporter=tap', file], { encoding: 'utf8', env, cwd: dir });
    return { status: ran.status, out: ran.stdout };
  };
  const broken = runWith(`if (d.qty === 0) throw new RangeError('division by zero');`);
  assert.equal(broken.status, 1);
  assert.match(broken.out, /event 2 \(job price\) broke the handler/);
  const fixed = runWith('void d.qty;');
  assert.equal(fixed.status, 0, fixed.out);
  assert.match(fixed.out, /# pass 1/);
  assert.throws(() => emitReplayTest(r.snapshot('x'), { module: './h.ts', handler: 'a; b' }), /INVALID_HANDLER_NAME/);
  assert.throws(() => emitReplayTest(make().snapshot('x'), { module: './h.ts' }), /NOTHING_TO_REPLAY/);
});
