// wal-pitr: point-in-time recovery whose files can be read by nobody else and are known to be readable by us.
//   envelope   AES-256-GCM before anything leaves the machine. The name is sealed in with the bytes, so one WAL segment cannot be passed
//              off as another, and the key id is there so that keys can be changed without losing old files
//   archive    S3 or R2. A file counts as stored once all of it was read back, matched and decrypted; an ETag or a 200 is only a claim.
//              A stored file is never replaced by different content, which is what PostgreSQL asks of an archive_command
//   manifest   the list of a backup's files and row counts, itself sealed. Verifying it reads every file in full
//   gate       refuses a restore or a cutover when the backup is damaged or has lost too many rows
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { isRecord, parseJson, sha256 } from '../contract/contract.api.ts';
import { normalizeKey, signSigV4, type RemoteCacheConfig } from '../testloop/index.ts';

// ---- envelope ----
const MAGIC = Buffer.from('SISOPITR1\n', 'latin1');
const IV_BYTES = 12, TAG_BYTES = 16;
const KEY_ID = /^[a-zA-Z0-9._-]{1,64}$/;
/** A segment is 16 MiB unless initdb was told otherwise; its largest setting is 1 GiB. */
const MAX_OBJECT_BYTES = 1024 * 1024 * 1024 + 4096;

export type PitrErrorCode =
  | 'BAD_KEY' | 'BAD_NAME' | 'CONFLICT' | 'DECRYPT_FAILED' | 'MALFORMED' | 'READ_BACK_MISMATCH' | 'STORAGE_FAILED' | 'UNKNOWN_KEY' | 'WRONG_FILE';
export class PitrError extends Error {
  readonly code: PitrErrorCode;
  constructor(code: PitrErrorCode, message: string, cause?: unknown) {
    super(`${code}: ${message}`, cause === undefined ? {} : { cause });
    this.name = 'PitrError';
    this.code = code;
  }
}
/** `current` seals; every key in `keys` can still open. A key is 32 random bytes. */
export interface PitrKeys { readonly current: string; readonly keys: ReadonlyMap<string, Uint8Array> }

function keyFor(ring: PitrKeys, id: string): Uint8Array {
  const key = ring.keys.get(id);
  if (!key) throw new PitrError('UNKNOWN_KEY', `no key named '${id.slice(0, 64)}'`);
  if (key.length !== 32) throw new PitrError('BAD_KEY', `the key '${id}' has ${key.length} bytes, not 32`);
  return key;
}
export function sealBackup(name: string, plain: Uint8Array, ring: PitrKeys): Buffer {
  if (!KEY_ID.test(ring.current)) throw new PitrError('BAD_KEY', 'a key id is 1 to 64 plain characters');
  const head = Buffer.from(JSON.stringify({ kid: ring.current, name }));
  if (head.length > 65_535) throw new PitrError('BAD_NAME', 'the name is too long');
  const size = Buffer.alloc(2);
  size.writeUInt16BE(head.length);
  const header = Buffer.concat([MAGIC, size, head]), iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', keyFor(ring, ring.current), iv, { authTagLength: TAG_BYTES }).setAAD(header);
  const body = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([header, iv, cipher.getAuthTag(), body]);
}
/** The bytes that were sealed under exactly this name, or a PitrError. */
export function openBackup(name: string, sealed: Uint8Array, ring: PitrKeys): Buffer {
  const bytes = Buffer.from(sealed.buffer, sealed.byteOffset, sealed.byteLength), start = MAGIC.length + 2;
  if (bytes.length < start || !bytes.subarray(0, MAGIC.length).equals(MAGIC)) throw new PitrError('MALFORMED', `${name} is not a sealed backup file`);
  const ivAt = start + bytes.readUInt16BE(MAGIC.length), tagAt = ivAt + IV_BYTES, bodyAt = tagAt + TAG_BYTES;
  if (bytes.length < bodyAt) throw new PitrError('MALFORMED', `${name} ends inside its header`);
  let head: unknown;
  try { head = parseJson(bytes.toString('utf8', start, ivAt)); } catch (e) { throw new PitrError('MALFORMED', `${name} has an unreadable header`, e); }
  if (!isRecord(head) || typeof head['kid'] !== 'string' || typeof head['name'] !== 'string') {
    throw new PitrError('MALFORMED', `${name} has an unreadable header`);
  }
  const decipher = createDecipheriv('aes-256-gcm', keyFor(ring, head['kid']), bytes.subarray(ivAt, tagAt), { authTagLength: TAG_BYTES })
    .setAAD(bytes.subarray(0, ivAt)).setAuthTag(bytes.subarray(tagAt, bodyAt));
  let plain: Buffer;
  try {
    plain = Buffer.concat([decipher.update(bytes.subarray(bodyAt)), decipher.final()]);
  } catch (e) { throw new PitrError('DECRYPT_FAILED', `${name} was changed, cut short, or sealed with another key`, e); }
  if (head['name'] !== name) throw new PitrError('WRONG_FILE', `asked for ${name}, got ${head['name'].slice(0, 100)}`);
  return plain;
}

