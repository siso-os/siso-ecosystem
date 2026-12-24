#!/usr/bin/env node
// Bind the covered inputs, command, TAP names, counts and planted failures to a single witness.
// Offline checks verify retained outputs. Live checks replay the verifier and every planted failure.
// The committed public key supports offline verification of release signatures.
import { spawn, spawnSync } from 'node:child_process';
import { createHmac, createPrivateKey, createPublicKey, generateKeyPairSync, sign as edSign, timingSafeEqual, verify as edVerify, type KeyObject } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { inShard, isRecord, mapBounded, parseJson, parseShard, readJsonOrNull, strings, verifierPaths } from '../contract/contract.api.ts';
import {
  DEFAULT_SKIP_COPY, fastCloneSync, inputsSha, killedByAssertion, proveCosts, sha256, walk as walkInputs, writeMutatedFile,
} from '../truth/index.ts';
import { childEnv, endedEarly, TAP_ENDED, parseTap, tapFailures, type Summary } from './strict-test-assert.ts';

export const SCHEMA = 'siso.proof/3';
export const RECEIPT_DIR = '.siso/receipts/proof';
/** The committed Ed25519 public key receipts are checked against (repo-relative). */
export const SIGNER_FILE = 'packages/teeth/proof-signer.json';
const SIGNER_SCHEMA = 'siso.proof-signer/1';
export { globRx } from '../truth/index.ts';

export interface Planted { readonly id: string; readonly file: string; readonly from: string; readonly to: string }
export interface Feature { readonly id: string; readonly paths: readonly string[]; readonly verifier: readonly string[]; readonly planted: readonly Planted[] }
// This verifier compares both repositories' git status before and after its run. Other writers must wait for it.
export async function mapProofWriters<T extends Feature | { f: Feature }, R>(
  items: readonly T[], jobs: number, run: (item: T) => Promise<R>,
): Promise<R[]> {
  const snapshot = (item: Feature | { f: Feature }) => ('f' in item ? item.f : item).verifier.includes('test/siso-kb.test.ts');
  const first = await mapBounded(items.filter(snapshot), 1, run);
  return first.concat(await mapBounded(items.filter(item => !snapshot(item)), jobs, run));
}

export interface RunWitness { readonly exit: number | null; readonly outputSha256: string; readonly summary: Summary | null; readonly testsSha256: string }
export interface PlantedRun { readonly id: string; readonly killed: boolean; readonly exit: number | null; readonly outputSha256: string }
export interface Receipt {
  readonly schema: string;
  readonly feature: string;
  readonly verifier: readonly string[];
  readonly tree: { readonly files: number; readonly sha256: string };
  readonly runs: readonly RunWitness[];
  readonly planted: readonly PlantedRun[];
  readonly node: string;
  readonly witness: string;
  readonly sig: string | null;
  /** Base64 Ed25519 signature over the witness, by the key whose public half is SIGNER_FILE; null when unsigned. */
  readonly ed25519: string | null;
}

export function parseFeatures(value: unknown): Feature[] {
  const list = isRecord(value) ? value['features'] : undefined;
  if (!Array.isArray(list)) throw new TypeError('features file: expected { "features": [...] }');
  return list.map((f, i) => {
    if (!isRecord(f) || typeof f['id'] !== 'string' || !/^[a-z0-9][a-z0-9._-]*$/.test(f['id'])) throw new TypeError(`features[${i}].id: a lowercase dotted id`);
    const verifier = strings(f['verifier']);
    if (!verifier.length) throw new TypeError(`features[${i}].verifier: an argv array`);
    const planted = (Array.isArray(f['planted']) ? f['planted'] : []).map((p, j) => {
      if (!isRecord(p) || typeof p['id'] !== 'string' || typeof p['file'] !== 'string' || typeof p['from'] !== 'string' || typeof p['to'] !== 'string') throw new TypeError(`features[${i}].planted[${j}]: { id, file, from, to }`);
      return { id: p['id'], file: p['file'], from: p['from'], to: p['to'] };
    });
    return { id: f['id'], paths: verifierPaths(strings(f['paths']), verifier), verifier, planted };
  });
}

export const walk = (root: string) => walkInputs(root, DEFAULT_SKIP_COPY);
interface TreeCache { readonly files: readonly string[]; readonly hashes: Map<string, string> }
const makeTreeCache = (root: string): TreeCache => ({ files: walk(root), hashes: new Map() });
export function treeOf(root: string, globs: readonly string[], cache?: TreeCache): { files: number; sha256: string } {
  return inputsSha(root, globs, cache?.files ?? walk(root), cache?.hashes);
}

