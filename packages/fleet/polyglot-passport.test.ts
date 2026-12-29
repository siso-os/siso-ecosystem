// Catches: a forged, altered, expired or foreign passport that is believed; an empty green that is signed or reused; a change of a workflow,
// a lockfile or a harness that keeps an old proof; and a runtime whose inputs or toolchain moved that is not run again.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { join } from 'node:path';
import { test } from 'node:test';
import { KIT_ROOT, makeTmp, put } from '../../test-support/support.ts';
import {
  issuePolyglotPassport, MAX_PASSPORT_TTL_MS, POLYGLOT_RUNTIMES, toolchainDigestOf, verifyPolyglotPassport,
  type EcosystemRun, type ExpectedRuntime, type PolyglotExpectation, type PolyglotPassport, type PolyglotRuntime, type PolyglotVerdict,
  type ToolchainIdentity,
} from './index.ts';

const sha = (s: string): string => createHash('sha256').update(s).digest('hex');
const { publicKey, privateKey } = generateKeyPairSync('ed25519'), other = generateKeyPairSync('ed25519');
const NOW = Date.parse('2026-01-10T12:00:00Z'), HOUR = 3_600_000, COMMIT = 'a'.repeat(40), TREE = 'b'.repeat(40);
const DIRS: Record<PolyglotRuntime, string> = { node: 'src', python: 'py', rust: 'crates', go: 'cmd', vitest: 'web' };
const chain = (runtime: PolyglotRuntime, more: Partial<ToolchainIdentity> = {}): ToolchainIdentity =>
  ({ runtime, runtimeVersion: '1.2.3', os: 'linux', arch: 'arm64', lockfileSha256: sha(`${runtime} lock`), runnerSha256: sha(`${runtime} runner`), ...more });
const inputs = (runtime: PolyglotRuntime, body = 'v1') => [{ path: `${DIRS[runtime]}/b`, sha256: sha('b') }, { path: `${DIRS[runtime]}/a`, sha256: sha(body) }];
const ran = (runtime: PolyglotRuntime, more: Partial<EcosystemRun> = {}): EcosystemRun =>
  ({ toolchain: chain(runtime), inputs: inputs(runtime), tests: [{ name: 'one', status: 'passed' }, { name: 'two', status: 'passed' }],
      selfEditPaths: [], ...more });
const now = (runtime: PolyglotRuntime, more: Partial<ExpectedRuntime> = {}): ExpectedRuntime =>
  ({ toolchain: chain(runtime), inputs: inputs(runtime), owns: [`${DIRS[runtime]}/**`], ...more });
const issue = (ecosystems: readonly EcosystemRun[], key: KeyObject = privateKey): PolyglotPassport =>
  issuePolyglotPassport({ repo: 'acme/shop', commitSha: COMMIT, treeSha: TREE, nowMs: NOW, ttlMs: HOUR, ecosystems }, key);
const expected = (more: Partial<PolyglotExpectation> = {}): PolyglotExpectation => ({
  repo: 'acme/shop', commitSha: COMMIT, treeSha: TREE, nowMs: NOW + 1, changedFiles: [], controlPaths: ['tools/harness/**'],
  inert: ['docs/**'], runtimes: [now('node')], ...more });
const POLYGLOT: readonly PolyglotRuntime[] = ['node', 'python', 'rust'];
const refusedAs = (v: PolyglotVerdict): string => { assert.deepEqual(v.reuse, []); return v.ok ? 'reused' : v.reason; };
/** What the format says is signed, built apart from the module: a signer that holds the key but not the module's own checks. */
function resign(payload: unknown, key: KeyObject = privateKey): PolyglotPassport {
  const canon = (v: unknown): string => Array.isArray(v) ? `[${v.map(canon).join(',')}]` : typeof v === 'object' && v !== null
    ? `{${Object.entries(v).toSorted(([a], [b]) => (a < b ? -1 : 1)).map(([k, x]) => `${JSON.stringify(k)}:${canon(x)}`).join(',')}}` : JSON.stringify(v);
  const signature = sign(null, Buffer.from(`siso.polyglot-passport/1\0signature\0${canon(payload)}`), key).toString('base64');
  return { payload, signature } as PolyglotPassport;
}

test('every runtime that did not move is reused, from an object and from its JSON', () => {
  const passport = issue(POLYGLOT_RUNTIMES.map((r) => ran(r))), want = expected({ runtimes: POLYGLOT_RUNTIMES.map((r) => now(r)) });
  for (const form of [passport, JSON.stringify(passport), JSON.stringify(passport, null, 2)]) {
    assert.deepEqual(verifyPolyglotPassport(form, want, publicKey), { ok: true, reuse: [...POLYGLOT_RUNTIMES], rerun: [] });
  }
  assert.deepEqual(resign(passport.payload), passport, 'the format in this test is the format of the module');
});

