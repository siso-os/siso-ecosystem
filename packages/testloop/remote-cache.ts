// S3-compatible, content-addressed artifacts. The reader supplies the expected digest independently.
import { spawn } from 'node:child_process';
import { createHmac, type KeyObject } from 'node:crypto';
import { pool } from './plan.ts';
import { canPublishProof, readCiSigningKey, signProofEnvelope, verifyProofEnvelope, type CiProofPayload } from './proof-envelope.ts';
import { sha256 } from './state.ts';

export interface RemoteCacheConfig {
  readonly endpoint: string; readonly bucket: string; readonly region?: string; readonly prefix?: string;
  readonly accessKeyId: string; readonly secretAccessKey: string; readonly timeoutMs?: number;
}
export interface SignedRequest {
  readonly url: string; readonly method: 'GET' | 'PUT' | 'HEAD'; readonly headers: Readonly<Record<string, string>>;
}
const hmac = (key: Buffer | string, msg: string): Buffer => createHmac('sha256', key).update(msg).digest();

export function normalizeKey(key: string, prefix = 'bedrock-cache'): string {
  const clean = key.replace(/^\/+/, '');
  if (clean === '' || clean.includes('..') || !/^[a-zA-Z0-9._/-]+$/.test(clean)) throw new Error('INVALID_CACHE_KEY');
  return prefix ? `${prefix.replace(/\/+$/, '')}/${clean}` : clean;
}

