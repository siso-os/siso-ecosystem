// Cached receipt ingestion. A receipt is any JSON file whose name says it records a run (receipt, report, result,
// summary, audit, drill, score). Readers search it breadth-first, so the shallowest matching key wins.
import { createHash, createPublicKey, verify as edVerify } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { sortKeys } from './canonical.ts';
import { isRecord } from './types.ts';
import type { Receipt, SourceFile } from './types.ts';

const RECEIPT_NAME = /receipt|report|result|summary|audit|drill|score|mutation|oracle|crucible|flake|repeat/i;
const NOT_RECEIPT = /^(?:package|package-lock|tsconfig|composer|manifest)\.json$/i;
const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?/;

export function findReceipts(files: readonly SourceFile[], json: (rel: string) => unknown): Receipt[] {
  return files
    .filter((f) => f.ext === 'json' && RECEIPT_NAME.test(f.base) && !NOT_RECEIPT.test(f.base) && f.kind !== 'fixture')
    .map((f) => ({ rel: f.rel, name: f.base.toLowerCase(), data: json(f.rel) }))
    .filter((r) => r.data !== null);
}

/** Receipts whose path (lowercased) matches `re`. */
export function receiptsFor(receipts: readonly Receipt[], re: RegExp): Receipt[] {
  return receipts.filter((r) => re.test(r.rel.toLowerCase()));
}

function bfs(v: unknown, visit: (key: string, value: unknown) => boolean): void {
  const queue: unknown[] = [v];
  for (let i = 0; i < queue.length && i < 5000; i += 1) {
    const cur = queue[i];
    if (Array.isArray(cur)) queue.push(...cur);
    else if (isRecord(cur)) {
      for (const [k, x] of Object.entries(cur)) {
        if (visit(k, x)) return;
        if (typeof x === 'object' && x !== null) queue.push(x);
      }
    }
  }
}

export function numAt(v: unknown, key: RegExp): number | null {
  let found: number | null = null;
  bfs(v, (k, x) => {
    if (key.test(k) && typeof x === 'number' && Number.isFinite(x)) found = x;
    return found !== null;
  });
  return found;
}

export function strAt(v: unknown, key: RegExp): string | null {
  let found: string | null = null;
  bfs(v, (k, x) => {
    if (key.test(k) && typeof x === 'string') found = x;
    return found !== null;
  });
  return found;
}

export function boolAt(v: unknown, key: RegExp): boolean | null {
  let found: boolean | null = null;
  bfs(v, (k, x) => {
    if (key.test(k) && typeof x === 'boolean') found = x;
    return found !== null;
  });
  return found;
}

/** Every string value anywhere in the receipt. */
export function stringsIn(v: unknown): string[] {
  const out: string[] = [];
  bfs(v, (_k, x) => {
    if (typeof x === 'string') out.push(x);
    else if (Array.isArray(x)) for (const s of x) if (typeof s === 'string') out.push(s);
    return false;
  });
  return out;
}

/** Fraction passed, read from passed/total, passed/failed, failed/total, an ok flag, or a status word. */
export function passRatio(v: unknown): number | null {
  const passed = numAt(v, /^(?:passed|pass|passes|green|ok_count|okCount|succeeded)$/i);
  const failed = numAt(v, /^(?:failed|fail|failures|red|errors)$/i);
  const total = numAt(v, /^(?:total|count|cases|steps|tests|checks)$/i);
  if (passed !== null && total !== null && total > 0) return Math.min(1, Math.max(0, passed / total));
  if (passed !== null && failed !== null && passed + failed > 0) return passed / (passed + failed);
  if (failed !== null && total !== null && total > 0) return Math.max(0, 1 - failed / total);
  const flag = boolAt(v, /^(?:ok|pass|passed|green|success)$/i);
  if (flag !== null) return flag ? 1 : 0;
  const word = strAt(v, /^(?:status|verdict|result|outcome)$/i);
  if (word !== null) return /^(?:pass|passed|green|ok|success|clean)$/i.test(word.trim()) ? 1 : 0;
  return null;
}

/** Epoch seconds of an ISO date string, or null. */
function epochOf(s: string): number | null {
  const m = ISO_DATE.exec(s);
  if (m === null) return null;
  const t = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4] ?? 0), Number(m[5] ?? 0), Number(m[6] ?? 0));
  return Number.isFinite(t) ? Math.floor(t / 1000) : null;
}

/** Latest date recorded anywhere in the receipt (epoch seconds), or null. */
export function latestDate(v: unknown): number | null {
  let best: number | null = null;
  for (const s of stringsIn(v)) {
    const t = epochOf(s);
    if (t !== null && (best === null || t > best)) best = t;
  }
  return best;
}

