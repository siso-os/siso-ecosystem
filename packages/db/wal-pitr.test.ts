import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test, type TestContext } from 'node:test';
import { must } from '../../test-support/support.ts';
import { signSigV4, type RemoteCacheConfig } from '../testloop/index.ts';
import {
  BACKUP_MANIFEST_SCHEMA, checkRowLossGate, createPitrArchive, isWalName, manifestName, openBackup, parseBackupManifest, PitrError, sealBackup, storeBackup,
  verifyBackupManifest, type BackupVerification, type PitrArchive, type PitrKeys,
} from './wal-pitr.ts';

const SEGMENT = '000000010000000000000001', NEXT = '000000010000000000000002';
const ring = (current: string, ...ids: readonly string[]): PitrKeys =>
  ({ current, keys: new Map([current, ...ids].map((id) => [id, createHash('sha256').update(id).digest()])) });
const KEYS = ring('k1');
const NOW = new Date('2026-05-01T12:00:00Z');
const code = (want: string) => (e: unknown): boolean => { assert.ok(e instanceof PitrError, String(e)); assert.equal(e.code, want, e.message); return true; };

type Fault = 'corrupt' | 'cut' | 'swallow' | 'refuse' | 'hang-up' | 'race';
interface Store {
  readonly archive: PitrArchive; readonly objects: Map<string, Buffer>; readonly methods: string[]; readonly remote: RemoteCacheConfig;
  fault: Fault | null;
}

