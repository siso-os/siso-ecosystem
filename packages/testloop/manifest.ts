// Verify the whole action table once. Expose only a lookup over the verified snapshot.
import { sign, verify, type KeyObject } from 'node:crypto';
import { isoDay, isRecord, parseJson } from '../contract/contract.api.ts';
import type { CiSigner } from './proof-envelope.ts';
import { sha256 } from './state.ts';

export const CI_MANIFEST_SCHEMA = 'siso.ci-manifest/1';
export interface ProofAction { readonly inputHash: string; readonly result: 'pass' | 'fail'; readonly ms: number }
export type ProofActions = Readonly<Record<string, ProofAction>>;
export type ManifestLookup = (actionId: string, inputHash: string) => boolean;

export function signManifest(id: string, kid: string, actions: ProofActions, key: KeyObject): Buffer {
  if (key.asymmetricKeyType !== 'ed25519') throw new TypeError('expected Ed25519 signer');
  const payload = { schema: CI_MANIFEST_SCHEMA, id, kid, actions };
  const sig = sign(null, Buffer.from(JSON.stringify(payload)), key).toString('base64');
  return Buffer.from(JSON.stringify({ ...payload, sig }));
}

export function verifyManifest(raw: Buffer, expectedId: string, signer: CiSigner): ManifestLookup | null {
  try {
    const parsed = parseJson(raw.toString('utf8'));
    if (!isRecord(parsed) || signer.publicKey.asymmetricKeyType !== 'ed25519') return null;
    const { sig, ...payload } = parsed;
    const { schema, id, kid, actions } = payload;
    if (schema !== CI_MANIFEST_SCHEMA || id !== expectedId || kid !== signer.kid || !isRecord(actions)) return null;
    if (typeof sig !== 'string' || !/^[A-Za-z0-9+/]{86}==$/.test(sig)) return null;
    if (!verify(null, Buffer.from(JSON.stringify(payload)), signer.publicKey, Buffer.from(sig, 'base64'))) return null;
    const greens = new Map<string, string>();
    for (const [name, action] of Object.entries(actions)) {
      if (!isRecord(action)) return null;
      const { inputHash, result, ms } = action;
      if (typeof inputHash !== 'string' || !/^[a-f0-9]{64}$/.test(inputHash) || !name) return null;
      if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0 || (result !== 'pass' && result !== 'fail')) return null;
      if (result === 'pass') greens.set(name, inputHash);
    }
    return (name, hash) => greens.has(name) && greens.get(name) === hash;
  } catch { return null; }
}

export const CI_MANIFEST_V2_SCHEMA = 'siso.ci-manifest/2';
const DAY = 86_400_000;
const HEX = /^[0-9a-f]{64}$/;

export interface InputSpec {
  readonly kind: 'O' | 'D' | 'S' | 'X' | 'E';
  readonly pathOrKey: string;
  readonly digest: string;
}
export interface ManifestContext {
  readonly id: string;
  readonly trunkSha: string;
  readonly todayUtc: string;
  readonly platform: { os: string; arch: string; libc: string; caseSensitiveFs: boolean };
  readonly nodeVersion: string;
  readonly bedrockRef: string;
  readonly policyHash: string;
  readonly serviceDigest?: string;
}
export interface TracedAction {
  readonly inputs: readonly InputSpec[];
  readonly result: 'pass' | 'fail';
  readonly ms: number;
}
export interface ManifestV2 extends ManifestContext {
  readonly schema: typeof CI_MANIFEST_V2_SCHEMA;
  readonly kid: string;
  readonly issuedAt: number;
  readonly expiresAt: number;
  readonly inputs: readonly InputSpec[];
  readonly actions: Readonly<Record<string, ProofAction & { readonly inputIds: readonly number[]; readonly serviceDigest?: string }>>;
}
export interface ManifestPlan { readonly hits: string[]; readonly misses: string[] }

// UTF-16 property order at every level, including action names that look like integer indices.
function canonical(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (!isRecord(value)) return JSON.stringify(value);
  return '{' + Object.keys(value).toSorted().map(k => JSON.stringify(k) + ':' + canonical(value[k])).join(',') + '}';
}

const inputKey = (i: InputSpec) => i.kind + ':' + i.pathOrKey;
const actionHash = (ids: readonly number[], inputs: readonly InputSpec[]) => sha256(JSON.stringify(ids.map(id => {
  const i = inputs[id];
  if (!i) throw new RangeError('invalid manifest input id');
  return [i.kind, i.pathOrKey, i.digest];
})));

