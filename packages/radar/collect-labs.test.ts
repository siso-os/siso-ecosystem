import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { isRecord, parseStrictJson, sha256 } from '../contract/contract.api.ts';
import { CollectError, blobPath, loadSources, readManifest, snapshotSource, verifyOffline } from './collect-labs.ts';
import type { LabSource } from './collect-labs.ts';

const BODY = Buffer.from('<html><body>frontier lab primary source é\u0000ÿ raw bytes</body></html>\n', 'latin1');
let server: Server;
let origin = '';
const stores: string[] = [];

before(async () => {
  server = createServer((req, res) => {
    if (req.url === '/raw') { res.writeHead(200, { 'content-type': 'text/html; charset=latin1', etag: '"v1"' }); res.end(BODY); return; }
    if (req.url === '/hop') { res.writeHead(302, { location: '/raw' }); res.end(); return; }
    if (req.url === '/evil') { res.writeHead(302, { location: `${origin.replace('127.0.0.1', 'localhost')}/raw` }); res.end(); return; }
    res.writeHead(404); res.end('nope');
  });
  await new Promise<void>((done) => { server.listen(0, '127.0.0.1', () => { done(); }); });
  const addr = server.address();
  assert.ok(addr !== null && typeof addr === 'object');
  origin = `http://127.0.0.1:${String(addr.port)}`;
});
after(async () => {
  await new Promise<void>((done) => { server.close(() => { done(); }); });
  for (const s of stores) rmSync(s, { recursive: true, force: true });
});

const store = (): string => { const d = mkdtempSync(join(tmpdir(), 'collect-labs-')); stores.push(d); return d; };
const source = (path: string, extra: Partial<LabSource> = {}): LabSource => ({
  id: 'lab-post', org: 'example-lab', title: 'Example post', canonicalUrl: `${origin}${path}`, kind: 'blog_post',
  allowedOrigins: [origin], custody: 'local-raw', licenseEvidence: 'test fixture', ...extra,
});
const codes = (problems: readonly { code: string }[]): string[] => problems.map((p) => p.code);
const rejectsWith = async (p: Promise<unknown>, code: string): Promise<void> => {
  await assert.rejects(p, (e: unknown) => e instanceof CollectError && e.code === code);
};

test('snapshotSource archives the exact raw bytes content-addressed and passes verifyOffline', async (t) => {
  const dir = store();
  const cap = await snapshotSource(source('/hop'), dir, { now: () => '2026-12-10T00:00:00.000Z' });
  const want = sha256(BODY);
  assert.deepEqual(cap, {
    sourceId: 'lab-post', canonicalUrl: `${origin}/hop`, finalUrl: `${origin}/raw`, bytes: BODY.byteLength, sha256: want,
    mediaType: 'text/html', custody: 'local-raw', status: 'captured',
  });
  assert.equal(blobPath(dir, want), join(dir, 'objects', 'sha256', want.slice(0, 2), want));
  assert.deepEqual(readFileSync(blobPath(dir, want)), BODY);
  const manifestText = readFileSync(join(dir, 'manifest.json'), 'utf8');
  assert.ok(!manifestText.includes('2026-12-10'), 'manifest carries no wall clock');
  assert.ok(readFileSync(join(dir, 'observations.jsonl'), 'utf8').includes('"fetchedAt":"2026-12-10T00:00:00.000Z"'));
  await snapshotSource(source('/raw'), dir);
  assert.equal(readFileSync(join(dir, 'manifest.json'), 'utf8'), manifestText, 'same bytes: manifest unchanged');
  assert.equal(readManifest(dir)?.length, 1);
  t.mock.method(globalThis, 'fetch', () => { throw new Error('verifyOffline touched the network'); });
  const range = { sourceId: 'lab-post', sha256: want, byteStart: 0, byteEnd: BODY.byteLength };
  const atom = { id: 'atom-1', recipeSha256: 'a'.repeat(64), sources: [range] };
  assert.deepEqual(verifyOffline(dir, [atom]), []);
});