/** JSON with object keys sorted at every depth: the witness must not depend on key order. */
export function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (isRecord(v)) return `{${Object.keys(v).toSorted().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`;
  return JSON.stringify(v) ?? 'null';
}
export function witnessOf(r: Omit<Receipt, 'witness' | 'sig' | 'ed25519'>): string {
  return sha256(canonical({ schema: r.schema, feature: r.feature, verifier: r.verifier, tree: r.tree, runs: r.runs, planted: r.planted, node: r.node }));
}
export const sign = (witness: string, key: string): string => createHmac('sha256', key).update(witness).digest('hex');
const sameHex = (a: string, b: string): boolean => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
export const signEd25519 = (witness: string, key: KeyObject): string => edSign(null, Buffer.from(witness), key).toString('base64');
export function verifyEd25519(witness: string, sig: string, key: KeyObject): boolean {
  if (!/^[A-Za-z0-9+/]{86}==$/.test(sig)) return false;
  try { return edVerify(null, Buffer.from(witness), key, Buffer.from(sig, 'base64')); } catch { return false; }
}
/** The public key in a siso.proof-signer/1 file (base64 SPKI DER), or null when the file is missing or not one. */
export function readSigner(file: string): KeyObject | null {
  const v = readJsonOrNull(file);
  if (!isRecord(v) || v['schema'] !== SIGNER_SCHEMA || v['alg'] !== 'ed25519' || typeof v['publicKey'] !== 'string') return null;
  try { return createPublicKey({ key: Buffer.from(v['publicKey'], 'base64'), format: 'der', type: 'spki' }); } catch { return null; }
}
export function signerJson(key: KeyObject): string {
  return `${JSON.stringify({ schema: SIGNER_SCHEMA, alg: 'ed25519', publicKey: key.export({ format: 'der', type: 'spki' }).toString('base64') }, null, 2)}\n`;
}
/** The private signing key from SISO_PROOF_SIGNING_KEY_FILE (PKCS8 PEM), or undefined when unset. Throws on a bad file. */
export function signingKeyFromEnv(env: NodeJS.ProcessEnv = process.env): KeyObject | undefined {
  const file = env['SISO_PROOF_SIGNING_KEY_FILE'];
  if (file === undefined || file === '') return undefined;
  const key = createPrivateKey(readFileSync(file));
  if (key.asymmetricKeyType !== 'ed25519') throw new TypeError('SISO_PROOF_SIGNING_KEY_FILE is not an Ed25519 private key');
  return key;
}
export function keygen(): { privatePem: string; publicKey: KeyObject } {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return { privatePem: privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(), publicKey };
}