/** Committed Ed25519 trust anchors: a `siso.proof-signer/1` file (base64 SPKI DER public key). */
export const SIGNER_FILES: readonly string[] = ['receipt-signer.json', 'receipts/receipt-signer.json', 'packages/teeth/proof-signer.json'];
const SIGNER_SCHEMA = 'siso.proof-signer/1';
const SIG_FIELDS = new Set(['sig', 'ed25519']);

export interface ReceiptTrust { readonly verified: boolean; readonly why: string }
/** Reads a repo-relative file as text, or null when it is missing. */
export type ReadRel = (rel: string) => string | null;

const sha256Hex = (text: string): string => createHash('sha256').update(text).digest('hex');

function diskReader(root: string): ReadRel {
  return (rel) => {
    try { return readFileSync(join(root, rel), 'utf8'); } catch { return null; }
  };
}

/** The bytes a receipt signature covers: the receipt minus its signature fields, keys sorted at every depth. */
export function receiptPayload(data: Readonly<Record<string, unknown>>): string {
  return JSON.stringify(sortKeys(Object.fromEntries(Object.entries(data).filter(([k]) => !SIG_FIELDS.has(k)))));
}

/** SHA-256 over `<sha256(file)>  <path>` lines, sorted by path: what `inputsSha256` binds a receipt to. */
export function inputsDigest(inputs: readonly string[], read: ReadRel): string | null {
  const lines: string[] = [];
  for (const rel of inputs.toSorted()) {
    const text = read(rel);
    if (text === null) return null;
    lines.push(`${sha256Hex(text)}  ${rel}`);
  }
  return sha256Hex(`${lines.join('\n')}\n`);
}

/** JSON text as `unknown` (a guard narrows it next), or null when it is not JSON. */
function parseUnknownJson(text: string): unknown {
  try {
    const v: unknown = JSON.parse(text);
    return v;
  } catch (e: unknown) {
    if (e instanceof SyntaxError) return null;
    throw e;
  }
}

function signerKey(text: string | null): KeyObject | null {
  if (text === null) return null;
  const v = parseUnknownJson(text);
  if (!isRecord(v) || v['schema'] !== SIGNER_SCHEMA || v['alg'] !== 'ed25519' || typeof v['publicKey'] !== 'string') return null;
  try { return createPublicKey({ key: Buffer.from(v['publicKey'], 'base64'), format: 'der', type: 'spki' }); } catch { return null; }
}

const SAFE_REL = /^(?![/\\])(?!.*(?:^|[/\\])\.\.(?:[/\\]|$))[\w./@+-]+$/;

/**
 * A receipt earns credit only when a committed Ed25519 signer verifies its signature and its `inputs` still hash to its
 * `inputsSha256`. An unsigned, re-hashed or edited receipt is just a JSON file anyone can write: it proves nothing.
 */
export function verifyReceiptTrust(r: Receipt, root: string, read: ReadRel = diskReader(root)): ReceiptTrust {
  const d = r.data;
  if (!isRecord(d)) return { verified: false, why: 'not an object' };
  const sig = d['sig'] ?? d['ed25519'];
  if (typeof sig !== 'string' || !/^[A-Za-z0-9+/]{86}==$/.test(sig)) return { verified: false, why: 'unsigned' };
  const inputs = d['inputs'];
  const want = d['inputsSha256'];
  if (!Array.isArray(inputs) || inputs.length === 0 || !inputs.every((x): x is string => typeof x === 'string' && SAFE_REL.test(x))) {
    return { verified: false, why: 'no inputs bound' };
  }
  if (typeof want !== 'string' || !/^[0-9a-f]{64}$/.test(want)) return { verified: false, why: 'no inputsSha256' };
  const got = inputsDigest(inputs, read);
  if (got === null) return { verified: false, why: 'an input is missing' };
  if (got !== want) return { verified: false, why: 'stale: inputs changed since signing' };
  const payload = Buffer.from(receiptPayload(d));
  let lastError = '';
  for (const rel of SIGNER_FILES) {
    const key = signerKey(read(rel));
    if (key === null) continue;
    try {
      if (edVerify(null, payload, key, Buffer.from(sig, 'base64'))) return { verified: true, why: `signed by ${rel}` };
    } catch (e) {
      lastError = ` (${rel}: ${e instanceof Error ? e.message : String(e)})`;
    }
  }
  return { verified: false, why: `signature does not verify under any committed signer${lastError}` };
}
