// action-cache-fabric: one action cache over three tiers (ADR-012). A key names the work; a digest names the bytes.
//   L1  this slot's directory    temp file + rename, bytes re-hashed on every read, least recently used evicted at `maxBytes`
//   L2  shared by every slot     hardlinks in both directions (an atomic copy across devices); a published blob is never overwritten
//   L3  S3 or R2, optional       the blob, then an Ed25519-signed record naming its digest; read-only mode never writes to it
// Layout of a local tier: `cas/<aa>/<digest>` holds bytes, `ac/<aa>/<key>.json` maps an action to its digest.
// Files are published 0444 because L1 and L2 share inodes: an edit in one slot would otherwise change every slot.
// A read never trusts a tier. Bytes that do not hash to their digest are dropped and the next tier is asked, so the worst a
// broken cache can do is a miss. The remote tier may be down or lying: that too is a miss with a reason, never a throw.
import { randomUUID, type KeyObject } from 'node:crypto';
import { copyFileSync, linkSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isRecord, parseJson, sha256 } from '../contract/contract.api.ts';
import {
  canPublishProof, getArtifact, normalizeKey, putArtifact, putSignedProof, signSigV4, verifyProofEnvelope, type RemoteCacheConfig,
} from '../testloop/index.ts';

export const ACTION_CACHE_SCHEMA = 'siso.action-cache-fabric/1';
const HEX64 = /^[a-f0-9]{64}$/;
/** Marks a signed proof as naming an output digest, so a test verdict signed by the same key can never be read as one. */
const SALT_PREFIX = 'action-output:';
/** A blob without a record may be a writer caught between its two renames; it is only garbage once it is this old. */
const ORPHAN_GRACE_MS = 60_000;

export type Tier = 'l1' | 'l2' | 'l3';
export type FabricMode = 'read-write' | 'read-only';

export interface ActionSpec {
  /** What runs: a name, or an argv whose order matters. */
  readonly action: string | readonly string[];
  readonly toolDigest: string;
  /** Repo-relative path to the SHA-256 of that file's content. */
  readonly inputs: Readonly<Record<string, string>>;
  /** Names of the only environment variables the action may depend on. */
  readonly envAllowlist: readonly string[];
  readonly platform: string;
  readonly nodeVersion: string;
  /** Where the allowlisted names are looked up (default: this process's environment). */
  readonly env?: Readonly<Record<string, string | undefined>>;
}

/** The 64-hex SHA-256 naming one action. Input and env order do not matter; an unset variable differs from an empty one. */
export function computeActionKey(spec: ActionSpec): string {
  if (!HEX64.test(spec.toolDigest)) throw new Error('INVALID_TOOL_DIGEST');
  if (spec.action.length === 0 || spec.platform === '' || spec.nodeVersion === '') throw new Error('INVALID_ACTION');
  const env = spec.env ?? process.env;
  const inputs = Object.keys(spec.inputs).toSorted().map((path) => {
    const digest = spec.inputs[path] ?? '';
    if (path === '' || path.startsWith('/') || path.split('/').includes('..')) throw new Error(`INVALID_INPUT_PATH: ${path}`);
    if (!HEX64.test(digest)) throw new Error(`INVALID_INPUT_DIGEST: ${path}`);
    return [path, digest];
  });
  const vars = [...new Set(spec.envAllowlist)].toSorted().map((name) => [name, env[name] ?? null]);
  return sha256(JSON.stringify([ACTION_CACHE_SCHEMA, spec.action, spec.toolDigest, inputs, vars, spec.platform, spec.nodeVersion]));
}

/** `read-write` only where the repo's signed-proof policy lets this run publish; a pull request is always `read-only`. */
export const fabricModeFromEnv = (env: NodeJS.ProcessEnv = process.env): FabricMode => (canPublishProof(env).allowed ? 'read-write' : 'read-only');