/** The names of every test in a TAP report, sorted, hashed: the same suite gives the same witness. */
export function testsWitness(tap: string): string {
  const names = [...tap.matchAll(/^\s*(?:not )?ok \d+ - (.+?)(?: # (?:SKIP|TODO)\b.*)?$/gm)].map((m) => m[1] ?? '').toSorted();
  return sha256(names.join('\n'));
}

function argvFor(verifier: readonly string[]): string[] {
  const [head = '', ...rest] = verifier;
  const argv = [head === 'node' ? process.execPath : head, ...rest];
  const t = argv.indexOf('--test');
  if (t >= 0 && !argv.some((a) => a.startsWith('--test-reporter'))) argv.splice(t + 1, 0, TAP_ENDED);
  return argv;
}
const KEPT = new RegExp(['^TAP version \\d+$', '^\\s*(?:not )?ok \\d+ - ', '^# (?:tests|suites|pass|fail|cancelled|skipped|todo) \\d+$',
  '^# files ended \\d+ of \\d+, not '].join('|'));
/**
 * What a receipt keeps of a TAP report: the version line, every ok / not ok line (names, nesting, SKIP and TODO
 * directives), the runner's summary counts and the line that names files which ended too early. That is everything the
 * witness and the checks read; diagnostics, stack traces and timings are dropped, so a kept output never
 * carries a machine path, a printed fixture or a token shape.
 */
export function keptTap(tap: string): string {
  return `${tap.split('\n').filter((l) => KEPT.test(l)).join('\n')}\n`;
}
/** The exit of a run, or null when it did not finish. A test that ends its own process with exit 0 did not finish either. */
const exitOf = (status: number | null, args: readonly string[], raw: string): number | null =>
  (status === 0 && args.includes(TAP_ENDED) && endedEarly(raw) !== '' ? null : status);
function runVerifier(cwd: string, verifier: readonly string[]): VerifierRun {
  const [cmd = '', ...args] = argvFor(verifier);
  const r = spawnSync(cmd, args, { cwd, env: { ...childEnv(), TZ: 'UTC' }, encoding: 'utf8', timeout: 600_000, maxBuffer: 64 * 1024 * 1024 });
  const raw = `${r.stdout ?? ''}${r.stderr ?? ''}`;
  return { exit: r.error ? null : exitOf(r.status, args, raw), out: keptTap(raw), raw };
}
function runVerifierAsync(
  cwd: string, verifier: readonly string[], signal?: AbortSignal,
): Promise<VerifierRun & { readonly aborted: boolean }> {
  return new Promise((resolveRun) => {
    if (signal?.aborted) { resolveRun({ exit: null, out: '', raw: '', aborted: true }); return; }
    const [cmd = '', ...args] = argvFor(verifier);
    let out = '', done = false;
    const child = spawn(cmd, args, { cwd, env: { ...childEnv(), TZ: 'UTC' }, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const killGroup = (): void => {
      try { if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
    };
    const finish = (exit: number | null, aborted: boolean): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolveRun({ exit: exitOf(exit, args, out), out: keptTap(out), raw: out, aborted });
    };
    const onAbort = (): void => { killGroup(); finish(null, true); };
    signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => { killGroup(); finish(null, false); }, 600_000);
    const add = (b: Buffer): void => { if (out.length < 64 * 1024 * 1024) out += b.toString('utf8'); };
    child.stdout.on('data', add);
    child.stderr.on('data', add);
    child.once('error', () => finish(null, false));
    child.once('close', (code) => { killGroup(); finish(code, false); });
  });
}

export interface ProveOptions {
  readonly key?: string | undefined; readonly tmp?: string | undefined; readonly tmpPrefix?: string | undefined; readonly receipts?: string | undefined
  /** Ed25519 private key: mint (and a green --verify-live) signs the witness with it. */
  readonly signingKey?: KeyObject | undefined
}

/** Runs `mutant` in a scratch copy of the repo; killed only when a test assertion fails (killedByAssertion): a mutant
 *  that stops the module loading, or a run that times out or crashes, survives, as in siso-ach-mutate. */
interface VerifierRun { readonly exit: number | null; readonly out: string; readonly raw: string }
interface PlantedOutput { readonly run: PlantedRun; readonly out: string }
/** A scratch copy of the repo with the mutant in it; `planted` is false when its anchor is not there exactly once. The caller removes it. */
function plantedCopy(repo: string, p: Planted, opts: ProveOptions): { readonly copy: string; readonly planted: boolean } {
  const copy = mkdtempSync(join(opts.tmp ?? tmpdir(), opts.tmpPrefix ?? 'siso-proof-'));
  fastCloneSync(repo, copy, { skip: DEFAULT_SKIP_COPY });
  // The pinned dev tools stay reachable (read-only symlink, as siso-ach-mutate does): a mutant must die to an
  // assertion, never to a missing module.
  if (existsSync(join(repo, 'node_modules'))) symlinkSync(join(repo, 'node_modules'), join(copy, 'node_modules'), 'dir');
  const file = join(copy, p.file);
  const text = existsSync(file) ? readFileSync(file, 'utf8') : '';
  const planted = text.split(p.from).length - 1 === 1;
  if (planted) writeMutatedFile(file, text.replace(p.from, p.to));
  return { copy, planted };
}
function judged(p: Planted, r: VerifierRun | null): PlantedOutput {
  if (r === null) {
    const run = { id: p.id, killed: false, exit: null, outputSha256: sha256('') };
    return { run, out: `# planted ${p.id}: anchor not found exactly once in ${p.file}\n` };
  }
  const s = parseTap(r.out);
  const killed = r.exit !== null && (r.exit !== 0 || (s !== null && s.fail > 0)) && killedByAssertion(r.raw);
  return { run: { id: p.id, killed, exit: r.exit, outputSha256: sha256(r.out) }, out: r.out };
}
function runPlanted(repo: string, f: Feature, p: Planted, opts: ProveOptions): PlantedOutput {
  const { copy, planted } = plantedCopy(repo, p, opts);
  try { return judged(p, planted ? runVerifier(copy, f.verifier) : null); } finally { rmSync(copy, { recursive: true, force: true }); }
}
async function runPlantedAsync(repo: string, f: Feature, p: Planted, opts: ProveOptions): Promise<PlantedOutput> {
  const { copy, planted } = plantedCopy(repo, p, opts);
  try { return judged(p, planted ? await runVerifierAsync(copy, f.verifier) : null); } finally { rmSync(copy, { recursive: true, force: true }); }
}

const receiptPath = (repo: string, id: string, dir = RECEIPT_DIR): string => join(repo, dir, `${id}.json`);
const outputDir = (repo: string, id: string, dir = RECEIPT_DIR): string => join(repo, dir, id);

/** Two green runs, every planted mutant, one witness; writes the receipt and the outputs it hashes. */
interface Ahead { readonly before: Receipt['tree']; readonly planted: readonly PlantedOutput[] }
export function mint(repo: string, f: Feature, opts: ProveOptions = {}, ahead?: Ahead): Receipt {
  const before = ahead?.before ?? treeOf(repo, f.paths);
  const outputs: Array<[string, string]> = [];
  const runs: RunWitness[] = [];
  for (let i = 1; i <= 2; i++) {
    const r = runVerifier(repo, f.verifier);
    outputs.push([`run-${i}.tap`, r.out]);
    runs.push({ exit: r.exit, outputSha256: sha256(r.out), summary: parseTap(r.out), testsSha256: testsWitness(r.out) });
  }
  const tree = treeOf(repo, f.paths);
  if (tree.sha256 !== before.sha256) throw new Error(`${f.id}: the verifier changed the files it covers`);
  const planted: PlantedRun[] = [];
  for (const [i, p] of f.planted.entries()) {
    const r = ahead?.planted[i] ?? runPlanted(repo, f, p, opts);
    outputs.push([`planted-${p.id}.tap`, r.out]);
    planted.push(r.run);
  }
  const body = { schema: SCHEMA, feature: f.id, verifier: [...f.verifier], tree, runs, planted, node: process.version };
  const witness = witnessOf(body);
  const receipt: Receipt = { ...body, witness, sig: opts.key ? sign(witness, opts.key) : null, ed25519: opts.signingKey ? signEd25519(witness, opts.signingKey) : null };
  rmSync(outputDir(repo, f.id, opts.receipts), { recursive: true, force: true });
  mkdirSync(outputDir(repo, f.id, opts.receipts), { recursive: true });
  for (const [name, text] of outputs) writeFileSync(join(outputDir(repo, f.id, opts.receipts), name), text);
  writeFileSync(receiptPath(repo, f.id, opts.receipts), `${JSON.stringify(receipt, null, 2)}\n`);
  return receipt;
}

/** mint, with up to `jobs` planted mutants running at once, each in its own copy. The tree is read before the first copy is made. */
async function mintAhead(repo: string, f: Feature, opts: ProveOptions, jobs: number): Promise<Receipt> {
  const before = treeOf(repo, f.paths);
  return mint(repo, f, opts, { before, planted: await mapBounded(f.planted, jobs, (p) => runPlantedAsync(repo, f, p, opts)) });
}

function parseSummary(v: unknown): Summary | null {
  if (!isRecord(v)) return null;
  const n = (k: string): number => (typeof v[k] === 'number' ? v[k] : -1);
  const s = { tests: n('tests'), suites: n('suites'), pass: n('pass'), fail: n('fail'), cancelled: n('cancelled'), skipped: n('skipped'), todo: n('todo') };
  return Object.values(s).every((x) => x >= 0) ? s : null;
}
export function parseReceipt(v: unknown): Receipt | null {
  if (!isRecord(v) || typeof v['schema'] !== 'string' || typeof v['feature'] !== 'string' || !isRecord(v['tree'])) return null;
  const tree = v['tree'];
  if (typeof tree['files'] !== 'number' || typeof tree['sha256'] !== 'string') return null;
  const runs = (Array.isArray(v['runs']) ? v['runs'] : []).filter(isRecord).map((r) => ({
    exit: typeof r['exit'] === 'number' ? r['exit'] : null,
    outputSha256: typeof r['outputSha256'] === 'string' ? r['outputSha256'] : '',
    summary: parseSummary(r['summary']),
    testsSha256: typeof r['testsSha256'] === 'string' ? r['testsSha256'] : '',
  }));
  const planted = (Array.isArray(v['planted']) ? v['planted'] : []).filter(isRecord).map((p) => ({
    id: typeof p['id'] === 'string' ? p['id'] : '',
    killed: p['killed'] === true,
    exit: typeof p['exit'] === 'number' ? p['exit'] : null,
    outputSha256: typeof p['outputSha256'] === 'string' ? p['outputSha256'] : '',
  }));
  return {
    schema: v['schema'], feature: v['feature'], verifier: strings(v['verifier']), tree: { files: tree['files'], sha256: tree['sha256'] }, runs, planted,
    node: typeof v['node'] === 'string' ? v['node'] : '', witness: typeof v['witness'] === 'string' ? v['witness'] : '', sig: typeof v['sig'] === 'string' ? v['sig'] : null,
    ed25519: typeof v['ed25519'] === 'string' ? v['ed25519'] : null,
  };
}

const cleanRun = (s: Summary | null): boolean => s !== null && s.tests > 0 && s.fail === 0 && s.skipped === 0 && s.todo === 0 && s.cancelled === 0;

export interface CheckOptions extends ProveOptions {
  readonly verifyLive?: boolean; readonly requireSignature?: boolean
  /** The committed Ed25519 public key; a receipt it signed is trusted offline, a receipt it does not verify is red. */
  readonly publicKey?: KeyObject | null | undefined
  /** Re-run the verifier now for every receipt without a valid Ed25519 signature (local verify's prove step). */
  readonly liveUnsigned?: boolean
  /** Optional shared walk/hash cache across features in one repo check pass. */
  readonly treeCache?: TreeCache | undefined
  /** This offline pass runs ahead of a live re-proof (check --verify-live's first phase): an unsigned receipt under the
   *  key waits for the live run that signs it. Red here, CI's signed step could never pass: only that run signs. */
  readonly liveNext?: boolean
}

/** How a run ended, for a red line; `out` names the files that ended before their tests were done. */
function ending(exit: number | null, out: string): string {
  if (exit !== null) return `exit ${exit}`;
  return /^# files ended .*, not /m.test(out) ? endedEarly(out) : 'it did not finish';
}
/** The verifier run now: it must pass clean and run exactly the tests the receipt recorded (the test-count witness). */
function checkLiveResult(live: { exit: number | null; out: string }, recorded: RunWitness | undefined): string[] {
  const s = parseTap(live.out);
  if (live.exit !== 0 || !cleanRun(s)) {
    return [`live run is not a clean pass (${ending(live.exit, live.out)})${tapFailures(live.out, 3).map((f) => `\n      ${f}`).join('')}`];
  }
  if (s?.tests !== recorded?.summary?.tests || testsWitness(live.out) !== recorded?.testsSha256) {
    return [`live run's test witness differs from the receipt (${String(s?.tests)} tests now, ${String(recorded?.summary?.tests)} recorded)`];
  }
  return [];
}
function liveRun(repo: string, f: Feature, recorded: RunWitness | undefined): string[] {
  return checkLiveResult(runVerifier(repo, f.verifier), recorded);
}
export interface Verdict { readonly feature: string; readonly proven: boolean; readonly why: readonly string[] }

export function check(repo: string, f: Feature, opts: CheckOptions = {}): Verdict {
  const why: string[] = [];
  const raw = readJsonOrNull(receiptPath(repo, f.id, opts.receipts));
  if (raw === null) return { feature: f.id, proven: false, why: ['no receipt: run mint'] };
  if (isRecord(raw) && raw['schema'] !== SCHEMA) return { feature: f.id, proven: false, why: [`schema ${String(raw['schema'])} has no witness (a hash-only receipt is forgeable in 154 ms): re-mint as ${SCHEMA}`] };
  const r = parseReceipt(raw);
  if (r === null) return { feature: f.id, proven: false, why: ['the receipt does not parse'] };
  if (r.feature !== f.id || canonical(r.verifier) !== canonical(f.verifier)) why.push('the receipt was made for another feature or verifier');
  if (!sameHex(witnessOf(r), r.witness)) why.push('the witness does not recompute: a field was edited after minting (a re-hash of the tree is exactly this)');
  const now = treeOf(repo, f.paths, opts.treeCache);
  if (now.sha256 !== r.tree.sha256) why.push('stale: the covered files changed since the receipt');
  const kept = (name: string, digest: string): void => {
    const file = join(outputDir(repo, f.id, opts.receipts), name);
    if (!existsSync(file)) why.push(`${name} is missing: the output the witness hashes is gone`);
    else if (sha256(readFileSync(file, 'utf8')) !== digest) why.push(`${name} does not match its digest`);
  };
  if (r.runs.length !== 2) why.push(`${r.runs.length} run(s) recorded; 2 green runs are required`);
  for (const [i, run] of r.runs.entries()) {
    kept(`run-${i + 1}.tap`, run.outputSha256);
    const file = join(outputDir(repo, f.id, opts.receipts), `run-${i + 1}.tap`), text = existsSync(file) ? readFileSync(file, 'utf8') : '';
    if (run.exit !== 0 || !cleanRun(run.summary)) why.push(`run ${i + 1} is not a clean pass (${ending(run.exit, text)}, ${run.summary ? `${run.summary.tests} tests, ${run.summary.fail} fail, ${run.summary.skipped} skipped, ${run.summary.todo} todo` : 'no summary'})`);
    if (existsSync(file)) {
      if (testsWitness(text) !== run.testsSha256 || canonical(parseTap(text)) !== canonical(run.summary)) why.push(`run ${i + 1}: the kept output does not give the recorded test witness`);
    }
  }
  const [a, b] = r.runs;
  if (a && b && (a.summary?.tests !== b.summary?.tests || a.testsSha256 !== b.testsSha256)) why.push('the two runs ran different tests');
  if (!f.planted.length) why.push('no planted mutant: a verifier that never failed proves nothing');
  for (const p of f.planted) {
    const run = r.planted.find((x) => x.id === p.id);
    if (!run) why.push(`planted ${p.id} has no run`);
    else {
      kept(`planted-${p.id}.tap`, run.outputSha256);
      if (!run.killed) why.push(`planted ${p.id} survived`);
    }
  }
  // An unsigned receipt passes under the key only when it is re-proven live now (CI): the live run is then the proof,
  // and the receipt is signed in CI's workspace. Offline, an unsigned receipt under the key is red.
  let signNow = false;
  if (opts.key) {
    if (r.sig === null) {
      if (opts.verifyLive || opts.liveNext) signNow = true;
      else why.push('unsigned: CI holds SISO_PROOF_KEY and accepts only receipts it signed');
    }
    else if (!sameHex(sign(r.witness, opts.key), r.sig)) why.push('the signature does not verify under SISO_PROOF_KEY');
  } else if (opts.requireSignature) why.push('--require-signature without SISO_PROOF_KEY: the signature cannot be checked');
  // A receipt signed by the committed Ed25519 key was minted where the private key lives: trusted offline. A signature
  // that does not verify (a recomputed witness keeps the old one) is red; an unsigned receipt is re-run live.
  const edSigned = r.ed25519 !== null && opts.publicKey ? verifyEd25519(r.witness, r.ed25519, opts.publicKey) : false;
  if (r.ed25519 !== null && opts.publicKey && !edSigned) why.push('the Ed25519 signature does not verify under the committed signer key: the witness was recomputed after signing');
  if (opts.verifyLive && why.length === 0) {
    why.push(...liveRun(repo, f, a));
    for (const p of f.planted) if (!runPlanted(repo, f, p, opts).run.killed) why.push(`live: planted ${p.id} survives now`);
    if (why.length === 0 && ((signNow && opts.key) || (opts.signingKey && !edSigned))) {
      const signed = { ...r, sig: signNow && opts.key ? sign(r.witness, opts.key) : r.sig, ed25519: opts.signingKey ? signEd25519(r.witness, opts.signingKey) : r.ed25519 };
      writeFileSync(receiptPath(repo, f.id, opts.receipts), `${JSON.stringify(signed, null, 2)}\n`);
    }
  } else if (opts.liveUnsigned && !edSigned && why.length === 0) why.push(...liveRun(repo, f, a).map((w) => `unsigned, re-run live: ${w}`));
  return { feature: f.id, proven: why.length === 0, why };
}

export async function main(argv: readonly string[]): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({ args: [...argv], allowPositionals: true, options: {
      repo: { type: 'string', default: '.' }, features: { type: 'string', default: 'proof.features.json' }, only: { type: 'string' }, receipts: { type: 'string', default: RECEIPT_DIR },
      'verify-live': { type: 'boolean', default: false }, 'require-signature': { type: 'boolean', default: false },
      'live-unsigned': { type: 'boolean', default: false }, signer: { type: 'string', default: SIGNER_FILE }, 'private-out': { type: 'string' },
      jobs: { type: 'string', default: '1' }, shard: { type: 'string' },
    } });
  } catch (error) {
    process.stderr.write(`prove-anti-forge: ${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }
  const { values, positionals } = parsed;
  const cmd = positionals[0];
  const repo = resolve(values.repo);
  if (cmd === 'keygen') {
    const out = values['private-out'];
    if (out === undefined) { process.stderr.write('prove-anti-forge: keygen needs --private-out FILE (outside the repo; it becomes the CI secret)\n'); return 2; }
    const k = keygen();
    writeFileSync(resolve(out), k.privatePem, { mode: 0o600, flag: 'wx' });
    writeFileSync(resolve(repo, values.signer), signerJson(k.publicKey));
    process.stdout.write(`prove-anti-forge: wrote the public key to ${values.signer}; the private key is the CI secret behind SISO_PROOF_SIGNING_KEY_FILE\n`);
    return 0;
  }
  if (cmd !== 'mint' && cmd !== 'check') { process.stderr.write('usage: prove-anti-forge.ts mint|check|keygen [--repo .] [--features FILE] [--receipts DIR] [--only ID] [--verify-live] [--require-signature] [--live-unsigned] [--signer FILE]\n'); return 2; }
  const featuresFile = resolve(repo, values.features);
  if (!existsSync(featuresFile)) { process.stderr.write(`prove-anti-forge: ${featuresFile} not found\n`); return 2; }
  let features: Feature[];
  try {
    features = parseFeatures(parseJson(readFileSync(featuresFile, 'utf8')));
  } catch (error) {
    process.stderr.write(`prove-anti-forge: ${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }
  if (values.only !== undefined) features = features.filter((f) => f.id === values.only);
  if (values.shard !== undefined) {
    // A CI matrix's share, balanced on each feature's known proof cost; its jobs list 1/n..n/n
    // (workflow/proof-shard holds that).
    const shard = parseShard(values.shard);
    if (shard === null || values.only !== undefined) {
      process.stderr.write('prove-anti-forge: --shard is i/n (1 <= i <= n <= 64) and never with --only\n');
      return 2;
    }
    const cost = proveCosts(repo, features.map((f) => f.id));
    features = inShard(features, shard, (f) => cost(f.id));
  }
  if (!features.length) { process.stderr.write('prove-anti-forge: no feature selected\n'); return 2; }
  const key = process.env['SISO_PROOF_KEY'] || undefined;
  let signingKey: KeyObject | undefined;
  try { signingKey = signingKeyFromEnv(); } catch (error) { process.stderr.write(`prove-anti-forge: ${error instanceof Error ? error.message : String(error)}\n`); return 2; }
  const publicKey = readSigner(resolve(repo, values.signer));
  const receipts = values.receipts;
  if (isAbsolute(receipts) || receipts.split(/[\\/]/).includes('..')) { process.stderr.write('prove-anti-forge: --receipts is a directory inside the repo\n'); return 2; }
  mkdirSync(join(repo, receipts), { recursive: true });
  const jobs = Math.max(1, Math.min(12, Number.parseInt(values.jobs, 10) || 1));
  if (cmd === 'mint' && jobs > 1 && values.only === undefined && features.length > 1) {
    const self = fileURLToPath(import.meta.url);
    await mapProofWriters(features, jobs, (f) => new Promise<void>((res, rej) => {
      const child = spawn(process.execPath, [
        self, 'mint', '--repo', repo, '--features', values.features, '--receipts', receipts, '--signer', values.signer, '--only', f.id,
      ], { cwd: repo, env: process.env, stdio: 'ignore' });
      child.once('error', rej);
      child.once('close', (code) => (code === 0 ? res() : rej(new Error(`mint ${f.id} exited ${String(code)}`))));
    }));
  }
  if (cmd === 'check' && features.length > 1) {
    // Phase 1: check ALL receipts, witnesses, digests and Ed25519/HMAC signatures offline first using one shared
    // repo walk. Any offline forgery fails immediately in ~50 ms instead of running unrelated unsigned suites first.
    const treeCache = makeTreeCache(repo);
    const done: string[] = [], offlineFailed: string[] = [];
    const liveQueue: { readonly f: Feature; readonly r: Receipt | null; readonly mtime: number }[] = [];
    for (const f of features) {
      const p = receiptPath(repo, f.id, receipts);
      const v = check(repo, f, {
        key, receipts, signingKey, publicKey, treeCache,
        verifyLive: false, liveNext: values['verify-live'], requireSignature: values['require-signature'], liveUnsigned: false,
      });
      if (!v.proven) { offlineFailed.push(`UNPROVEN ${f.id}: ${v.why.join('; ')}\n`); continue; }
      const r = parseReceipt(readJsonOrNull(p));
      const edSigned = Boolean(r?.ed25519 && publicKey && verifyEd25519(r.witness, r.ed25519, publicKey));
      if (values['verify-live'] || (values['live-unsigned'] && !edSigned)) {
        const mtime = existsSync(p) ? statSync(p).mtimeMs : 0;
        liveQueue.push({ f, r, mtime });
      } else {
        const ed = edSigned ? 'Ed25519-signed' : 'unsigned (local)';
        done.push(`PROVEN   ${f.id}: green twice, every planted mutant killed, witness ${key ? 'HMAC-signed' : ed}\n`);
      }
    }
    if (offlineFailed.length > 0) {
      process.stdout.write(`${[...done, ...offlineFailed].join('')}${done.length}/${features.length} proven\n`);
      return 1;
    }
    if (liveQueue.length === 0) {
      process.stdout.write(`${done.join('')}${done.length}/${features.length} proven\n`);
      return 0;
    }
    const unproven: string[] = [];
    if (values['verify-live']) {
      if (jobs > 1 && values.only === undefined) {
        const self = fileURLToPath(import.meta.url);
        const flags = [
          '--verify-live',
          ...(values['require-signature'] ? ['--require-signature'] : []),
          ...(values['live-unsigned'] ? ['--live-unsigned'] : []),
        ];
        const results = await mapProofWriters(liveQueue, jobs, ({ f }) => new Promise<{ readonly ok: boolean; readonly line: string }>((res, rej) => {
          const child = spawn(process.execPath, [
            self, 'check', '--repo', repo, '--features', values.features, '--receipts', receipts, '--signer', values.signer, '--only', f.id, ...flags,
          ], { cwd: repo, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
          let out = '';
          child.stdout.on('data', (b: Buffer) => { out += b.toString('utf8'); });
          child.stderr.on('data', (b: Buffer) => { out += b.toString('utf8'); });
          child.once('error', rej);
          child.once('close', (code) => {
            const line = out.split('\n').find((l) => l.startsWith('PROVEN') || l.startsWith('UNPROVEN')) ?? `UNPROVEN ${f.id}: exit ${String(code)}`;
            res({ ok: code === 0, line: `${line}\n` });
          });
        }));
        for (const r of results) (r.ok ? done : unproven).push(r.line);
      } else {
        for (const { f } of liveQueue) {
          const v = check(repo, f, {
            key, receipts, signingKey, publicKey, treeCache,
            verifyLive: true, requireSignature: values['require-signature'], liveUnsigned: values['live-unsigned'],
          });
          (v.proven ? done : unproven).push(
            v.proven
              ? `PROVEN   ${f.id}: green twice, every planted mutant killed, witness ${key ? 'HMAC-signed' : 'unsigned, re-run live'}, re-proven live\n`
              : `UNPROVEN ${f.id}: ${v.why.join('; ')}\n`,
          );
        }
      }
    } else {
      const HEAVY = new Set(['db.sql-compat', 'deploy.rehearsal', 'deploy.pull-deploy', 'dst.release-ledger',
        'tools.doc-gc', 'tools.kit-sync-safe', 'tools.oss-check', 'tools.siso-test', 'lint.typeaware-and-deadcode', 'ui-verify.siso-ui']);
      const maxM = Math.max(...liveQueue.map((x) => x.mtime)), fresh = liveQueue.filter((x) => maxM - x.mtime <= 25);
      const lpt = (xs: typeof liveQueue): typeof liveQueue => xs.toSorted((a, b) => Number(HEAVY.has(b.f.id)) - Number(HEAVY.has(a.f.id)) || b.mtime - a.mtime);
      const runBatch = async (batch: typeof liveQueue): Promise<void> => {
        const ac = new AbortController();
        await mapBounded(batch, jobs, async ({ f, r }) => {
          if (ac.signal.aborted) return;
          const live = await runVerifierAsync(repo, f.verifier, ac.signal);
          if (live.aborted) return;
          const errs = checkLiveResult(live, r?.runs[0]);
          if (errs.length) { unproven.push(`UNPROVEN ${f.id}: ${errs.map((w) => `unsigned, re-run live: ${w}`).join('; ')}\n`); ac.abort(); }
          else done.push(`PROVEN   ${f.id}: green twice, every planted mutant killed, witness unsigned, re-run live\n`);
        });
      };
      const split = fresh.length > 0 && fresh.length <= 3 && fresh.length < liveQueue.length;
      if (split) { await runBatch(fresh); if (unproven.length === 0) await runBatch(lpt(liveQueue.filter((x) => !fresh.includes(x)))); }
      else await runBatch(lpt(liveQueue));
    }
    process.stdout.write(`${[...done, ...unproven].join('')}${done.length}/${features.length} proven\n`);
    return unproven.length ? 1 : 0;
  }
  const done: string[] = [], unproven: string[] = []; // failures print last: a 25-line tail (siso-check) still shows each one
  for (const f of features) {
    if (cmd === 'mint' && (jobs === 1 || values.only !== undefined || features.length === 1)) await mintAhead(repo, f, { key, receipts, signingKey }, jobs);
    const v = check(repo, f, { key, receipts, signingKey, publicKey, verifyLive: values['verify-live'], requireSignature: values['require-signature'], liveUnsigned: values['live-unsigned'] });
    const r = v.proven ? parseReceipt(readJsonOrNull(receiptPath(repo, f.id, receipts))) : null;
    const ed = r?.ed25519 && publicKey ? 'Ed25519-signed' : values['live-unsigned'] ? 'unsigned, re-run live' : 'unsigned (local)';
    (v.proven ? done : unproven).push(v.proven ? `PROVEN   ${f.id}: green twice, every planted mutant killed, witness ${key ? 'HMAC-signed' : ed}${values['verify-live'] ? ', re-proven live' : ''}\n` : `UNPROVEN ${f.id}: ${v.why.join('; ')}\n`);
  }
  process.stdout.write(`${[...done, ...unproven].join('')}${done.length}/${features.length} proven\n`);
  return unproven.length ? 1 : 0;
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