test('only Python changed: Rust and Node keep their proof and Python runs again', () => {
  const passport = issue(POLYGLOT.map((r) => ran(r)));
  const runtimes = [now('node'), now('python', { inputs: inputs('python', 'v2') }), now('rust')];
  assert.deepEqual(verifyPolyglotPassport(passport, expected({ runtimes, changedFiles: ['py/a', 'docs/x.md'] }), publicKey),
    { ok: true, reuse: ['node', 'rust'], rerun: [{ runtime: 'python', reason: 'inputs-changed' }] });
  // The same change, with a list of inputs that forgot the file, and with a list of changes that forgot it.
  for (const want of [expected({ runtimes: POLYGLOT.map((r) => now(r)), changedFiles: ['py/new.py'] }), expected({ runtimes })]) {
    assert.deepEqual(verifyPolyglotPassport(passport, want, publicKey).rerun, [{ runtime: 'python', reason: 'inputs-changed' }]);
  }
});

test('a moved toolchain runs again: version, system, processor, lockfile and runner', () => {
  const passport = issue([ran('node'), ran('go')]);
  const drifts: Partial<ToolchainIdentity>[] = [{ runtimeVersion: '1.2.4' }, { os: 'darwin' }, { arch: 'x64' },
    { lockfileSha256: sha('other') }, { runnerSha256: sha('other') }];
  for (const drift of drifts) {
    const moved = now('node', { toolchain: chain('node', drift) });
    assert.deepEqual(verifyPolyglotPassport(passport, expected({ runtimes: [moved, now('go')] }), publicKey),
      { ok: true, reuse: ['go'], rerun: [{ runtime: 'node', reason: 'toolchain-mismatch' }] });
    assert.equal(refusedAs(verifyPolyglotPassport(passport, expected({ runtimes: [moved] }), publicKey)), 'toolchain-mismatch');
  }
  assert.equal(refusedAs(verifyPolyglotPassport(passport, expected({ runtimes: [now('rust')] }), publicKey)), 'not-in-passport');
  assert.notEqual(toolchainDigestOf(chain('node', { os: 'a', arch: 'bc' })), toolchainDigestOf(chain('node', { os: 'ab', arch: 'c' })));
});

test('no byte of a passport can change', () => {
  const text = JSON.stringify(issue([ran('node'), ran('python')])), want = expected({ runtimes: [now('node'), now('python')] });
  assert.equal(verifyPolyglotPassport(text, want, publicKey).ok, true);
  for (let i = 0; i < text.length; i++) {
    const flipped = text.slice(0, i) + String.fromCharCode(text.charCodeAt(i) ^ 1) + text.slice(i + 1);
    assert.deepEqual(verifyPolyglotPassport(flipped, want, publicKey).reuse, [], `byte ${i}`);
  }
});

test('another key, a swapped signature and a signature of another purpose are refused', () => {
  const passport = issue([ran('node')]), forged = issue([ran('node')], other.privateKey);
  assert.equal(refusedAs(verifyPolyglotPassport(forged, expected(), publicKey)), 'invalid-signature');
  assert.equal(refusedAs(verifyPolyglotPassport({ ...passport, signature: forged.signature }, expected(), publicKey)), 'invalid-signature');
  assert.equal(refusedAs(verifyPolyglotPassport(resign(forged.payload), expected(), publicKey)), 'key-mismatch');
  const bare = sign(null, Buffer.from(JSON.stringify(passport.payload)), privateKey).toString('base64');
  assert.equal(refusedAs(verifyPolyglotPassport({ ...passport, signature: bare }, expected(), publicKey)), 'invalid-signature');
  // 64 bytes leave four spare bits in base64: a second spelling of the same signature.
  const spare = passport.signature.replace(/.==$/, (s) => `${String.fromCharCode(s.charCodeAt(0) + 1)}==`);
  assert.equal(refusedAs(verifyPolyglotPassport({ ...passport, signature: spare }, expected(), publicKey)), 'invalid-signature');
  const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
  assert.equal(refusedAs(verifyPolyglotPassport(passport, expected(), rsa.publicKey)), 'bad-expectation');
  assert.throws(() => issue([ran('node')], rsa.privateKey), /Ed25519/);
});

test('a passport is good for its time, its repo, its commit and its tree only', () => {
  const passport = issue([ran('node')]), as = (more: Partial<PolyglotExpectation>) => refusedAs(verifyPolyglotPassport(passport, expected(more), publicKey));
  assert.equal(verifyPolyglotPassport(passport, expected({ nowMs: NOW + HOUR - 1 }), publicKey).ok, true);
  for (const nowMs of [NOW + HOUR, NOW - 1, Number.NaN]) assert.equal(as({ nowMs }), 'expired');
  assert.equal(as({ repo: 'acme/other' }), 'repo-mismatch');
  assert.equal(as({ commitSha: 'c'.repeat(40) }), 'commit-mismatch');
  assert.equal(as({ treeSha: 'c'.repeat(40) }), 'tree-mismatch');
  const long = { ...passport.payload, expiresAt: new Date(NOW + MAX_PASSPORT_TTL_MS + 1).toISOString() };
  assert.equal(refusedAs(verifyPolyglotPassport(resign(long), expected(), publicKey)), 'ttl-too-long');
  assert.throws(() => issuePolyglotPassport({ repo: 'acme/shop', commitSha: COMMIT, treeSha: TREE,
      nowMs: NOW, ttlMs: MAX_PASSPORT_TTL_MS + 1, ecosystems: [ran('node')] }, privateKey), /ttlMs/);
});