test('a one-byte flip in the stored blob fails verifyOffline with BLOB_HASH_MISMATCH', async () => {
  const dir = store();
  const cap = await snapshotSource(source('/raw'), dir);
  const path = blobPath(dir, cap.sha256);
  const bytes = readFileSync(path);
  bytes[5] = (bytes[5] ?? 0) ^ 0x01;
  writeFileSync(path, bytes);
  const range = { sourceId: 'lab-post', sha256: cap.sha256, byteStart: 0, byteEnd: 4 };
  const problems = verifyOffline(dir, [{ id: 'a', recipeSha256: 'b'.repeat(64), sources: [range] }]);
  assert.deepEqual(codes(problems), ['BLOB_HASH_MISMATCH', 'ATOM_BLOB_UNVERIFIED']);
});

test('a redirect to an unapproved origin fails closed with DISALLOWED_ORIGIN and stores nothing', async () => {
  const dir = store();
  await rejectsWith(snapshotSource(source('/evil'), dir), 'DISALLOWED_ORIGIN');
  await rejectsWith(snapshotSource(source('/raw', { allowedOrigins: ['https://example.com'] }), dir), 'DISALLOWED_ORIGIN');
  assert.equal(readManifest(dir), null);
});

test('unexpected status, pinned-hash mismatch, byte ceiling and unavailable custody all fail closed', async () => {
  const dir = store();
  await rejectsWith(snapshotSource(source('/missing'), dir), 'UNEXPECTED_STATUS');
  await rejectsWith(snapshotSource(source('/raw', { expectedSha256: '0'.repeat(64) }), dir), 'PINNED_SHA_MISMATCH');
  await rejectsWith(snapshotSource(source('/raw'), dir, { maxBytes: 8 }), 'MAX_BYTES_EXCEEDED');
  await rejectsWith(snapshotSource(source('/raw', { custody: 'unavailable' }), dir), 'CUSTODY_UNAVAILABLE');
  assert.equal(readManifest(dir), null);
  const pinned = await snapshotSource(source('/raw', { expectedSha256: sha256(BODY) }), dir);
  assert.equal(pinned.sha256, sha256(BODY));
});

test('derived atoms on reference-only sources, wrong sha256 or out-of-bounds ranges fail verifyOffline', async () => {
  const dir = store();
  const local = await snapshotSource(source('/raw'), dir);
  await snapshotSource(source('/raw', { id: 'ref-post', custody: 'reference-only' }), dir);
  const ref = (sourceId: string, sha: string, byteStart: number, byteEnd: number): unknown =>
    ({ id: `atom-${sourceId}-${String(byteEnd)}`, recipeSha256: 'c'.repeat(64), sources: [{ sourceId, sha256: sha, byteStart, byteEnd }] });
  const problems = verifyOffline(dir, [
    ref('ref-post', local.sha256, 0, 4),
    ref('lab-post', 'd'.repeat(64), 0, 4),
    ref('lab-post', local.sha256, 0, local.bytes + 1),
    ref('lab-post', local.sha256, 4, 4),
    ref('ghost', local.sha256, 0, 1),
    { id: 'no-recipe', sources: [] },
    ref('lab-post', local.sha256, 1, local.bytes),
  ]);
  assert.deepEqual(codes(problems), [
    'ATOM_SOURCE_NOT_LOCAL', 'ATOM_SHA_MISMATCH', 'ATOM_RANGE_OUT_OF_BOUNDS', 'ATOM_RANGE_OUT_OF_BOUNDS', 'ATOM_SOURCE_UNKNOWN', 'ATOM_INVALID',
  ]);
  assert.deepEqual(codes(verifyOffline(store())), ['MANIFEST_MISSING']);
});

test('corpus/raw/labs/sources.json parses cleanly with >= 80 unique https sources and no personal paths', () => {
  const path = fileURLToPath(new URL('../../corpus/raw/labs/sources.json', import.meta.url));
  const text = readFileSync(path, 'utf8');
  const parsed = parseStrictJson(text);
  assert.ok(parsed.ok && isRecord(parsed.value));
  assert.equal(parsed.value['schema'], 'siso.lab-sources/1');
  const sources = loadSources(path);
  assert.ok(sources.length >= 80, `only ${String(sources.length)} sources`);
  assert.equal(parsed.value['count'], sources.length);
  assert.equal(new Set(sources.map((s) => s.id)).size, sources.length);
  for (const s of sources) {
    const url = new URL(s.canonicalUrl);
    assert.equal(url.protocol, 'https:', s.id);
    assert.ok(s.allowedOrigins.includes(url.origin), s.id);
  }
  assert.doesNotMatch(text, /\/Users\/|\/home\/|[\w.+-]+@[\w-]+\.[\w.]+/);
});
