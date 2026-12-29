// siso.polyglot-passport/1: one Ed25519-signed proof that the Node, Python, Rust, Go and Vitest suites of a commit passed, so that a later
// commit re-runs only the runtimes it touched. The verifier trusts nothing in the passport but the signature: it recomputes every digest
// from the checkout in front of it, and anything it cannot place (an unknown field, a file no runtime owns) means a cold run.
import { createHash, createPrivateKey, createPublicKey, sign, verify, type KeyObject } from 'node:crypto';
import { isRecord, parseStrictJson, unknownKeys } from '../contract/contract.api.ts';
import { findSelfEditLockout } from '../testloop/manifest.api.ts';
import { matchesAnyGlob } from './scope.ts';

export const POLYGLOT_PASSPORT_SCHEMA = 'siso.polyglot-passport/1';
export const POLYGLOT_RUNTIMES = ['node', 'python', 'rust', 'go', 'vitest'] as const;
export type PolyglotRuntime = (typeof POLYGLOT_RUNTIMES)[number];
/** A passport lives a day at most: what it cannot see (a registry, a system library) drifts. */
export const MAX_PASSPORT_TTL_MS = 24 * 60 * 60 * 1000;

/** Always locked, whatever the caller adds: what decides how a check runs must never be vouched for by an older run of that check. */
export const DEFAULT_CONTROL_PATHS: readonly string[] = [
  '.github/**', 'action.yml', 'action.yaml',
  ...['package.json', 'package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb', '.npmrc', '.nvmrc',
    'pyproject.toml', 'uv.lock', 'poetry.lock', 'Pipfile.lock', 'requirements*.txt', 'pytest.ini', 'tox.ini', 'setup.cfg', 'conftest.py',
    'Cargo.toml', 'Cargo.lock', 'rust-toolchain', 'rust-toolchain.toml', 'build.rs', 'go.mod', 'go.sum', 'go.work', 'go.work.sum',
    'vitest.config.*', 'vitest.workspace.*', 'vite.config.*'].flatMap((name) => [name, `**/${name}`]),
  '.cargo/**', '**/.cargo/**',
];

export interface ToolchainIdentity {
  readonly runtime: PolyglotRuntime; readonly runtimeVersion: string; readonly os: string; readonly arch: string;
  readonly lockfileSha256: string; readonly runnerSha256: string;
}
export interface SuiteInput { readonly path: string; readonly sha256: string }
export interface SuiteTest { readonly name: string; readonly status: 'passed' | 'failed' | 'skipped' }
export interface EcosystemRun {
  readonly toolchain: ToolchainIdentity;
  readonly inputs: readonly SuiteInput[];
  readonly tests: readonly SuiteTest[];
  /** The workflow, config and harness files that the proven commit itself changed. Any one of them forbids reuse. */
  readonly selfEditPaths: readonly string[];
}
export interface EcosystemProof {
  readonly runtime: PolyglotRuntime; readonly toolchainDigest: string; readonly inputsDigest: string; readonly testsDigest: string;
  readonly passed: number; readonly suiteDigest: string; readonly selfEditPaths: readonly string[];
}
export interface PolyglotPassportPayload {
  readonly schema: typeof POLYGLOT_PASSPORT_SCHEMA; readonly repo: string; readonly commitSha: string; readonly treeSha: string;
  readonly issuedAt: string; readonly expiresAt: string; readonly keyId: string; readonly ecosystems: readonly EcosystemProof[];
}
export interface PolyglotPassport { readonly payload: PolyglotPassportPayload; readonly signature: string }