test('an empty, red or skipped suite is not signed, and an empty one is refused even when it is', () => {
  assert.throws(() => issue([ran('python', { tests: [] })]), /0 tests ran/);
  assert.throws(() => issue([ran('go', { tests: [{ name: 'x', status: 'skipped' }] })]), /x is skipped/);
  assert.throws(() => issue([ran('go', { tests: [{ name: 'x', status: 'passed' }, { name: 'x', status: 'passed' }] })]), /repeated/);
  assert.throws(() => issue([ran('go', { inputs: [] })]), /without inputs/);
  assert.throws(() => issue([]), /no ecosystem/);
  const { payload } = issue([ran('node'), ran('python')]);
  const tampered = (more: Readonly<Record<string, unknown>>) => resign({ ...payload,
      ecosystems: payload.ecosystems.map((e) => (e.runtime === 'python' ? { ...e, ...more } : e)) });
  assert.equal(refusedAs(verifyPolyglotPassport(tampered({ passed: 0 }), expected(), publicKey)), 'vacuous-suite', 'also when only Node is asked for');
  assert.equal(refusedAs(verifyPolyglotPassport(tampered({ passed: 9 }), expected(), publicKey)), 'suite-digest-mismatch');
  assert.equal(refusedAs(verifyPolyglotPassport(tampered({ note: 'x' }), expected(), publicKey)), 'malformed');
  assert.equal(refusedAs(verifyPolyglotPassport(tampered({ runtime: 'node' }), expected(), publicKey)), 'malformed');
});

test('a change of what decides how checks run locks every runtime out', () => {
  const passport = issue([ran('node'), ran('rust')]), runtimes = [now('node', { owns: ['**'] }), now('rust')];
  const locked = ['.github/workflows/ci.yml', 'tools/harness/run.sh', 'package-lock.json', 'crates/x/Cargo.lock', 'py/uv.lock',
    'go.sum', 'web/vitest.config.ts',
    'pyproject.toml', 'py/conftest.py', '../out', '/etc/passwd', 'a//b', './.github/x', 'a\\b'];
  for (const file of locked) {
    const verdict = verifyPolyglotPassport(passport, expected({ runtimes, changedFiles: ['docs/a.md', file] }), publicKey);
    assert.equal(refusedAs(verdict), 'self-edit-lockout', file);
  }
  const selfMade = issue([ran('node'), ran('rust', { selfEditPaths: ['.github/workflows/ci.yml'] })]);
  assert.equal(refusedAs(verifyPolyglotPassport(selfMade, expected(), publicKey)), 'self-edit-lockout');
});

test('a changed file that no runtime owns, and an expectation that asks nothing, are refused', () => {
  const passport = issue([ran('node')]), as = (more: Partial<PolyglotExpectation>) => refusedAs(verifyPolyglotPassport(passport, expected(more), publicKey));
  assert.equal(as({ changedFiles: ['schema.sql'] }), 'unattributed-change');
  assert.equal(as({ runtimes: [] }), 'bad-expectation');
  assert.equal(as({ runtimes: [now('node'), now('node')] }), 'bad-expectation');
  assert.equal(as({ runtimes: [now('node', { inputs: [] })] }), 'bad-expectation');
  for (const junk of [null, 7, '', '{', [], {}, { payload: {}, signature: '' }, { payload: null, signature: passport.signature }]) {
    assert.deepEqual(verifyPolyglotPassport(junk, expected(), publicKey).reuse, []);
  }
});

test('the command signs, verifies and exits 1 on a refusal', (t) => {
  const at = makeTmp(t, 'passport'), pem = { type: 'pkcs8', format: 'pem' } as const, bin = join(KIT_ROOT, 'packages/fleet/bin/polyglot-passport.ts');
  put(at, {
    'key.pem': String(privateKey.export(pem)), 'pub.pem': String(publicKey.export({ type: 'spki', format: 'pem' })),
    'run.json': { repo: 'acme/shop', commitSha: COMMIT, treeSha: TREE, nowMs: NOW, ttlMs: HOUR, ecosystems: [ran('node')] },
    'now.json': { ...expected() }, 'late.json': { ...expected({ nowMs: NOW + HOUR }) }, 'odd.json': { ...expected(), changedFiles: [7] },
  });
  const cli = (...args: string[]) => spawnSync(process.execPath, [bin, ...args], { cwd: at, encoding: 'utf8', timeout: 60_000 });
  const issued = cli('issue', '--input', 'run.json', '--key', 'key.pem');
  assert.equal(issued.status, 0, issued.stderr);
  put(at, { 'passport.json': issued.stdout });
  const verify = (file: string) => cli('verify', '--passport', 'passport.json', '--expected', file, '--pub', 'pub.pem');
  assert.deepEqual([verify('now.json').status, verify('late.json').status, verify('odd.json').status, cli('verify').status], [0, 1, 2, 2]);
});