export function mintManifestV2(ctx: ManifestContext, kid: string, rows: Readonly<Record<string, TracedAction>>, issuedAt: number): ManifestV2 {
  const inputs: InputSpec[] = [], index = new Map<string, number>();
  const actions = Object.fromEntries(Object.entries(rows).map(([name, row]) => {
    const ids = new Set<number>();
    for (const input of row.inputs) {
      const k = inputKey(input), id = index.get(k) ?? inputs.length;
      if (id === inputs.length) { index.set(k, id); inputs.push(input); }
      else if (inputs[id]?.digest !== input.digest) throw new Error('input changed during trunk run');
      ids.add(id);
    }
    const inputIds = [...ids].toSorted((a, b) => a - b);
    const service = ctx.serviceDigest ? { serviceDigest: ctx.serviceDigest } : {};
    return [name, { inputIds, inputHash: actionHash(inputIds, inputs), result: row.result, ms: row.ms, ...service }];
  }));
  return { ...ctx, schema: CI_MANIFEST_V2_SCHEMA, kid, issuedAt, expiresAt: issuedAt + DAY, inputs, actions };
}

export function signManifestV2(payload: ManifestV2, key: KeyObject): Buffer {
  if (key.asymmetricKeyType !== 'ed25519') throw new TypeError('expected Ed25519 signer');
  const body = canonical(payload);
  const sig = sign(null, Buffer.from(body), key).toString('base64');
  return Buffer.from(body.slice(0, -1) + ',"sig":"' + sig + '"}');
}

function validContext(value: unknown, ctx: ManifestContext, now: number): value is ManifestV2 {
  if (!isRecord(value)) return false;
  const { schema, id, trunkSha, todayUtc, issuedAt, expiresAt, nodeVersion, bedrockRef, policyHash, platform, serviceDigest } = value;
  if (typeof issuedAt !== 'number' || typeof expiresAt !== 'number') return false;
  if (!Array.isArray(value['inputs']) || !isRecord(value['actions'])) return false;
  const m = { schema, id, trunkSha, todayUtc, issuedAt, expiresAt, nodeVersion, bedrockRef, policyHash, platform, serviceDigest };
  return m.schema === CI_MANIFEST_V2_SCHEMA && Boolean(m.id) && m.id === ctx.id && m.trunkSha === ctx.trunkSha
    && /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(m.trunkSha) && m.todayUtc === ctx.todayUtc && isoDay(m.todayUtc) !== null
    && Number.isSafeInteger(now) && Number.isSafeInteger(m.issuedAt) && Number.isSafeInteger(m.expiresAt)
    && m.issuedAt <= now && now <= m.expiresAt && m.expiresAt - m.issuedAt <= DAY
    && m.nodeVersion === ctx.nodeVersion && m.bedrockRef === ctx.bedrockRef && Boolean(m.bedrockRef)
    && m.policyHash === ctx.policyHash && HEX.test(m.policyHash) && canonical(m.platform) === canonical(ctx.platform)
    && m.serviceDigest === ctx.serviceDigest && (m.serviceDigest === undefined || (typeof serviceDigest === 'string' && HEX.test(serviceDigest)));
}

/** Pin the envelope before consulting even one input path. A malformed table invalidates every action. */
export function verifyManifestV2(raw: Buffer, signer: CiSigner, ctx: ManifestContext, now: number,
  digest: (input: InputSpec) => string): ManifestPlan | null {
  try {
    const parsed = parseJson(raw.toString('utf8'));
    if (!isRecord(parsed) || signer.publicKey.asymmetricKeyType !== 'ed25519') return null;
    const { sig, ...payload } = parsed;
    if (typeof sig !== 'string' || !/^[A-Za-z0-9+/]{86}==$/.test(sig) || payload['kid'] !== signer.kid) return null;
    const bytes = Buffer.from(sig, 'base64');
    const body = canonical(payload);
    if (bytes.toString('base64') !== sig || !verify(null, Buffer.from(body), signer.publicKey, bytes)) return null;
    if (!raw.equals(Buffer.from(body.slice(0, -1) + ',"sig":"' + sig + '"}'))) return null;
    if (!validContext(payload, ctx, now)) return null;
    const m = payload;
    const seen = new Set<string>(), changed = new Set<number>();
    for (const [id, input] of m.inputs.entries()) {
      const { kind, pathOrKey: p, digest: hash } = input;
      if (!['O', 'D', 'S', 'X', 'E'].includes(kind) || typeof p !== 'string' || !p || p.includes('\0')) return null;
      if (kind !== 'E' && (p.startsWith('/') || p.includes('\\') || p.split('/').includes('..'))) return null;
      if (seen.has(inputKey(input)) || (hash !== 'missing' && !HEX.test(hash))) return null;
      seen.add(inputKey(input));
      if (digest(input) !== hash) changed.add(id);
    }
    const plan: ManifestPlan = { hits: [], misses: [] };
    for (const [name, a] of Object.entries(m.actions)) {
      if (!name || !Number.isFinite(a.ms) || a.ms < 0 || (a.result !== 'pass' && a.result !== 'fail')) return null;
      const ids = a.inputIds;
      if (!Array.isArray(ids) || !ids.length || ids.some((id, n) => !Number.isSafeInteger(id) || id <= (ids[n - 1] ?? -1))) return null;
      if (a.serviceDigest !== m.serviceDigest || actionHash(ids, m.inputs) !== a.inputHash) return null;
      const hit = a.result === 'pass' && !ids.some(id => changed.has(id));
      (hit ? plan.hits : plan.misses).push(name);
    }
    return plan;
  } catch { return null; }
}