export interface IssuePolyglotInput {
  readonly repo: string; readonly commitSha: string; readonly treeSha: string; readonly nowMs: number; readonly ttlMs: number;
  readonly ecosystems: readonly EcosystemRun[];
}
/** One runtime of the checkout under test. `owns` says which changed files can alter its result. */
export interface ExpectedRuntime { readonly toolchain: ToolchainIdentity; readonly inputs: readonly SuiteInput[]; readonly owns: readonly string[] }
export interface PolyglotExpectation {
  readonly repo: string;
  /** The commit and the tree whose run the caller looked up; the change under test is `changedFiles` on top of it. */
  readonly commitSha: string; readonly treeSha: string; readonly nowMs: number;
  /** Every file that differs between the proven commit and the checkout under test. Empty: the same commit. */
  readonly changedFiles: readonly string[];
  /** Added to DEFAULT_CONTROL_PATHS; nothing takes a default away. */
  readonly controlPaths: readonly string[];
  /** Files that no suite reads, such as `docs/**`. Any other file without an owner forbids reuse. */
  readonly inert?: readonly string[];
  readonly runtimes: readonly ExpectedRuntime[];
}
export type PolyglotRefusal =
  | 'malformed' | 'key-mismatch' | 'invalid-signature' | 'expired' | 'ttl-too-long' | 'repo-mismatch' | 'commit-mismatch' | 'tree-mismatch'
  | 'vacuous-suite' | 'suite-digest-mismatch' | 'self-edit-lockout' | 'unattributed-change' | 'bad-expectation';
export type RerunReason = 'not-in-passport' | 'toolchain-mismatch' | 'inputs-changed';
export interface RuntimeRerun { readonly runtime: PolyglotRuntime; readonly reason: RerunReason }
/** `ok` means that at least one runtime is reusable. `rerun` always names each expected runtime that is not in `reuse`. */
export type PolyglotVerdict =
  | { readonly ok: true; readonly reuse: readonly PolyglotRuntime[]; readonly rerun: readonly RuntimeRerun[] }
  | { readonly ok: false; readonly reason: PolyglotRefusal | RerunReason; readonly detail: string;
        readonly reuse: readonly []; readonly rerun: readonly RuntimeRerun[] };

const GIT_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/, SHA256 = /^[0-9a-f]{64}$/, SIGNATURE = /^[A-Za-z0-9+/]{86}==$/;
const REPO = /^[\w.-]+\/[\w.-]+$/;
const PAYLOAD_KEYS = ['schema', 'repo', 'commitSha', 'treeSha', 'issuedAt', 'expiresAt', 'keyId', 'ecosystems'];
const PROOF_KEYS = ['runtime', 'toolchainDigest', 'inputsDigest', 'testsDigest', 'passed', 'suiteDigest', 'selfEditPaths'];