const errCode = (e: unknown): string => (e instanceof Error && 'code' in e && typeof e.code === 'string' ? e.code : '');
const messageOf = (e: unknown): string => (e instanceof Error ? e.message : 'unknown error');
const shard = (dir: string, kind: 'ac' | 'cas', name: string): string => join(dir, kind, name.slice(0, 2));
const blobPath = (dir: string, digest: string): string => join(shard(dir, 'cas', digest), digest);
const recordPath = (dir: string, key: string): string => join(shard(dir, 'ac', key), `${key}.json`);
const tempIn = (dir: string): string => join(dir, `.tmp-${process.pid}-${randomUUID()}`);

/** Where a hardlink is impossible (another device, a full inode, a kernel or filesystem that refuses), a copy still works. */
const NO_LINK = new Set(['EXDEV', 'EPERM', 'EMLINK', 'ENOTSUP', 'EOPNOTSUPP']);
export type LinkFn = (existing: string, path: string) => void;

/** Give `dst` the content of `src` without ever replacing a `dst` that exists. */
export function publishImmutable(src: string, dst: string, link: LinkFn = linkSync): 'hardlink' | 'copy' | 'present' {
  try {
    link(src, dst);
    return 'hardlink';
  } catch (e) {
    if (errCode(e) === 'EEXIST') return 'present';
    if (!NO_LINK.has(errCode(e))) throw e;
  }
  // The copy is staged beside `dst`, so this second link is always on one device and stays atomic and exclusive.
  const temp = tempIn(join(dst, '..'));
  try {
    copyFileSync(src, temp);
    linkSync(temp, dst);
    return 'copy';
  } catch (e) {
    if (errCode(e) === 'EEXIST') return 'present';
    throw e;
  } finally {
    rmSync(temp, { force: true });
  }
}

interface ActionRecord { readonly digest: string; readonly size: number }

function parseRecord(text: string, key: string): ActionRecord | null {
  let raw: unknown;
  try { raw = parseJson(text); } catch { return null; }
  if (!isRecord(raw) || raw['schema'] !== ACTION_CACHE_SCHEMA || raw['key'] !== key) return null;
  const { digest, size } = raw;
  return typeof digest === 'string' && HEX64.test(digest) && typeof size === 'number' && Number.isSafeInteger(size) && size >= 0 ? { digest, size } : null;
}

const readOrNull = (path: string): Buffer | null => {
  try { return readFileSync(path); } catch (e) { if (errCode(e) === 'ENOENT') return null; throw e; }
};