export function signSigV4(cfg: RemoteCacheConfig, method: SignedRequest['method'], objectKey: string, payload: Buffer, now: Date): SignedRequest {
  const base = new URL(cfg.endpoint), host = base.host;
  const uri = `/${cfg.bucket}/${objectKey}`.replace(/\/{2,}/g, '/');
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, ''), payloadHash = sha256(payload);
  const canonicalHeaders = `host:${host}\nx-amz-content-sha256:${payloadHash}\nx-amz-date:${amzDate}\n`;
  const signedHeaders = 'host;x-amz-content-sha256;x-amz-date';
  const canonicalRequest = [method, uri, '', canonicalHeaders, signedHeaders, payloadHash].join('\n');
  const parts = [amzDate.slice(0, 8), cfg.region ?? 'auto', 's3', 'aws4_request'], scope = parts.join('/');
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256(canonicalRequest)].join('\n');
  const signingKey = parts.reduce<Buffer>((k, part) => hmac(k, part), Buffer.from(`AWS4${cfg.secretAccessKey}`));
  const signature = hmac(signingKey, stringToSign).toString('hex');
  const authorization = `AWS4-HMAC-SHA256 Credential=${cfg.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
  return { url: `${base.origin}${uri}`, method, headers: { host, 'x-amz-date': amzDate, 'x-amz-content-sha256': payloadHash, authorization } };
}

export function readRemoteCacheEnv(env: Readonly<Record<string, string | undefined>> = process.env): RemoteCacheConfig | null {
  const { SISO_R2_ENDPOINT: endpoint, SISO_R2_BUCKET: bucket, SISO_R2_ACCESS_KEY_ID: accessKeyId, SISO_R2_SECRET_ACCESS_KEY: secretAccessKey,
    SISO_R2_REGION: region = 'auto', SISO_R2_PREFIX: prefix } = env;
  if (!endpoint || !bucket || !accessKeyId || !secretAccessKey) return null;
  return { endpoint, bucket, accessKeyId, secretAccessKey, region, ...(prefix !== undefined ? { prefix } : {}) };
}

export function request(cfg: RemoteCacheConfig, path: string, now: Date, content?: Buffer): Promise<Response> {
  const { url, method, headers } = signSigV4(cfg, content ? 'PUT' : 'GET', normalizeKey(path, cfg.prefix), content ?? Buffer.alloc(0), now);
  return fetch(url, { method, redirect: 'manual', signal: AbortSignal.timeout(cfg.timeoutMs ?? 15_000),
    ...content ? { headers: { ...headers, 'content-type': 'application/octet-stream' }, body: new Uint8Array(content) } : { headers } });
}

export async function putArtifact(cfg: RemoteCacheConfig, key: string, content: Buffer, now = new Date()):
Promise<{ readonly ok: boolean; readonly sha256: string; readonly status: number }> {
  const digest = sha256(content);
  const res = await request(cfg, `${key}/${digest}`, now, content);
  return { ok: res.ok, sha256: digest, status: res.status };
}

export async function getArtifact(cfg: RemoteCacheConfig, key: string, expectedSha256: string, now = new Date()):
Promise<{ readonly hit: boolean; readonly bytes?: Buffer; readonly reason?: string }> {
  if (!/^[a-f0-9]{64}$/.test(expectedSha256)) throw new Error('INVALID_SHA256');
  const res = await request(cfg, `${key}/${expectedSha256}`, now);
  if (res.status === 404) return { hit: false, reason: 'miss' };
  if (res.status !== 200) return { hit: false, reason: `http-${res.status}` };
  const bytes = Buffer.from(await res.arrayBuffer());
  const actual = sha256(bytes);
  if (actual !== expectedSha256) {
    return { hit: false, reason: `sha-mismatch:expected=${expectedSha256.slice(0, 12)},got=${actual.slice(0, 12)}` };
  }
  return { hit: true, bytes };
}

export async function putSignedProof(cfg: RemoteCacheConfig, input: Omit<CiProofPayload, 'schema'>, privateKey: KeyObject, now = new Date()):
Promise<{ readonly ok: boolean; readonly status: number }> {
  const body = Buffer.from(`${JSON.stringify(signProofEnvelope(input, privateKey))}\n`);
  const res = await request(cfg, `proofs/${input.key}`, now, body);
  return { ok: res.ok, status: res.status };
}

export async function getSignedProof(cfg: RemoteCacheConfig, expectedKey: string, publicKey: KeyObject, expectedKid?: string, now = new Date()):
Promise<{ readonly hit: boolean; readonly reason?: string }> {
  const res = await request(cfg, `proofs/${expectedKey}`, now);
  if (res.status === 404) return { hit: false, reason: 'miss' };
  if (res.status !== 200) return { hit: false, reason: `http-${res.status}` };
  const verified = verifyProofEnvelope(Buffer.from(await res.arrayBuffer()), expectedKey, publicKey, expectedKid);
  return verified.ok ? { hit: true } : { hit: false, reason: verified.reason };
}

// One unreferenced batch per suite. Trunk-only signed publishing: PR jobs never publish (F05).
export function publish(entries: readonly { readonly key: string; readonly salt: string }[], env: NodeJS.ProcessEnv = process.env): void {
  if (!entries.length || !canPublishProof(env).allowed) return;
  const unavailable = (): void => { process.stderr.write('siso-test: remote cache publisher unavailable\n'); };
  try {
    const args = entries.map((e) => `${e.key}:${e.salt}`);
    spawn(process.execPath, [import.meta.filename, ...args], { detached: true, stdio: 'ignore', env }).on('error', unavailable).unref();
  } catch { unavailable(); }
}
if (import.meta.main) {
  const cfg = readRemoteCacheEnv();
  const gate = canPublishProof(process.env);
  if (cfg && gate.allowed) {
    const key = readCiSigningKey(process.env);
    if (key) {
      const kid = process.env['SISO_CI_SIGNER_KID'] ?? 'ci-1';
      const trunkSha = process.env['GITHUB_SHA'] ?? 'local';
      const runId = process.env['GITHUB_RUN_ID'] ?? 'local';
      const items = process.argv.slice(2).map((arg) => arg.split(':')).filter(([k, s]) => k && /^[a-f0-9]{64}$/.test(k) && s !== undefined);
      const results = await pool(items, 16, ([k = '', s = '']) => putSignedProof(cfg, { key: k, salt: s, verdict: 'pass', trunkSha, runId, kid }, key)
        .catch(() => ({ ok: false })));
      if (results.some((r) => !r.ok)) process.exitCode = 1;
    }
  }
}
