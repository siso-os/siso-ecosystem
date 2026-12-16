// Stores transport bytes only. A store hit is never sufficient evidence of a green.
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { signManifest, verifyManifest } from './manifest.ts';
import { canPublishProof, readCiSigningKey, signProofEnvelope, verifyProofEnvelope, type CiSigner } from './proof-envelope.ts';
import { pool } from './plan.ts';
import { readRemoteCacheEnv, request, type RemoteCacheConfig } from './remote-cache.ts';

export interface ProofStore {
  get(key: string, timeoutMs?: number): Promise<Buffer | null>;
  put(key: string, data: Buffer): Promise<boolean>;
  getManifest?(id: string, timeoutMs?: number): Promise<Buffer | null>;
  putManifest?(id: string, data: Buffer): Promise<boolean>;
}

const PROOF = 4096, MANIFEST = 4 * 1024 * 1024;
const valid = (id: string): boolean => /^[\w-]{1,128}$/.test(id);

function checkedPath(dir: string, name: string, write: boolean): string {
  if (!valid(name)) throw new Error('invalid proof name');
  if (write) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = lstatSync(dir);
  if (!st.isDirectory() || (st.mode & 0o022) !== 0) throw new Error('unsafe proof directory');
  return join(realpathSync(dir), name);
}

function readLocal(dir: string, name: string, limit: number): Buffer | null {
  try {
    const path = checkedPath(dir, name, false);
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const st = fstatSync(fd);
      if (!st.isFile() || st.size > limit || dirname(realpathSync(path)) !== realpathSync(dir)) return null;
      const data = Buffer.alloc(st.size + 1);
      let n = 0;
      while (n < data.length) {
        const count = readSync(fd, data, n, data.length - n, null);
        if (!count) break;
        n += count;
      }
      return n === st.size ? data.subarray(0, n) : null;
    } finally { closeSync(fd); }
  } catch { return null; }
}

function writeLocal(dir: string, name: string, data: Buffer, limit: number): boolean {
  if (data.length > limit) return false;
  try {
    const path = checkedPath(dir, name, true), temp = `${path}.${randomUUID()}`;
    try {
      writeFileSync(temp, data, { flag: 'wx', mode: 0o600 });
      renameSync(temp, path);
      return true;
    } finally { rmSync(temp, { force: true }); }
  } catch { return false; }
}

export function localProofStore(dir: string): ProofStore {
  return {
    get: async (key) => key.startsWith('manifest-') ? null : readLocal(dir, key, PROOF),
    put: async (key, data) => !key.startsWith('manifest-') && writeLocal(dir, key, data, PROOF),
    getManifest: async (id) => readLocal(dir, `manifest-${id}`, MANIFEST),
    putManifest: async (id, data) => writeLocal(dir, `manifest-${id}`, data, MANIFEST),
  };
}

export function r2ProofStore(cfg: RemoteCacheConfig): ProofStore {
  const get = async (path: string, limit: number, timeoutMs = cfg.timeoutMs ?? 5000): Promise<Buffer | null> => {
    const response = await request({ ...cfg, timeoutMs }, path, new Date());
    if (response.status !== 200 || !response.body) return null;
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > limit) return null;
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  };
  const put = async (path: string, data: Buffer): Promise<boolean> => (await request(cfg, path, new Date(), data)).ok;
  return {
    get: (key, ms) => get(`proofs/${key}`, PROOF, ms),
    put: (key, data) => put(`proofs/${key}`, data),
    getManifest: (id, ms) => get(`manifests/${id}`, MANIFEST, ms),
    putManifest: (id, data) => put(`manifests/${id}`, data),
  };
}

export function readProofStore(env: NodeJS.ProcessEnv = process.env): ProofStore | null {
  const dir = env['SISO_CI_TRUNK_CAS_DIR'], cfg = readRemoteCacheEnv(env);
  return dir ? localProofStore(dir) : cfg ? r2ProofStore(cfg) : null;
}

export interface Green { readonly actionId: string; readonly key: string; readonly salt: string; readonly ms: number }

export async function proofReader(store: ProofStore, signer: CiSigner, id?: string, batch?: Buffer | null) {
  const end = performance.now() + 5000;
  let raw = batch ?? null;
  try { if (batch === undefined && id && store.getManifest) raw = await store.getManifest(id, 5000); }
  catch { return async () => false; }
  const lookup = raw && id ? verifyManifest(raw, id, signer) : null;
  return async (actionId: string, key: string): Promise<boolean> => {
    if (raw) return lookup?.(actionId, key) ?? false;
    const ms = Math.ceil(end - performance.now());
    if (ms <= 0) return false;
    try {
      const proof = await store.get(key, ms);
      return proof !== null && verifyProofEnvelope(proof, key, signer.publicKey, signer.kid).ok;
    } catch { return false; }
  };
}

export async function publishGreens(store: ProofStore, greens: readonly Green[], id?: string, env = process.env): Promise<boolean> {
  if (!greens.length || !canPublishProof(env).allowed) return false;
  const key = readCiSigningKey(env), kid = env['SISO_CI_SIGNER_KID'] ?? 'ci-1';
  if (!key) return false;
  if (id && store.putManifest) {
    const actions = Object.fromEntries(greens.map((g) => [g.actionId, { inputHash: g.key, result: 'pass' as const, ms: g.ms }]));
    return store.putManifest(id, signManifest(id, kid, actions, key));
  }
  const trunkSha = env['GITHUB_SHA'] ?? 'local', runId = env['GITHUB_RUN_ID'] ?? 'local';
  const results = await pool(greens, 16, async (g) => {
    const proof = signProofEnvelope({ key: g.key, salt: g.salt, verdict: 'pass', kid, runId, trunkSha }, key);
    return store.put(g.key, Buffer.from(JSON.stringify(proof)));
  });
  return results.every(Boolean);
}