/** Sorted keys, no spaces. Throws on what JSON cannot hold, so that two different values never share a text. */
function canonical(value: unknown): string {
  if (typeof value === 'string' || typeof value === 'boolean' || value === null) return JSON.stringify(value);
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${Array.from(value, canonical).join(',')}]`;
  if (!isRecord(value)) throw new TypeError(`cannot sign a ${typeof value}`);
  return `{${Object.keys(value).toSorted().map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
}
/** The label keeps a digest or a signature made for one purpose from passing for another. */
const labelled = (label: string, value: unknown): Buffer => Buffer.from(`${POLYGLOT_PASSPORT_SCHEMA}\0${label}\0${canonical(value)}`);
const digest = (label: string, value: unknown): string => createHash('sha256').update(labelled(label, value)).digest('hex');
const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const isRuntime = (v: unknown): v is PolyglotRuntime => POLYGLOT_RUNTIMES.some((r) => r === v);
const repeated = (all: readonly string[]): string | undefined => all.find((x, i) => all.indexOf(x) !== i);
const plainPath = (p: string): boolean => p !== '' && !p.startsWith('/') && !/[\\\0]/.test(p) && p.split('/').every((s) => s !== '' && s !== '.' && s !== '..');

export function toolchainDigestOf(toolchain: ToolchainIdentity): string {
  const { runtime, runtimeVersion, os, arch, lockfileSha256, runnerSha256 } = toolchain;
  if (!isRuntime(runtime)) throw new TypeError(`unknown runtime ${String(runtime)}`);
  if ([runtimeVersion, os, arch].some((s) => typeof s !== 'string' || s.trim() === '')) throw new TypeError(`${runtime}: version, os and arch must be named`);
  if (!SHA256.test(lockfileSha256) || !SHA256.test(runnerSha256)) throw new TypeError(`${runtime}: lockfile and runner need a SHA-256`);
  return digest('toolchain', { runtime, runtimeVersion, os, arch, lockfileSha256, runnerSha256 });
}

export function inputsDigestOf(inputs: readonly SuiteInput[]): string {
  if (inputs.length === 0) throw new TypeError('a suite without inputs proves nothing');
  const bad = inputs.find((i) => !plainPath(i.path) || !SHA256.test(i.sha256)), twice = repeated(inputs.map((i) => i.path).toSorted(byText));
  if (bad || twice !== undefined) throw new TypeError(`bad or repeated input ${bad?.path ?? twice ?? ''}`);
  return digest('inputs', inputs.map((i) => [i.path, i.sha256]).toSorted(([a = ''], [b = '']) => byText(a, b)));
}

const suiteDigestOf = (p: Pick<EcosystemProof, 'runtime' | 'inputsDigest' | 'testsDigest' | 'passed'>): string =>
  digest('suite', { runtime: p.runtime, inputsDigest: p.inputsDigest, testsDigest: p.testsDigest, passed: p.passed });

function proofOf(run: EcosystemRun): EcosystemProof {
  const { runtime } = run.toolchain, names = run.tests.map((t) => t.name).toSorted(byText);
  const notPassed = run.tests.find((t) => t.status !== 'passed'), twice = repeated(names);
  if (names.length === 0) throw new TypeError(`${runtime}: 0 tests ran; an empty green is no proof`);
  if (notPassed) throw new TypeError(`${runtime}: ${notPassed.name} is ${notPassed.status}`);
  if (twice !== undefined || names.includes('')) throw new TypeError(`${runtime}: test name "${twice ?? ''}" is empty or repeated`);
  const base = { runtime, inputsDigest: inputsDigestOf(run.inputs), testsDigest: digest('tests', names), passed: names.length };
  return { ...base, toolchainDigest: toolchainDigestOf(run.toolchain),
      suiteDigest: suiteDigestOf(base), selfEditPaths: [...new Set(run.selfEditPaths)].toSorted(byText) };
}

const publicKeyOf = (key: string | KeyObject): KeyObject => {
  const made = typeof key === 'string' || key.type === 'private' ? createPublicKey(key) : key;
  if (made.asymmetricKeyType !== 'ed25519') throw new TypeError('expected an Ed25519 key');
  return made;
};
const keyIdOf = (key: KeyObject): string => createHash('sha256').update(key.export({ type: 'spki', format: 'der' })).digest('hex');

/** Signs what ran. Throws rather than sign a suite that is empty, red, skipped or not fully named. */
export function issuePolyglotPassport(input: IssuePolyglotInput, privateKey: string | KeyObject): PolyglotPassport {
  const key = typeof privateKey === 'string' ? createPrivateKey(privateKey) : privateKey;
  if (!(input.ttlMs > 0 && input.ttlMs <= MAX_PASSPORT_TTL_MS)) throw new TypeError(`ttlMs must be 1..${MAX_PASSPORT_TTL_MS}`);
  const payload: PolyglotPassportPayload = {
    schema: POLYGLOT_PASSPORT_SCHEMA, repo: input.repo, commitSha: input.commitSha, treeSha: input.treeSha,
    issuedAt: new Date(input.nowMs).toISOString(), expiresAt: new Date(input.nowMs + input.ttlMs).toISOString(), keyId: keyIdOf(publicKeyOf(key)),
    ecosystems: input.ecosystems.map(proofOf).toSorted((a, b) => byText(a.runtime, b.runtime)),
  };
  const wrong = payloadProblem(payload);
  if (wrong !== null) throw new TypeError(wrong);
  return { payload, signature: sign(null, labelled('signature', payload), key).toString('base64') };
}

const instant = (v: unknown): number => {
  const at = typeof v === 'string' ? Date.parse(v) : Number.NaN;
  return !Number.isNaN(at) && new Date(at).toISOString() === v ? at : Number.NaN;
};

function proofProblem(raw: unknown): string | null {
  if (!isRecord(raw) || unknownKeys(raw, PROOF_KEYS).length > 0 || !isRuntime(raw['runtime'])) return 'an ecosystem has an unknown runtime or field';
  const bad = ['toolchainDigest', 'inputsDigest', 'testsDigest', 'suiteDigest'].find((k) => { const v = raw[k];
        return typeof v !== 'string' || !SHA256.test(v); });
  if (bad !== undefined) return `${raw['runtime']}: ${bad} is not a SHA-256`;
  if (!Number.isSafeInteger(raw['passed']) || Number(raw['passed']) < 0) return `${raw['runtime']}: passed is not a count`;
  const paths = raw['selfEditPaths'];
  return Array.isArray(paths) && paths.every((p) => typeof p === 'string') ? null : `${raw['runtime']}: selfEditPaths is not a list of paths`;
}

function payloadProblem(raw: Readonly<Record<string, unknown>> | PolyglotPassportPayload): string | null {
  const p: Readonly<Record<string, unknown>> = { ...raw };
  const text = (k: string, form: RegExp): boolean => { const v = p[k]; return typeof v === 'string' && form.test(v); };
  if (p['schema'] !== POLYGLOT_PASSPORT_SCHEMA) return `schema is not ${POLYGLOT_PASSPORT_SCHEMA}`;
  if (unknownKeys(p, PAYLOAD_KEYS).length > 0) return 'the payload has an unknown field';
  if (!text('repo', REPO) || !text('commitSha', GIT_SHA) || !text('treeSha', GIT_SHA) || !text('keyId', SHA256))
      return 'repo, commitSha, treeSha or keyId is malformed';
  if (Number.isNaN(instant(p['issuedAt'])) || Number.isNaN(instant(p['expiresAt']))) return 'issuedAt or expiresAt is not an ISO instant';
  const list: unknown = p['ecosystems'];
  if (!Array.isArray(list) || list.length === 0) return 'no ecosystem was proven';
  const wrong = list.map(proofProblem).find((x) => x !== null);
  if (wrong !== undefined) return wrong;
  const twice = repeated(list.map((e: unknown) => (isRecord(e) ? String(e['runtime']) : '')));
  return twice === undefined ? null : `${twice} is proven twice`;
}

const isPayload = (v: unknown): v is PolyglotPassportPayload => isRecord(v) && payloadProblem(v) === null;

/** The changed file that forbids reuse outright, or null. A path that is not plain counts as one: no glob can be trusted to judge it. */
function lockedBy(paths: readonly string[], controlPaths: readonly string[]): string | null {
  const odd = paths.find((p) => !plainPath(p) || matchesAnyGlob(p, DEFAULT_CONTROL_PATHS) || matchesAnyGlob(p, controlPaths));
  return odd ?? findSelfEditLockout(paths);
}

/** Which runtimes of the checkout may keep their proof. Never throws: whatever is wrong is a refusal, and a refusal is a cold run. */
export function verifyPolyglotPassport(passport: unknown, expected: PolyglotExpectation, pubKey: string | KeyObject): PolyglotVerdict {
  const refuse = (reason: PolyglotRefusal | RerunReason, detail: string, rerun: readonly RuntimeRerun[] = []): PolyglotVerdict =>
    ({ ok: false, reason, detail, reuse: [], rerun });
  try {
    const parsed = typeof passport === 'string' ? parseStrictJson(passport) : undefined;
    if (parsed && !parsed.ok) return refuse('malformed', 'the passport is not strict JSON');
    const envelope: unknown = parsed ? parsed.value : passport;
    if (!isRecord(envelope) || unknownKeys(envelope, ['payload', 'signature']).length > 0) return refuse('malformed', 'not a passport');
    const { payload, signature } = envelope;
    if (typeof signature !== 'string' || !SIGNATURE.test(signature) || Buffer.from(signature, 'base64').toString('base64') !== signature) {
      return refuse('invalid-signature', 'the signature is not 64 bytes of canonical base64');
    }
    // The signature comes first: until it holds, not one field below is worth reading.
    const key = publicKeyOf(pubKey);
    if (!isRecord(payload) || !verify(null, labelled('signature', payload), key, Buffer.from(signature, 'base64'))) {
      return refuse('invalid-signature', 'the payload is not what this key signed');
    }
    if (!isPayload(payload)) return refuse('malformed', payloadProblem(payload) ?? 'the payload is malformed');
    if (payload.keyId !== keyIdOf(key)) return refuse('key-mismatch', 'the payload names another key');
    const issued = instant(payload.issuedAt), expires = instant(payload.expiresAt);
    if (expires - issued > MAX_PASSPORT_TTL_MS || expires <= issued) return refuse('ttl-too-long', `${payload.issuedAt} to ${payload.expiresAt}`);
    if (!(issued <= expected.nowMs && expected.nowMs < expires)) return refuse('expired', `valid from ${payload.issuedAt} until ${payload.expiresAt}`);
    if (payload.repo !== expected.repo) return refuse('repo-mismatch', payload.repo);
    if (payload.commitSha !== expected.commitSha) return refuse('commit-mismatch', payload.commitSha);
    if (payload.treeSha !== expected.treeSha) return refuse('tree-mismatch', payload.treeSha);

    for (const proof of payload.ecosystems) {
      if (proof.passed === 0) return refuse('vacuous-suite', `${proof.runtime}: 0 tests passed`);
      if (proof.suiteDigest !== suiteDigestOf(proof)) return refuse('suite-digest-mismatch', proof.runtime);
      if (proof.selfEditPaths.length > 0) return refuse('self-edit-lockout', `the proven commit changed ${proof.selfEditPaths[0] ?? ''}`);
    }
    const locked = lockedBy(expected.changedFiles, expected.controlPaths);
    if (locked !== null) return refuse('self-edit-lockout', `this change touches ${locked}`);
    const globs = [...expected.inert ?? [], ...expected.runtimes.flatMap((r) => r.owns)];
    const stray = expected.changedFiles.find((f) => !matchesAnyGlob(f, globs));
    if (stray !== undefined) return refuse('unattributed-change', `no runtime owns ${stray}`);
    const twice = repeated(expected.runtimes.map((r) => r.toolchain.runtime));
    if (expected.runtimes.length === 0 || twice !== undefined) return refuse('bad-expectation',
          twice === undefined ? 'no runtime is expected' : `${twice} is expected twice`);

    const reuse: PolyglotRuntime[] = [], rerun: RuntimeRerun[] = [];
    for (const { toolchain, inputs, owns } of expected.runtimes) {
      const { runtime } = toolchain, proof = payload.ecosystems.find((e) => e.runtime === runtime);
      const reason: RerunReason | null = !proof ? 'not-in-passport'
        : proof.toolchainDigest !== toolchainDigestOf(toolchain) ? 'toolchain-mismatch'
          // Owning a changed file is enough, even with equal digests: then the list of inputs has left that file out.
          : proof.inputsDigest !== inputsDigestOf(inputs) || expected.changedFiles.some((f) => matchesAnyGlob(f, owns)) ? 'inputs-changed' : null;
      if (reason === null) reuse.push(runtime); else rerun.push({ runtime, reason });
    }
    const [first] = rerun;
    return reuse.length > 0 || !first ? { ok: true, reuse, rerun } : refuse(first.reason, `nothing is reusable, first ${first.runtime}`, rerun);
  } catch (error) {
    return refuse('bad-expectation', error instanceof Error ? error.message : String(error));
  }
}
