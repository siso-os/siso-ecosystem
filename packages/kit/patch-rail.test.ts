// The patch rail must never touch the source tree, and must refuse anything it cannot prove by hash.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { put } from '../../test-support/support.ts';
import {
  applyPatchesToDisposableCopy, buildReturnPathPacket, parseHomeSums, reconcilePatchesWithHomeSums, sha256Bytes, validatePatchManifest,
  verifyAndApplyPatchContent,
} from './patch-rail.ts';
import type { PatchManifest } from './patch-rail.ts';

const BASE = 'export const retries = 1;\n', FIXED = 'export const retries = 3;\n', FILE = 'src/config.ts';
const NOW = new Date('2026-01-02T00:00:00Z'), LATE = new Date('2026-02-01T00:00:00Z');
const hash = (text: string): string => sha256Bytes(Buffer.from(text));
const patchOf = (over: Partial<PatchManifest> = {}): PatchManifest => ({
  schema: 'siso.patch-rail/1', id: 'acme-retries', file: FILE, baseSha256: hash(BASE), patchedSha256: hash(FIXED),
  reason: 'one retry is too few', testCmd: 'node --test', createdAt: '2026-01-01T00:00:00Z', expiresAt: '2026-01-08T00:00:00Z',
  replacements: [{ find: 'retries = 1', replace: 'retries = 3' }], ...over,
});