/** An S3 that checks signatures, honours If-None-Match, always answers with the ETag of what it was sent, and can be told to misbehave. */
async function store(t: TestContext, keys = KEYS): Promise<Store> {
  const objects = new Map<string, Buffer>(), methods: string[] = [];
  const state: { fault: Fault | null } = { fault: null };
  const secretAccessKey = randomBytes(16).toString('hex');
  let remote: RemoteCacheConfig = { endpoint: '', bucket: 'wal', accessKeyId: 'test-id', secretAccessKey, prefix: 'pg', timeoutMs: 5000 };
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => { chunks.push(c); });
    req.on('end', () => {
      const body = Buffer.concat(chunks), url = must(req.url), method = req.method === 'PUT' ? 'PUT' : 'GET', name = url.replace('/wal/pg/', '');
      methods.push(`${method} ${name}`);
      const at = String(req.headers['x-amz-date']).replace(/^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/, '$1-$2-$3T$4:$5:$6Z');
      const signed = signSigV4(remote, method, url.replace('/wal/', ''), body, new Date(at));
      if (req.headers.authorization !== signed.headers['authorization']) { res.writeHead(403).end(); return; }
      if (state.fault === 'refuse') { res.writeHead(503).end('slow down'); return; }
      if (method === 'PUT') {
        if (state.fault === 'race') objects.set(name, sealBackup(name, Buffer.from('the other writer'), keys));
        if (objects.has(name) && req.headers['if-none-match'] === '*') { res.writeHead(412).end(); return; }
        const kept = Buffer.from(body);
        if (state.fault === 'corrupt') kept[kept.length - 1] = must(kept.at(-1)) ^ 1;
        if (state.fault !== 'swallow') objects.set(name, state.fault === 'cut' ? kept.subarray(0, -1) : kept);
        res.writeHead(200, { etag: `"${createHash('sha256').update(body).digest('hex')}"` }).end();
        return;
      }
      const found = objects.get(name);
      if (found && state.fault === 'hang-up') {
        res.writeHead(200, { 'content-length': found.length });
        res.write(found.subarray(0, 10), () => { res.destroy(); });
        return;
      }
      res.writeHead(found ? 200 : 404).end(found);
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  remote = { ...remote, endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
  return Object.assign(state, { archive: createPitrArchive({ remote, keys, now: () => NOW }), objects, methods, remote });
}

test('an envelope opens only whole, unchanged, under its own name and with its own key', () => {
  const plain = randomBytes(1000), sealed = sealBackup(SEGMENT, plain, KEYS);
  assert.deepEqual(openBackup(SEGMENT, sealed, KEYS), plain);
  assert.equal(openBackup(SEGMENT, sealBackup(SEGMENT, Buffer.alloc(0), KEYS), KEYS).length, 0);
  assert.ok(!sealed.includes(plain.subarray(0, 16)));
  assert.notDeepEqual(sealBackup(SEGMENT, plain, KEYS), sealed, 'the same bytes never seal the same way twice');
  for (let at = 0; at < sealed.length; at++) {
    const bent = Buffer.from(sealed);
    bent[at] = must(bent[at]) ^ 1;
    assert.throws(() => openBackup(SEGMENT, bent, KEYS), PitrError, `byte ${at}`);
  }
  for (const size of [0, 5, 20, 60, sealed.length - 1]) assert.throws(() => openBackup(SEGMENT, sealed.subarray(0, size), KEYS), PitrError, `${size} bytes`);
  assert.throws(() => openBackup(NEXT, sealed, KEYS), code('WRONG_FILE'));
  assert.throws(() => openBackup(SEGMENT, sealed, ring('k2')), code('UNKNOWN_KEY'));
  assert.throws(() => openBackup(SEGMENT, sealed, { current: 'k1', keys: new Map([['k1', randomBytes(32)]]) }), code('DECRYPT_FAILED'));
  assert.throws(() => sealBackup(SEGMENT, plain, { current: 'k1', keys: new Map([['k1', randomBytes(16)]]) }), code('BAD_KEY'));
  assert.deepEqual(openBackup(SEGMENT, sealed, ring('k2', 'k1')), plain, 'an old key still opens after a new one took over');
});

test('knows the names PostgreSQL archives', () => {
  for (const name of [SEGMENT, `${SEGMENT}.partial`, `${SEGMENT}.00000028.backup`, '00000002.history']) assert.ok(isWalName(name), name);
  for (const name of ['', '../x', `${SEGMENT}/..`, SEGMENT.slice(1), `${SEGMENT}\n`, 'backup_label']) assert.ok(!isWalName(name), name);
});

test('stores a file sealed, reads all of it back, and leaves an existing one alone', async (t) => {
  const s = await store(t), wal = randomBytes(300_000);
  assert.equal(await s.archive.put(SEGMENT, wal), 'stored');
  assert.deepEqual(s.methods, [`GET ${SEGMENT}`, `PUT ${SEGMENT}`, `GET ${SEGMENT}`]);
  assert.ok(!must(s.objects.get(SEGMENT)).includes(wal.subarray(0, 32)), 'nothing readable left the machine');
  assert.deepEqual(await s.archive.get(SEGMENT), wal);
  assert.equal(await s.archive.get(NEXT), null);
  const kept = s.objects.get(SEGMENT);
  assert.equal(await s.archive.put(SEGMENT, wal), 'already');
  await assert.rejects(s.archive.put(SEGMENT, randomBytes(10)), code('CONFLICT'));
  assert.equal(s.objects.get(SEGMENT), kept);
  await assert.rejects(s.archive.put('../escape', wal), code('BAD_NAME'));
  s.fault = 'race';
  await assert.rejects(s.archive.put(NEXT, wal), code('CONFLICT'));
});

test('an upload the archive claims to have, and does not, is never called stored', async (t) => {
  const wal = randomBytes(5000);
  for (const fault of ['corrupt', 'cut', 'swallow', 'refuse'] as const) {
    const s = await store(t);
    s.fault = fault;
    // The PUT is answered with 200 and the right ETag, except when it is refused.
    await assert.rejects(s.archive.put(SEGMENT, wal), code(fault === 'refuse' ? 'STORAGE_FAILED' : 'READ_BACK_MISMATCH'), fault);
  }
});

test('an outage while restoring is an error, never the end of the WAL', async (t) => {
  const s = await store(t);
  await s.archive.put(SEGMENT, randomBytes(5000));
  for (const fault of ['refuse', 'hang-up'] as const) { s.fault = fault; await assert.rejects(s.archive.get(SEGMENT), code('STORAGE_FAILED'), fault); }
  s.fault = null;
  const badKey = createPitrArchive({ remote: { ...s.remote, secretAccessKey: 'wrong' }, keys: KEYS, now: () => NOW });
  await assert.rejects(badKey.get(SEGMENT), code('STORAGE_FAILED'));
  const nowhere = createPitrArchive({ remote: { ...s.remote, endpoint: 'http://127.0.0.1:1' }, keys: KEYS });
  await assert.rejects(nowhere.get(SEGMENT), code('STORAGE_FAILED'));
});

const TABLES = { orders: 1000, people: 50, empty: 0 };
const backup = (s: Store, tables: Readonly<Record<string, number>> = TABLES, id = 'b1') => storeBackup(s.archive, {
  backupId: id, createdAt: new Date(NOW.getTime() - 3_600_000), tables,
  files: new Map([[`backup/${id}/base`, randomBytes(4000)], [`backup/${id}/globals`, Buffer.from('CREATE ROLE')]]),
});
const verify = (s: Store, id = 'b1', maxAgeMs = 7_200_000): Promise<BackupVerification> => verifyBackupManifest(s.archive, id, { now: NOW, maxAgeMs });

test('a good backup verifies by reading every byte, and the gate opens', async (t) => {
  const s = await store(t);
  const manifest = await backup(s);
  assert.equal(s.methods.findLast((m) => m.startsWith('PUT')), `PUT ${manifestName('b1')}`, 'the manifest is written last');
  const v = await verify(s);
  assert.deepEqual(v, { ok: true, manifest, filesRead: 2, bytesRead: 4011, findings: [] });
  assert.deepEqual(checkRowLossGate(TABLES, v), { allowed: true, reasons: [], losses: [] });
});

test('every kind of damage is found, named and closes the gate', async (t) => {
  const base = 'backup/b1/base';
  const damage: readonly (readonly [string, (s: Store) => void])[] = [
    ['missing', (s) => { s.objects.delete(base); }],
    ['decrypt', (s) => { const b = must(s.objects.get(base)); b[b.length - 1] = must(b.at(-1)) ^ 1; }],
    ['decrypt', (s) => { s.objects.set(base, must(s.objects.get(base)).subarray(0, -1)); }],
    ['checksum', (s) => { s.objects.set(base, sealBackup(base, randomBytes(4000), KEYS)); }],
    ['checksum', (s) => { s.objects.set(base, must(s.objects.get('backup/b1/globals'))); }],
    ['missing', (s) => { s.objects.delete(manifestName('b1')); }],
    ['manifest', (s) => { s.objects.set(manifestName('b1'), sealBackup(manifestName('b1'), Buffer.from('{}'), KEYS)); }],
    ['storage', (s) => { s.fault = 'refuse'; }],
  ];
  for (const [fault, harm] of damage) {
    const s = await store(t);
    await backup(s);
    harm(s);
    const v = await verify(s);
    assert.deepEqual([v.ok, v.findings.map((f) => f.fault)], [false, [fault]]);
    const gate = checkRowLossGate(TABLES, v);
    assert.equal(gate.allowed, false, fault);
    assert.ok(must(gate.reasons[0]).startsWith(`${fault}: `));
  }
  const s = await store(t);
  await backup(s);
  assert.deepEqual((await verify(s, 'b1', 60_000)).findings.map((f) => f.fault), ['stale']);
  s.objects.delete('backup/b1/base');
  s.objects.delete('backup/b1/globals');
  assert.equal((await verify(s)).findings.length, 2, 'one bad file does not hide the next');
});

test('the gate refuses lost rows past the limit, a missing or emptied table, and an empty comparison', async (t) => {
  const s = await store(t);
  const gate = async (before: Readonly<Record<string, number>>, after: Readonly<Record<string, number>>, o = {}): Promise<readonly string[]> => {
    const id = `b${s.objects.size}`;
    await backup(s, after, id);
    const v = checkRowLossGate(before, await verify(s, id), o);
    assert.equal(v.allowed, v.reasons.length === 0);
    return v.reasons;
  };
  assert.deepEqual(await gate({ orders: 1000 }, { orders: 900 }), []);
  assert.deepEqual(await gate({ orders: 1000 }, { orders: 899 }), ['orders: 1000 rows became 899']);
  assert.deepEqual(await gate({ orders: 1000 }, { orders: 999 }, { maxDrop: 0 }), ['orders: 1000 rows became 999']);
  assert.deepEqual(await gate({ orders: 1000 }, { orders: 2000, extra: 1 }), []);
  assert.deepEqual(await gate({ orders: 1000, people: 5 }, { orders: 1000 }), ['people: the table is missing (it had 5 rows)']);
  assert.deepEqual(await gate({ one: 1 }, { one: 0 }, { maxDrop: 0.99 }), ['one: 1 rows became 0']);
  assert.deepEqual(await gate({ toString: 3 }, { orders: 1 }), ['toString: the table is missing (it had 3 rows)']);
  assert.deepEqual(await gate({}, { orders: 1 }), ['there are no earlier row counts to compare with']);
  assert.deepEqual(await gate({ orders: Number.NaN }, { orders: 1 }), ['orders: the earlier row count is not a count']);
  assert.deepEqual(await gate({ log: 1000, orders: 10 }, { log: 0, orders: 10 }, { accepted: ['log'] }), []);
  const unproven: BackupVerification = { ok: false, manifest: null, filesRead: 0, bytesRead: 0, findings: [] };
  assert.deepEqual(checkRowLossGate({ orders: 1 }, unproven), { allowed: false, reasons: ['the backup was not verified'], losses: [] });
  for (const maxDrop of [1, -0.1, Number.NaN]) assert.throws(() => checkRowLossGate({ orders: 1 }, unproven, { maxDrop }), RangeError);
});

test('a manifest that lists nothing, lists twice or miscounts is not a manifest', () => {
  const file = { name: 'a', bytes: 1, sha256: 'a'.repeat(64) };
  const good = { schema: BACKUP_MANIFEST_SCHEMA, backupId: 'b', createdAt: NOW.toISOString(), files: [file], tables: { t: 1 } };
  assert.equal(parseBackupManifest(JSON.stringify(good)).files.length, 1);
  for (const bad of [{ files: [] }, { files: [file, file] }, { files: [{ ...file, sha256: 'x' }] },
    { tables: { t: -1 } }, { tables: { t: 1.5 } }, { tables: null },
    { schema: 'other' }, { backupId: '' }, { createdAt: 'soon' }]) {
    assert.throws(() => parseBackupManifest(JSON.stringify({ ...good, ...bad })), code('MALFORMED'), JSON.stringify(bad));
  }
  assert.throws(() => parseBackupManifest('{'), code('MALFORMED'));
});