// ---- archive ----
/** What PostgreSQL hands to archive_command: a segment, a partial one, a backup label or a timeline history. */
const WAL_NAME = /^(?:[0-9A-F]{24}(?:\.partial|\.[0-9A-F]{8}\.backup)?|[0-9A-F]{8}\.history)$/;
export const isWalName = (name: string): boolean => WAL_NAME.test(name);

export interface PitrArchive {
  /** Seals and stores a file. `already` means the same content was there. Anything short of a proven copy throws. */
  put(name: string, plain: Uint8Array): Promise<'stored' | 'already'>;
  /** The file, or null when the archive has none of that name. Every other failure throws, so an outage never reads as "no more WAL". */
  get(name: string): Promise<Buffer | null>;
}
export interface PitrArchiveOptions {
  readonly remote: RemoteCacheConfig;
  readonly keys: PitrKeys;
  readonly now?: () => Date;
}

async function readAll(res: Response, max: number): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  // Content-Length is checked by fetch itself; a body without one is held to `max` here.
  for await (const chunk of res.body ?? []) {
    size += chunk.length;
    if (size > max) throw new PitrError('STORAGE_FAILED', `the archive sent more than ${max} bytes`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

export function createPitrArchive(o: PitrArchiveOptions): PitrArchive {
  const { remote, keys, now = () => new Date() } = o;
  const send = async (method: 'GET' | 'PUT', name: string, content?: Buffer): Promise<Response> => {
    let key: string;
    try { key = normalizeKey(name, remote.prefix ?? 'pitr'); } catch (e) {
      throw new PitrError('BAD_NAME', `'${name.slice(0, 100)}' cannot be a file in the archive`, e);
    }
    const { url, headers } = signSigV4(remote, method, key, content ?? Buffer.alloc(0), now());
    try {
      return await fetch(url, {
        method, redirect: 'manual', signal: AbortSignal.timeout(remote.timeoutMs ?? 60_000),
        // The archive itself refuses to replace a file, should another writer get there between our look and our write.
        headers: content ? { ...headers, 'if-none-match': '*', 'content-type': 'application/octet-stream' } : headers,
        ...(content ? { body: new Uint8Array(content) } : {}),
      });
    } catch (e) { throw new PitrError('STORAGE_FAILED', `${method} ${name}: the archive could not be reached`, e); }
  };
  const fetchSealed = async (name: string, max = MAX_OBJECT_BYTES): Promise<Buffer | null> => {
    const res = await send('GET', name);
    if (res.status !== 200) {
      await res.body?.cancel();
      if (res.status === 404) return null;
      throw new PitrError('STORAGE_FAILED', `GET ${name}: status ${res.status}`);
    }
    try { return await readAll(res, max); } catch (e) {
      throw e instanceof PitrError ? e : new PitrError('STORAGE_FAILED', `GET ${name}: the body stopped early`, e);
    }
  };
  const same = (name: string, sealed: Buffer, plain: Uint8Array): 'already' => {
    if (!openBackup(name, sealed, keys).equals(plain)) throw new PitrError('CONFLICT', `${name} is stored with different content and was left alone`);
    return 'already';
  };
  return {
    async put(name, plain) {
      const before = await fetchSealed(name);
      if (before) return same(name, before, plain);
      const sealed = sealBackup(name, plain, keys);
      const res = await send('PUT', name, sealed);
      await res.body?.cancel();
      if (!res.ok && res.status !== 412) throw new PitrError('STORAGE_FAILED', `PUT ${name}: status ${res.status}`);
      const back = await fetchSealed(name);
      if (!back) throw new PitrError('READ_BACK_MISMATCH', `${name} was accepted and is not there`);
      if (res.status === 412) return same(name, back, plain);
      if (!back.equals(sealed)) throw new PitrError('READ_BACK_MISMATCH', `${name} came back as ${back.length} other bytes than the ${sealed.length} sent`);
      openBackup(name, back, keys);
      return 'stored';
    },
    async get(name) {
      const sealed = await fetchSealed(name);
      return sealed && openBackup(name, sealed, keys);
    },
  };
}

// ---- manifest ----
export const BACKUP_MANIFEST_SCHEMA = 'siso.backup-manifest/1';
export interface BackupFile { readonly name: string; readonly bytes: number; readonly sha256: string }
export interface BackupManifest {
  readonly schema: typeof BACKUP_MANIFEST_SCHEMA;
  readonly backupId: string;
  readonly createdAt: string;
  readonly files: readonly BackupFile[];
  /** Table name to the number of rows in it when the backup was taken. */
  readonly tables: Readonly<Record<string, number>>;
}
export const manifestName = (backupId: string): string => `backup/${backupId}/manifest`;
const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

export function parseBackupManifest(text: string): BackupManifest {
  const bad = (why: string, cause?: unknown): PitrError => new PitrError('MALFORMED', `backup manifest: ${why}`, cause);
  let raw: unknown;
  try { raw = parseJson(text); } catch (e) { throw bad('not JSON', e); }
  if (!isRecord(raw) || raw['schema'] !== BACKUP_MANIFEST_SCHEMA) throw bad(`not ${BACKUP_MANIFEST_SCHEMA}`);
  const { backupId, createdAt, files, tables } = raw;
  if (typeof backupId !== 'string' || backupId === '') throw bad('no backupId');
  if (typeof createdAt !== 'string' || Number.isNaN(Date.parse(createdAt))) throw bad('createdAt is not a time');
  if (!Array.isArray(files) || files.length === 0) throw bad('it lists no files');
  const list = files.map((f: unknown): BackupFile => {
    const { name, bytes, sha256: digest } = isRecord(f) ? f : {};
    if (typeof name !== 'string' || !isCount(bytes) || typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest)) throw bad('a file entry is incomplete');
    return { name, bytes, sha256: digest };
  });
  if (new Set(list.map((f) => f.name)).size !== list.length) throw bad('a file is listed twice');
  if (!isRecord(tables)) throw bad('no table counts');
  const counts = Object.entries(tables).map(([name, rows]) => { if (!isCount(rows)) throw bad(`${name} has no row count`); return [name, rows] as const; });
  return { schema: BACKUP_MANIFEST_SCHEMA, backupId, createdAt, files: list, tables: Object.fromEntries(counts) };
}

export interface BackupInput {
  readonly backupId: string;
  readonly createdAt: Date;
  readonly files: ReadonlyMap<string, Uint8Array>;
  readonly tables: Readonly<Record<string, number>>;
}
/** Stores the files and then the manifest. The manifest goes last, so a backup that has one is complete. */
export async function storeBackup(archive: PitrArchive, input: BackupInput): Promise<BackupManifest> {
  const files = [...input.files].map(([name, plain]): BackupFile => ({ name, bytes: plain.length, sha256: sha256(plain) }));
  const manifest = parseBackupManifest(JSON.stringify({
    schema: BACKUP_MANIFEST_SCHEMA, backupId: input.backupId, createdAt: input.createdAt.toISOString(), files, tables: input.tables,
  }));
  for (const [name, plain] of input.files) await archive.put(name, plain);
  await archive.put(manifestName(input.backupId), Buffer.from(JSON.stringify(manifest)));
  return manifest;
}

export type BackupFault = 'manifest' | 'missing' | 'checksum' | 'decrypt' | 'storage' | 'stale';
export interface BackupFinding { readonly fault: BackupFault; readonly file: string; readonly detail: string }
export interface BackupVerification {
  readonly ok: boolean;
  readonly manifest: BackupManifest | null;
  readonly filesRead: number;
  readonly bytesRead: number;
  readonly findings: readonly BackupFinding[];
}
export interface VerifyBackupOptions { readonly now: Date; readonly maxAgeMs?: number }

const faultOf = (e: PitrError): BackupFault => {
  if (e.code === 'STORAGE_FAILED') return 'storage';
  return e.code === 'DECRYPT_FAILED' || e.code === 'UNKNOWN_KEY' || e.code === 'BAD_KEY' ? 'decrypt' : 'checksum';
};
/** Reads the manifest and every file it lists, in full. Damage is reported, not thrown, so one bad file does not hide the next. */
export async function verifyBackupManifest(archive: PitrArchive, backupId: string, o: VerifyBackupOptions): Promise<BackupVerification> {
  const findings: BackupFinding[] = [];
  let filesRead = 0, bytesRead = 0;
  const read = async (name: string): Promise<Buffer | null> => {
    try {
      const plain = await archive.get(name);
      if (!plain) findings.push({ fault: 'missing', file: name, detail: 'the archive has no such file' });
      return plain;
    } catch (e) {
      if (!(e instanceof PitrError)) throw e;
      findings.push({ fault: faultOf(e), file: name, detail: e.message });
      return null;
    }
  };
  const file = manifestName(backupId), sealed = await read(file);
  let manifest: BackupManifest | null = null;
  if (sealed) {
    try { manifest = parseBackupManifest(sealed.toString('utf8')); } catch (e) {
      if (!(e instanceof PitrError)) throw e;
      findings.push({ fault: 'manifest', file, detail: e.message });
    }
  }
  if (manifest) {
    if (manifest.backupId !== backupId) findings.push({ fault: 'manifest', file, detail: `it describes backup '${manifest.backupId}'` });
    const age = o.now.getTime() - Date.parse(manifest.createdAt);
    if (o.maxAgeMs !== undefined && !(age >= 0 && age <= o.maxAgeMs)) {
      findings.push({ fault: 'stale', file, detail: `it is ${age} ms old; the limit is ${o.maxAgeMs}` });
    }
    for (const want of manifest.files) {
      const plain = await read(want.name);
      if (!plain) continue;
      filesRead++;
      bytesRead += plain.length;
      if (plain.length !== want.bytes || sha256(plain) !== want.sha256) {
        findings.push({ fault: 'checksum', file: want.name, detail: 'its content is not what the manifest recorded' });
      }
    }
  }
  return { ok: manifest !== null && findings.length === 0, manifest, filesRead, bytesRead, findings };
}

// ---- gate ----
export interface RowLossOptions {
  /** The largest part of a table that may be gone, from 0 up to but not including 1. */
  readonly maxDrop?: number;
  /** Tables whose loss of rows somebody has looked at and accepted. */
  readonly accepted?: readonly string[];
}
export interface RowLoss { readonly table: string; readonly before: number; readonly after: number | null }
export interface RowLossVerdict {
  readonly allowed: boolean;
  readonly reasons: readonly string[];
  readonly losses: readonly RowLoss[];
}
/**
 * May this backup be restored, or cut over to? `before` is what we had: the last good backup, or the counts of the live database.
 * No comparison means no: a gate with nothing to compare must not open.
 */
export function checkRowLossGate(before: Readonly<Record<string, number>>, candidate: BackupVerification, o: RowLossOptions = {}): RowLossVerdict {
  const { maxDrop = 0.1, accepted = [] } = o;
  if (!(maxDrop >= 0 && maxDrop < 1)) throw new RangeError('maxDrop must be from 0 up to but not including 1');
  const reasons = candidate.findings.map((f) => `${f.fault}: ${f.file}: ${f.detail}`);
  const after = candidate.manifest?.tables;
  if (!candidate.ok && reasons.length === 0) reasons.push('the backup was not verified');
  const tables = Object.entries(before);
  if (tables.length === 0) reasons.push('there are no earlier row counts to compare with');
  const losses: RowLoss[] = [];
  for (const [table, was] of after ? tables : []) {
    const is = after && Object.hasOwn(after, table) ? after[table] ?? null : null;
    if (!isCount(was)) { reasons.push(`${table}: the earlier row count is not a count`); continue; }
    if (is !== null && is >= was) continue;
    losses.push({ table, before: was, after: is });
    if (accepted.includes(table)) continue;
    if (is === null) reasons.push(`${table}: the table is missing (it had ${was} rows)`);
    else if (is === 0 || was - is > was * maxDrop) reasons.push(`${table}: ${was} rows became ${is}`);
  }
  return { allowed: candidate.ok && reasons.length === 0, reasons, losses };
}
