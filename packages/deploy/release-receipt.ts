// release-receipt: may exactly this commit go live? One signed record of a test run in, yes or every reason why not out.
//   signReleaseRun           the box that ran the tests signs what it saw. The machine that releases never holds the key.
//   evaluateReleaseReceipt   refuses a run of another commit, an old one, one where a service ran another version, a step that
//                            ran on a stand-in and needed the real thing, a step nobody ran, and anything it cannot read.
// The record is the kernel's Receipt over the hash of the run; the steps go through the cutover gate. No clock and no files here.
import { createPublicKey, sign, type KeyObject } from 'node:crypto';
import { isRecord, unknownKeys } from '../contract/contract.api.ts';
import { instantMs, parseKernelReceipt, receiptSigningPayload, RECEIPT_SCHEMA, type KernelReceipt } from '../contract/kernel.api.ts';
import { evaluateCutoverEvidence, type GateVerdict } from '../rewrite-gates/index.ts';
import { canonical, verifyEd25519 } from '../teeth/index.ts';
import { sha256Hex } from './mediamtx-double.ts';

const OUTCOMES = ['pass', 'fail', 'not-measured', 'skipped'] as const;
const KINDS = ['real', 'double'] as const;
export interface ReleaseStep {
  readonly id: string; readonly exit: number; readonly outcome: (typeof OUTCOMES)[number];
  /** What it ran on. A step that needs the real server and does not say so is refused. */
  readonly kind?: (typeof KINDS)[number];
  /** SHA-256 of the step's own output, so the log can be checked against the record later. */
  readonly bodySha256: string;
}
/** `services`: each service that was up, with the full commit it was running. `ranOn`: the box, for a person who reads this later. */
export interface ReleaseRun { readonly ranOn: string; readonly steps: readonly ReleaseStep[]; readonly services: Readonly<Record<string, string>> }
export interface SignedRelease { readonly receipt: KernelReceipt; readonly run: ReleaseRun }
export interface ReleaseWanted {
  readonly commit: string;
  /** Milliseconds, passed in. */
  readonly now: number; readonly maxAgeMs: number;
  readonly requiredSteps: readonly string[];
  /** Steps that count only when they ran on the real thing. */
  readonly needsReal: readonly string[];
  /** Every service this release starts, and no other. */
  readonly services: readonly string[];
  /** Pinned public keys by name, as base64 SPKI DER. They live with the releasing repo, never in the record. */
  readonly keys: Readonly<Record<string, string>>;
}

const COMMIT = /^[0-9a-f]{40}$/;
/** Two machines' clocks differ a little. */
const CLOCK_DRIFT_MS = 60_000;
const oneOf = <T extends string>(all: readonly T[], v: unknown): v is T => (all as readonly unknown[]).includes(v);
const runDigest = (run: ReleaseRun): string => sha256Hex(Buffer.from(canonical(run)));

/** Both parsers throw what is wrong: the signer stops there, and the check below turns it into a refusal. */
const need = (fine: boolean, why: string): void => { if (!fine) throw new TypeError(why); };
function parseStep(v: unknown): ReleaseStep {
  if (!isRecord(v) || typeof v['id'] !== 'string' || v['id'] === '') throw new TypeError('a step has no id');
  const { id, exit, outcome, kind, bodySha256 } = v, extra = unknownKeys(v, ['id', 'exit', 'outcome', 'kind', 'bodySha256']);
  need(extra.length === 0, `${id}: unknown field ${extra.join(', ')}`);
  if (typeof exit !== 'number' || !Number.isInteger(exit)) throw new TypeError(`${id}: no exit code`);
  if (!oneOf(OUTCOMES, outcome)) throw new TypeError(`${id}: outcome must be one of ${OUTCOMES.join(', ')}`);
  if (kind !== undefined && !oneOf(KINDS, kind)) throw new TypeError(`${id}: kind must be real or double`);
  if (typeof bodySha256 !== 'string') throw new TypeError(`${id}: no hash of its output`);
  return { id, exit, outcome, bodySha256, ...(kind === undefined ? {} : { kind }) };
}
function parseRun(v: unknown): ReleaseRun {
  if (!isRecord(v) || unknownKeys(v, ['ranOn', 'steps', 'services']).length > 0) throw new TypeError('this is not a release run');
  const { ranOn, steps, services } = v;
  if (typeof ranOn !== 'string' || ranOn === '') throw new TypeError('the run does not say which box it ran on');
  if (!Array.isArray(steps) || !isRecord(services)) throw new TypeError('the run has no steps or no services');
  const versions = Object.entries(services).map(([name, commit]): [string, string] => {
    if (typeof commit !== 'string') throw new TypeError(`${name}: no version`);
    return [name, commit];
  });
  return { ranOn, steps: steps.map(parseStep), services: Object.fromEntries(versions) };
}