function writeWhole(path: string, data: string | Buffer): void {
  const temp = tempIn(join(path, '..'));
  try {
    writeFileSync(temp, data, { flag: 'wx', mode: 0o444 });
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
}

/** One local tier. `replace` is L1's rule (the latest result wins); without it the first record published stays. */
class LocalTier {
  readonly dir: string;
  readonly #replace: boolean;
  readonly #link: LinkFn;
  constructor(dir: string, replace: boolean, link: LinkFn) {
    this.dir = dir;
    this.#replace = replace;
    this.#link = link;
  }

  lookup(key: string): ActionRecord | null {
    const text = readOrNull(recordPath(this.dir, key));
    return text ? parseRecord(text.toString('utf8'), key) : null;
  }

  /** The verified bytes, or why there are none. Corrupt bytes are removed here, so the next writer can heal the entry. */
  read(key: string): { readonly record: ActionRecord; readonly bytes: Buffer } | { readonly miss: string } {
    const record = this.lookup(key);
    if (!record) {
      rmSync(recordPath(this.dir, key), { force: true });
      return { miss: 'miss' };
    }
    const bytes = readOrNull(blobPath(this.dir, record.digest));
    if (bytes && sha256(bytes) === record.digest) return { record, bytes };
    this.drop(key, record.digest);
    return { miss: bytes ? 'corrupt' : 'blob-missing' };
  }

  drop(key: string, digest: string): void {
    rmSync(recordPath(this.dir, key), { force: true });
    rmSync(blobPath(this.dir, digest), { force: true });
  }

  /** Store by link from `source` when there is one, else by writing the bytes. The record goes last: it is the commit. */
  store(key: string, digest: string, bytes: Buffer, source: string | null): 'written' | 'present' | 'conflict' {
    mkdirSync(shard(this.dir, 'cas', digest), { recursive: true });
    mkdirSync(shard(this.dir, 'ac', key), { recursive: true });
    const blob = blobPath(this.dir, digest);
    const existing = readOrNull(blob);
    if (!existing || sha256(existing) !== digest) {
      if (existing) rmSync(blob, { force: true });
      if (source === null) writeWhole(blob, bytes);
      else publishImmutable(source, blob, this.#link);
    }
    const record = `${JSON.stringify({ schema: ACTION_CACHE_SCHEMA, key, digest, size: bytes.length })}\n`;
    const path = recordPath(this.dir, key);
    if (this.#replace) {
      const same = this.lookup(key)?.digest === digest;
      if (!same) writeWhole(path, record);
      return same && existing ? 'present' : 'written';
    }
    const temp = tempIn(join(path, '..'));
    try {
      writeFileSync(temp, record, { flag: 'wx', mode: 0o444 });
      linkSync(temp, path);
      return 'written';
    } catch (e) {
      if (errCode(e) !== 'EEXIST') throw e;
      return this.lookup(key)?.digest === digest ? 'present' : 'conflict';
    } finally {
      rmSync(temp, { force: true });
    }
  }
}

const filesOf = (dir: string, kind: 'ac' | 'cas'): string[] => {
  const root = join(dir, kind);
  try {
    return readdirSync(root).flatMap((sub) => readdirSync(join(root, sub)).map((name) => join(root, sub, name)));
  } catch (e) { if (errCode(e) === 'ENOENT') return []; throw e; }
};

export interface EvictReport { readonly bytes: number; readonly evictedKeys: readonly string[]; readonly reclaimedBytes: number }

/** Drop the least recently used records of a slot-local tier until its blobs fit `maxBytes`. A shared blob counts once. */
export function evictLru(dir: string, maxBytes: number, nowMs: number, keep?: string): EvictReport {
  const blobs = new Map<string, { readonly path: string; readonly size: number; refs: number }>();
  for (const path of filesOf(dir, 'cas')) {
    const st = statSync(path, { throwIfNoEntry: false });
    if (st) blobs.set(path.slice(path.lastIndexOf('/') + 1), { path, size: st.size, refs: 0 });
  }
  const records: { readonly key: string; readonly digest: string; readonly path: string; readonly usedMs: number }[] = [];
  for (const path of filesOf(dir, 'ac')) {
    const key = path.slice(path.lastIndexOf('/') + 1, -'.json'.length);
    const st = statSync(path, { throwIfNoEntry: false }), text = st && HEX64.test(key) ? readOrNull(path) : null;
    const record = text ? parseRecord(text.toString('utf8'), key) : null;
    if (!st || !record) continue;
    records.push({ key, digest: record.digest, path, usedMs: st.mtimeMs });
    const blob = blobs.get(record.digest);
    if (blob) blob.refs += 1;
  }
  let bytes = [...blobs.values()].reduce((n, b) => n + b.size, 0);
  const before = bytes, evictedKeys: string[] = [];
  for (const blob of blobs.values()) {
    const st = blob.refs === 0 ? statSync(blob.path, { throwIfNoEntry: false }) : undefined;
    if (!st || nowMs - st.mtimeMs < ORPHAN_GRACE_MS) continue;
    rmSync(blob.path, { force: true });
    bytes -= blob.size;
  }
  for (const r of records.toSorted((a, b) => a.usedMs - b.usedMs || (a.key < b.key ? -1 : 1))) {
    if (bytes <= maxBytes) break;
    if (r.key === keep) continue;
    rmSync(r.path, { force: true });
    evictedKeys.push(r.key);
    const blob = blobs.get(r.digest);
    if (!blob) continue;
    blob.refs -= 1;
    if (blob.refs > 0) continue;
    rmSync(blob.path, { force: true });
    bytes -= blob.size;
  }
  return { bytes, evictedKeys, reclaimedBytes: before - bytes };
}

/** What the fabric needs from a remote tier. `load` must return only bytes whose digest a trusted key vouched for. */
export interface RemoteTier {
  load(key: string): Promise<{ readonly bytes: Buffer } | { readonly miss: string }>;
  store(key: string, bytes: Buffer): Promise<{ readonly ok: boolean; readonly reason?: string }>;
}

export interface SignedRemoteOptions {
  readonly config: RemoteCacheConfig;
  readonly publicKey: KeyObject;
  readonly kid: string;
  /** Without it the tier can only read. */
  readonly signer?: { readonly privateKey: KeyObject; readonly trunkSha: string; readonly runId: string };
}

/** L3 over `packages/testloop/remote-cache.ts`: the digest comes from a signed proof, so whoever controls the bucket cannot choose it. */
export function signedRemoteTier(o: SignedRemoteOptions): RemoteTier {
  return {
    async load(key) {
      const { url, method, headers } = signSigV4(o.config, 'GET', normalizeKey(`proofs/${key}`, o.config.prefix), Buffer.alloc(0), new Date());
      const res = await fetch(url, { method, headers, redirect: 'manual', signal: AbortSignal.timeout(o.config.timeoutMs ?? 15_000) });
      if (res.status !== 200) return { miss: res.status === 404 ? 'miss' : `http-${res.status}` };
      const proof = verifyProofEnvelope(Buffer.from(await res.arrayBuffer()), key, o.publicKey, o.kid);
      if (!proof.ok) return { miss: `proof:${proof.reason}` };
      const digest = proof.envelope.salt.startsWith(SALT_PREFIX) ? proof.envelope.salt.slice(SALT_PREFIX.length) : '';
      if (!HEX64.test(digest)) return { miss: 'proof:not-an-output' };
      const got = await getArtifact(o.config, `actions/${key}`, digest);
      return got.hit && got.bytes ? { bytes: got.bytes } : { miss: got.reason ?? 'miss' };
    },
    async store(key, bytes) {
      if (!o.signer) return { ok: false, reason: 'no-signing-key' };
      const { privateKey, trunkSha, runId } = o.signer;
      const blob = await putArtifact(o.config, `actions/${key}`, bytes);
      if (!blob.ok) return { ok: false, reason: `http-${blob.status}` };
      const proof = await putSignedProof(o.config, { key, salt: `${SALT_PREFIX}${blob.sha256}`, verdict: 'pass', trunkSha, runId, kid: o.kid }, privateKey);
      return proof.ok ? { ok: true } : { ok: false, reason: `http-${proof.status}` };
    },
  };
}

export interface FabricOptions {
  readonly l1: { readonly dir: string; readonly maxBytes: number };
  readonly l2?: { readonly dir: string };
  readonly l3?: RemoteTier;
  /** `read-only` (a pull request) fills its own L1 and publishes nothing another run could read, so
   *  its L1 must not be handed to a trunk run afterwards. Default: `fabricModeFromEnv()`. */
  readonly mode?: FabricMode;
  readonly now?: () => number;
  readonly link?: LinkFn;
}
export interface TierMiss { readonly tier: Tier; readonly reason: string }
export type FabricHit = { readonly hit: true; readonly tier: Tier; readonly digest: string; readonly bytes: Buffer; readonly misses: readonly TierMiss[] };
export type FabricLookup = FabricHit | { readonly hit: false; readonly misses: readonly TierMiss[] };
export interface FabricWrite {
  readonly digest: string;
  readonly l1: 'written' | 'present' | 'conflict' | 'too-large';
  /** `conflict`: another slot already published different bytes for this key, so the action is not deterministic. */
  readonly l2: 'written' | 'present' | 'conflict' | 'off' | 'read-only';
  readonly l3: 'written' | 'off' | 'read-only' | `failed:${string}`;
}
export interface ActionCacheFabric {
  readonly schema: typeof ACTION_CACHE_SCHEMA;
  readonly mode: FabricMode;
  get(key: string): Promise<FabricLookup>;
  put(key: string, bytes: Buffer): Promise<FabricWrite>;
}

export function createActionCacheFabric(o: FabricOptions): ActionCacheFabric {
  const { maxBytes } = o.l1;
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) throw new Error('INVALID_MAX_BYTES');
  if (o.l2 && o.l2.dir === o.l1.dir) throw new Error('TIERS_MUST_DIFFER');
  const mode = o.mode ?? fabricModeFromEnv(), now = o.now ?? Date.now, link = o.link ?? linkSync;
  const l1 = new LocalTier(o.l1.dir, true, link), l2 = o.l2 ? new LocalTier(o.l2.dir, false, link) : null, l3 = o.l3 ?? null;
  const checkKey = (key: string): void => { if (!HEX64.test(key)) throw new Error('INVALID_ACTION_KEY'); };
  const touch = (key: string): void => {
    const at = now() / 1000;
    try { utimesSync(recordPath(l1.dir, key), at, at); } catch (e) { if (errCode(e) !== 'ENOENT') throw e; }
  };
  // The running total is only an estimate: a scan happens when it says the budget is spent, and corrects it.
  let used = evictLru(l1.dir, maxBytes, now()).bytes;
  const fillL1 = (key: string, digest: string, bytes: Buffer, source: string | null): FabricWrite['l1'] => {
    if (bytes.length > maxBytes) return 'too-large';
    const outcome = l1.store(key, digest, bytes, source);
    touch(key);
    if (outcome === 'written') used += bytes.length;
    if (used > maxBytes) used = evictLru(l1.dir, maxBytes, now(), key).bytes;
    return outcome;
  };
  const publishL2 = (key: string, digest: string, bytes: Buffer): 'written' | 'present' | 'conflict' | 'off' | 'read-only' => {
    if (!l2) return 'off';
    if (mode === 'read-only') return 'read-only';
    return l2.store(key, digest, bytes, l1.lookup(key)?.digest === digest ? blobPath(l1.dir, digest) : null);
  };
  const publishL3 = async (key: string, bytes: Buffer): Promise<FabricWrite['l3']> => {
    if (!l3) return 'off';
    if (mode === 'read-only') return 'read-only';
    try {
      const sent = await l3.store(key, bytes);
      return sent.ok ? 'written' : `failed:${sent.reason ?? 'unknown'}`;
    } catch (e) { return `failed:${messageOf(e)}`; }
  };

  return {
    schema: ACTION_CACHE_SCHEMA,
    mode,
    async get(key) {
      checkKey(key);
      const misses: TierMiss[] = [];
      const near = l1.read(key);
      if ('bytes' in near) {
        touch(key);
        return { hit: true, tier: 'l1', digest: near.record.digest, bytes: near.bytes, misses };
      }
      misses.push({ tier: 'l1', reason: near.miss });
      if (l2) {
        const shared = l2.read(key);
        if ('bytes' in shared) {
          fillL1(key, shared.record.digest, shared.bytes, blobPath(l2.dir, shared.record.digest));
          return { hit: true, tier: 'l2', digest: shared.record.digest, bytes: shared.bytes, misses };
        }
        misses.push({ tier: 'l2', reason: shared.miss });
      }
      if (l3) {
        const far = await l3.load(key).catch((e: unknown) => ({ miss: `error:${messageOf(e)}` }));
        if ('bytes' in far) {
          const digest = sha256(far.bytes);
          fillL1(key, digest, far.bytes, null);
          publishL2(key, digest, far.bytes);
          return { hit: true, tier: 'l3', digest, bytes: far.bytes, misses };
        }
        misses.push({ tier: 'l3', reason: far.miss });
      }
      return { hit: false, misses };
    },
    async put(key, bytes) {
      checkKey(key);
      const digest = sha256(bytes);
      const near = fillL1(key, digest, bytes, null);
      const shared = publishL2(key, digest, bytes);
      return { digest, l1: near, l2: shared, l3: await publishL3(key, bytes) };
    },
  };
}