function setup(t: TestContext): { root: string; source: string; build: string } {
  const root = mkdtempSync(join(tmpdir(), 'siso-bedrock-patch-rail-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = join(root, 'source');
  put(source, { [FILE]: BASE, 'README.md': 'example-brand\n' });
  return { root, source, build: join(root, 'build') };
}
const snapshot = (dir: string): Record<string, string> => Object.fromEntries(
  readdirSync(dir, { recursive: true, encoding: 'utf8' }).filter((f) => statSync(join(dir, f)).isFile()).toSorted()
    .map((f) => [f, sha256Bytes(readFileSync(join(dir, f)))]),
);
const codes = (r: { readonly errors: readonly { readonly code: string }[] }): string[] => r.errors.map((e) => e.code);

test('a base hash mismatch fails closed, leaves the source byte-identical and leaves no build or staging folder', (t) => {
  const { root, source, build } = setup(t);
  const before = snapshot(source);
  const receipt = applyPatchesToDisposableCopy(source, build, [patchOf({ baseSha256: hash('drifted') })], { now: NOW });
  assert.deepEqual(codes(receipt), ['BASE_HASH_MISMATCH']);
  assert.deepEqual(receipt.applied, []);
  assert.deepEqual(snapshot(source), before);
  assert.deepEqual(readdirSync(root), ['source']);
});

test('a valid patch changes only its file, only in the build folder', (t) => {
  const { root, source, build } = setup(t);
  const before = snapshot(source);
  const receipt = applyPatchesToDisposableCopy(source, build, [patchOf()], { now: NOW });
  assert.deepEqual(receipt, {
    applied: [{ id: 'acme-retries', file: FILE, baseSha256: hash(BASE), patchedSha256: hash(FIXED) }], warnings: [], errors: [],
  });
  assert.deepEqual(snapshot(source), before);
  assert.deepEqual(snapshot(build), { ...before, [FILE]: hash(FIXED) });
  assert.deepEqual(readdirSync(root).toSorted(), ['build', 'source']);
});

test('one bad patch among good ones means none land', (t) => {
  const { source, build } = setup(t);
  const bad = patchOf({ id: 'bad', file: 'README.md' });
  const receipt = applyPatchesToDisposableCopy(source, build, [patchOf(), bad], { now: NOW });
  assert.deepEqual(receipt.applied, []);
  assert.deepEqual(receipt.errors.map((e) => [e.id, e.code]), [['bad', 'BASE_HASH_MISMATCH']]);
  assert.equal(existsSync(build), false);
});

test('an expired patch fails closed by default, and allowExpired applies it with a warning', (t) => {
  const { source, build } = setup(t);
  assert.deepEqual(codes(applyPatchesToDisposableCopy(source, build, [patchOf()], { now: LATE })), ['PATCH_EXPIRED']);
  assert.deepEqual(codes(applyPatchesToDisposableCopy(source, build, [patchOf()], { now: new Date(Number.NaN) })), ['PATCH_EXPIRED']);
  assert.equal(existsSync(build), false);
  const allowed = applyPatchesToDisposableCopy(source, build, [patchOf()], { now: LATE, allowExpired: true });
  assert.equal(allowed.applied.length, 1);
  assert.match(allowed.warnings.join(), /acme-retries expired/);
});

test('unsafe folders, linked files and two patches for one file are refused', (t) => {
  const { root, source, build } = setup(t);
  const run = (dir: string, patches: readonly PatchManifest[]): string[] => codes(applyPatchesToDisposableCopy(source, dir, patches, { now: NOW }));
  for (const dir of [source, join(source, 'out'), root]) assert.deepEqual(run(dir, [patchOf()]), ['BUILD_DIR_UNSAFE'], dir);
  put(build, { 'keep.txt': 'mine' });
  assert.deepEqual(run(build, [patchOf()]), ['BUILD_DIR_UNSAFE']);
  assert.equal(readFileSync(join(build, 'keep.txt'), 'utf8'), 'mine');
  const fresh = join(root, 'fresh');
  assert.deepEqual(run(fresh, [patchOf(), patchOf({ id: 'again' })]), ['DUPLICATE_FILE']);
  assert.deepEqual(run(fresh, [patchOf({ file: 'src/absent.ts' })]), ['FILE_UNSAFE']);
  symlinkSync(join(source, 'src'), join(source, 'linked'));
  assert.deepEqual(run(fresh, [patchOf({ file: 'linked/config.ts' })]), ['FILE_UNSAFE']);
  assert.equal(readFileSync(join(source, FILE), 'utf8'), BASE);
  assert.deepEqual(codes(applyPatchesToDisposableCopy(join(root, 'absent'), fresh, [], { now: NOW })), ['COPY_FAILED']);
});

test('content: a missing find and a wrong result hash fail closed; $ and non-UTF-8 bytes pass through exactly', () => {
  const run = (over: Partial<PatchManifest>): string => {
    const r = verifyAndApplyPatchContent(Buffer.from(BASE), patchOf(over));
    return r.ok ? 'ok' : r.code;
  };
  assert.equal(run({}), 'ok');
  assert.equal(run({ replacements: [{ find: 'absent', replace: 'x' }] }), 'FIND_NOT_FOUND');
  assert.equal(run({ patchedSha256: hash('other') }), 'PATCHED_HASH_MISMATCH');
  const raw = Buffer.from([0xff, 0x61, 0x61, 0xfe]), want = Buffer.from([0xff, 0x24, 0x26, 0x61, 0xfe]);
  const edits = { baseSha256: sha256Bytes(raw), patchedSha256: sha256Bytes(want), replacements: [{ find: 'a', replace: '$&' }] };
  assert.deepEqual(verifyAndApplyPatchContent(raw, edits), { ok: true, value: want });
});

test('the manifest validator accepts a good manifest and names what is wrong with a bad one', () => {
  assert.deepEqual(validatePatchManifest(patchOf()), { ok: true, value: patchOf() });
  const bad: readonly (readonly [Record<string, unknown>, RegExp])[] = [
    [{ schema: 'other/1' }, /schema/], [{ id: ' ' }, /id/], [{ baseSha256: 'abc' }, /baseSha256/], [{ patchedSha256: 'z'.repeat(64) }, /patchedSha256/],
    [{ patchedSha256: hash(BASE) }, /changes nothing/], [{ reason: '' }, /reason/], [{ testCmd: 1 }, /testCmd/],
    [{ createdAt: 'yesterday' }, /createdAt/], [{ expiresAt: '2026-02-30T00:00:00Z' }, /expiresAt/], [{ expiresAt: '2025-01-01T00:00:00Z' }, /after/],
    [{ replacements: [] }, /replacements/], [{ replacements: [{ find: '', replace: 'x' }] }, /replacement/],
    ...['../up.ts', 'a/../../up.ts', '/etc/x', './a.ts', 'a//b', 'a\\..\\b', 'C:/x'].map((file) => [{ file }, /file/] as const),
  ];
  for (const [over, why] of bad) {
    const r = validatePatchManifest({ ...patchOf(), ...over });
    assert.equal(r.ok, false, JSON.stringify(over));
    assert.match(r.ok ? '' : r.message, why);
  }
  assert.equal(validatePatchManifest(null).ok, false);
});

test('a home.sums hit retires the patch with no conflicts, even when the local base drifted', () => {
  const sums = parseHomeSums(`# release\n${hash(FIXED).toUpperCase()}  ${FILE}\n\n${hash('x')} *bin/tool\n`);
  assert.deepEqual(sums.map((s) => s.path), [FILE, 'bin/tool']);
  const patch = patchOf();
  assert.deepEqual(reconcilePatchesWithHomeSums([patch], sums, { [FILE]: hash('drifted') }), { retired: [patch], active: [], conflict: [] });
  assert.deepEqual(reconcilePatchesWithHomeSums([patch], [], { [FILE]: hash(FIXED) }), { retired: [patch], active: [], conflict: [] });
  assert.throws(() => parseHomeSums('abc  file'), /line 1/);
});

test('a drifted or missing base outside home.sums is a conflict; an unchanged base stays active', () => {
  const patch = patchOf();
  for (const current of [{ [FILE]: hash('drifted') }, {}]) {
    assert.deepEqual(reconcilePatchesWithHomeSums([patch], [], current), { retired: [], active: [], conflict: [patch] });
  }
  assert.deepEqual(reconcilePatchesWithHomeSums([patch], [], { [FILE]: hash(BASE) }), { retired: [], active: [patch], conflict: [] });
});

test('a clean patch becomes an upstream packet', () => {
  const second = patchOf({ id: 'second', file: 'src/other.ts' });
  assert.deepEqual(buildReturnPathPacket([patchOf(), second], { originTag: 'house-a', denyPatterns: [/sample-client/i] }), {
    ok: true,
    packet: { originHeader: 'Patch-Origin: house-a', files: [FILE, 'src/other.ts'], testCommands: ['node --test'], patches: [patchOf(), second] },
  });
});

test('a deny-pattern or secret hit in any outgoing field blocks the packet without echoing the match', () => {
  const secret = `AKIA${'A1'.repeat(8)}`; // built here so no credential-shaped literal is in the tree
  const planted: readonly (readonly [Partial<PatchManifest>, string])[] = [
    [{ reason: 'asked by Sample-Client' }, 'reason'], [{ file: 'src/sample-client.ts' }, 'file'], [{ testCmd: 'test sample-client' }, 'testCmd'],
    [{ replacements: [{ find: 'sample-client', replace: 'x' }] }, 'replacements[0].find'],
    [{ replacements: [{ find: 'x', replace: secret }] }, 'replacements[0].replace'], [{ reason: secret }, 'reason'],
  ];
  const denyPatterns = [/sample-client/gi]; // `g` on purpose: its memory must not let a later scan miss
  for (const [over, where] of planted) {
    const r = buildReturnPathPacket([patchOf(over)], { originTag: 'house-a', denyPatterns });
    assert.equal(r.ok, false, where);
    assert.deepEqual(r.ok ? [] : r.hits.map((h) => h.field), [where]);
    assert.doesNotMatch(JSON.stringify(r), /sample-client|AKIA/i);
  }
  assert.equal(buildReturnPathPacket([], { originTag: 'a\nInjected: b', denyPatterns }).ok, false);
  assert.equal(buildReturnPathPacket([patchOf({ file: '../up.ts' })], { originTag: 'house-a', denyPatterns }).ok, false);
});

test('a patched file keeps its mode', (t) => {
  const { source, build } = setup(t);
  writeFileSync(join(source, 'run.sh'), BASE, { mode: 0o755 });
  const receipt = applyPatchesToDisposableCopy(source, build, [patchOf({ file: 'run.sh' })], { now: NOW });
  assert.deepEqual(receipt.errors, []);
  assert.equal(statSync(join(build, 'run.sh')).mode, statSync(join(source, 'run.sh')).mode);
});