/** What the test box writes. Throws when its own record would not be readable: a box that signs nonsense should stop there. */
export function signReleaseRun(run: ReleaseRun, by: {
  readonly id: string; readonly commit: string; readonly at: string; readonly keyName: string; readonly key: KeyObject;
}): SignedRelease {
  const read = parseRun(run);
  const bad = read.steps.some((s) => s.outcome === 'fail' || s.exit !== 0), all = read.steps.every((s) => s.outcome === 'pass');
  const record = (sig?: string): KernelReceipt => {
    const r = parseKernelReceipt({
      schema: RECEIPT_SCHEMA, id: by.id, subject: by.commit, verdict: bad ? 'fail' : all ? 'pass' : 'inconclusive', producedAt: by.at,
      inputsSha256: runDigest(read), signerKid: by.keyName, sig: sig ?? `${'A'.repeat(86)}==`,
    });
    if (!r.ok) throw new TypeError(r.error);
    return r.value;
  };
  return { receipt: record(sign(null, Buffer.from(receiptSigningPayload(record())), by.key).toString('base64')), run: read };
}

function signatureProblem(r: KernelReceipt, keys: ReleaseWanted['keys']): string | null {
  if (r.signerKid === undefined || r.sig === undefined) return 'the record is not signed';
  const der = Object.hasOwn(keys, r.signerKid) ? keys[r.signerKid] : undefined;
  if (der === undefined) return `no pinned key is called ${r.signerKid}`;
  try {
    const key = createPublicKey({ key: Buffer.from(der, 'base64'), format: 'der', type: 'spki' });
    return verifyEd25519(receiptSigningPayload(r), r.sig, key) ? null : `the signature is not from ${r.signerKid}`;
  } catch { return `the pinned key ${r.signerKid} is not a public key`; }
}

/** Yes only when nothing speaks against it. `signed` is what the file held, read as JSON and otherwise untouched. */
export function evaluateReleaseReceipt(signed: unknown, want: ReleaseWanted): GateVerdict {
  const refuse = (why: string): GateVerdict => ({ allow: false, reasons: [why] });
  if (!isRecord(signed) || unknownKeys(signed, ['receipt', 'run']).length > 0) return refuse('this is not a signed release run');
  const receipt = parseKernelReceipt(signed['receipt']);
  if (!receipt.ok) return refuse(receipt.error);
  let run: ReleaseRun;
  try { run = parseRun(signed['run']); } catch (e) { return refuse(e instanceof Error ? e.message : String(e)); }
  const { subject, verdict, inputsSha256, producedAt } = receipt.value, reasons: string[] = [];
  const check = (fine: boolean, why: string): void => { if (!fine) reasons.push(why); };

  const forged = signatureProblem(receipt.value, want.keys);
  check(forged === null, forged ?? '');
  check(runDigest(run) === inputsSha256, 'the run is not the one that was signed');
  check(COMMIT.test(want.commit), 'the commit to release is not all 40 characters');
  check(COMMIT.test(subject) && subject === want.commit, `the run tested ${subject}, not ${want.commit}`);
  check(verdict === 'pass', `the run ended as ${verdict}`);
  // Written so that a missing number refuses: every comparison with NaN is false.
  const age = want.now - instantMs(producedAt);
  check(want.maxAgeMs > 0 && age <= want.maxAgeMs, `the run of ${producedAt} is too old`);
  check(age >= -CLOCK_DRIFT_MS, `the run of ${producedAt} lies in the future`);

  check(want.services.length > 0, 'nobody said which services this release starts');
  for (const name of want.services) {
    const ran = Object.hasOwn(run.services, name) ? run.services[name] : undefined;
    check(ran === want.commit, ran === undefined ? `${name}: was not up in the run` : `${name}: ran ${ran}`);
  }
  for (const name of Object.keys(run.services)) check(want.services.includes(name), `${name}: was up in the run, and this release does not start it`);

  for (const s of run.steps) check(s.outcome === 'pass', `${s.id}: ${s.outcome}`);
  for (const id of want.needsReal) {
    const ran = run.steps.filter((s) => s.id === id);
    check(ran.length > 0 && ran.every((s) => s.kind === 'real'), `${id}: must run on the real thing, and the record says ${ran[0]?.kind ?? 'nothing'}`);
  }
  const receipts = run.steps.map((s) => ({ step: s.id, sha256: s.bodySha256, exitCode: s.exit, commit: subject }));
  reasons.push(...evaluateCutoverEvidence({ headCommit: want.commit, requiredSteps: want.requiredSteps, receipts }).reasons);
  return { allow: reasons.length === 0, reasons };
}
