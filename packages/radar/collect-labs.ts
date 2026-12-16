// collect-labs: deterministic raw-source custody for frontier-lab primary sources. A snapshot archives the exact response
// bytes (no content decoding, every redirect origin-checked, size-capped, optional pinned hash) into a content-addressed
// store objects/sha256/<2>/<sha256>, published create-if-absent so differing bytes can never overwrite a blob. manifest.json
// holds only hashable, wall-clock-free capture facts (sorted keys); observations.jsonl holds fetchedAt/etag. verifyOffline
// re-hashes every blob and checks every derived atom's byte ranges against it, with zero network calls.
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { appendFile, link, mkdir, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isRecord, parseStrictJson, sha256 } from '../contract/contract.api.ts';

export type Custody = 'local-raw' | 'reference-only' | 'unavailable';
const CUSTODY: readonly Custody[] = ['local-raw', 'reference-only', 'unavailable'];
const SOURCES_SCHEMA = 'siso.lab-sources/1', MANIFEST_SCHEMA = 'siso.lab-snapshot-manifest/1';
const HEX64 = /^[0-9a-f]{64}$/;

export interface LabSource {
  readonly id: string; readonly org: string; readonly title: string; readonly canonicalUrl: string; readonly kind: string
  readonly allowedOrigins: readonly string[]; readonly custody: Custody; readonly licenseEvidence: string; readonly expectedSha256?: string
}
export interface Capture {
  readonly sourceId: string; readonly canonicalUrl: string; readonly finalUrl: string; readonly bytes: number
  readonly sha256: string; readonly mediaType: string; readonly custody: Custody; readonly status: 'captured'
}
export interface SnapshotOptions {
  readonly timeoutMs?: number; readonly maxBytes?: number; readonly maxRedirects?: number; readonly now?: () => string
}
export interface SourceRef { readonly sourceId: string; readonly sha256: string; readonly byteStart: number; readonly byteEnd: number }
export interface DerivedAtom { readonly id: string; readonly sources: readonly SourceRef[]; readonly recipeSha256: string }
export interface StoreProblem { readonly code: string; readonly subject: string; readonly detail: string }

export class CollectError extends Error {
  readonly code: string;
  constructor(code: string, message: string) { super(`${code}: ${message}`); this.code = code; }
}

const str = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '';
const isCustody = (v: unknown): v is Custody => CUSTODY.some((c) => c === v);
const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0;
const errCode = (e: unknown): unknown => (e instanceof Error && 'code' in e ? e.code : undefined);
export const blobPath = (storeDir: string, sha: string): string => join(storeDir, 'objects', 'sha256', sha.slice(0, 2), sha);

/** Canonical JSON: object keys sorted at every depth, two-space indent, trailing newline. */
function canonicalJson(value: unknown): string {
  const sortDeep = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(sortDeep);
    if (!isRecord(v)) return v;
    return Object.fromEntries(Object.keys(v).toSorted().map((k) => [k, sortDeep(v[k])]));
  };
  return `${JSON.stringify(sortDeep(value), null, 2)}\n`;
}

function parseSource(v: unknown): LabSource | null {
  if (!isRecord(v)) return null;
  const { id, org, title, canonicalUrl, kind, allowedOrigins, custody, licenseEvidence, expectedSha256 } = v;
  if (!str(id) || !str(org) || !str(title) || !str(canonicalUrl) || !str(kind) || !str(licenseEvidence) || !isCustody(custody)) return null;
  if (!Array.isArray(allowedOrigins) || allowedOrigins.length === 0) return null;
  const origins = allowedOrigins.filter(str);
  if (origins.length !== allowedOrigins.length) return null;
  if (expectedSha256 !== undefined && (typeof expectedSha256 !== 'string' || !HEX64.test(expectedSha256))) return null;
  const base = { id, org, title, canonicalUrl, kind, allowedOrigins: origins, custody, licenseEvidence };
  return expectedSha256 === undefined ? base : { ...base, expectedSha256 };
}

export function loadSources(path: string): LabSource[] {
  const parsed = parseStrictJson(readFileSync(path, 'utf8'));
  if (!parsed.ok || !isRecord(parsed.value) || parsed.value['schema'] !== SOURCES_SCHEMA) throw new CollectError('SOURCES_INVALID', path);
  const list = parsed.value['sources'];
  if (!Array.isArray(list)) throw new CollectError('SOURCES_INVALID', 'sources is not an array');
  return list.map((raw, i) => parseSource(raw) ?? ((): never => { throw new CollectError('SOURCES_INVALID', `entry ${String(i)}`); })());
}

function parseCapture(v: unknown): Capture | null {
  if (!isRecord(v)) return null;
  const { sourceId, canonicalUrl, finalUrl, bytes, sha256: sha, mediaType, custody, status } = v;
  if (!str(sourceId) || !str(canonicalUrl) || !str(finalUrl) || !isInt(bytes) || typeof sha !== 'string' || !HEX64.test(sha)) return null;
  if (typeof mediaType !== 'string' || !isCustody(custody) || status !== 'captured') return null;
  return { sourceId, canonicalUrl, finalUrl, bytes, sha256: sha, mediaType, custody, status };
}

export function readManifest(storeDir: string): Capture[] | null {
  const path = join(storeDir, 'manifest.json');
  if (!existsSync(path)) return null;
  const parsed = parseStrictJson(readFileSync(path, 'utf8'));
  if (!parsed.ok || !isRecord(parsed.value) || parsed.value['schema'] !== MANIFEST_SCHEMA) throw new CollectError('MANIFEST_INVALID', path);
  const caps = parsed.value['captures'];
  if (!Array.isArray(caps)) throw new CollectError('MANIFEST_INVALID', 'captures is not an array');
  return caps.map((c, i) => parseCapture(c) ?? ((): never => { throw new CollectError('MANIFEST_INVALID', `capture ${String(i)}`); })());
}

function assertOrigin(url: string, source: LabSource): void {
  let origin: string;
  try { origin = new URL(url).origin; } catch { throw new CollectError('DISALLOWED_ORIGIN', `unparseable url ${url}`); }
  if (!source.allowedOrigins.includes(origin)) throw new CollectError('DISALLOWED_ORIGIN', `${origin} not allowed for ${source.id}`);
}

/** Follows redirects by hand: every hop's origin is checked before it is requested; anything but 200 or 3xx fails closed. */
async function fetchHop(source: LabSource, url: string, hopsLeft: number, signal: AbortSignal): Promise<{ res: Response; url: string }> {
  assertOrigin(url, source);
  const res = await fetch(url, { redirect: 'manual', headers: { 'accept-encoding': 'identity' }, signal });
  const fail = async (code: string, message: string): Promise<never> => { await res.body?.cancel(); throw new CollectError(code, message); };
  if (res.status >= 300 && res.status < 400) {
    const loc = res.headers.get('location');
    if (loc === null) return fail('UNEXPECTED_STATUS', `${String(res.status)} without location from ${url}`);
    if (hopsLeft <= 0) return fail('TOO_MANY_REDIRECTS', `${source.id} redirected too often`);
    await res.body?.cancel();
    return fetchHop(source, new URL(loc, url).href, hopsLeft - 1, signal);
  }
  if (res.status !== 200) return fail('UNEXPECTED_STATUS', `${String(res.status)} from ${url}`);
  const enc = (res.headers.get('content-encoding') ?? 'identity').trim().toLowerCase();
  if (enc !== 'identity') return fail('ENCODED_BODY', `content-encoding ${enc} would not be the raw bytes`);
  return { res, url };
}

async function writeManifest(storeDir: string, captures: readonly Capture[]): Promise<void> {
  const sorted = captures.toSorted((a, b) => a.sourceId.localeCompare(b.sourceId) || a.sha256.localeCompare(b.sha256));
  const tmp = join(storeDir, `.manifest-${randomBytes(6).toString('hex')}.tmp`);
  await writeFile(tmp, canonicalJson({ captures: sorted, schema: MANIFEST_SCHEMA }), { flag: 'wx' });
  await rename(tmp, join(storeDir, 'manifest.json'));
}

/** Fetches one source and archives its exact raw bytes; returns the immutable capture entry. */
export async function snapshotSource(source: LabSource, storeDir: string, opts: SnapshotOptions = {}): Promise<Capture> {
  if (source.custody === 'unavailable') throw new CollectError('CUSTODY_UNAVAILABLE', `${source.id} is marked unavailable`);
  const maxBytes = opts.maxBytes ?? 32 * 1024 * 1024;
  const { res, url } = await fetchHop(source, source.canonicalUrl, opts.maxRedirects ?? 5, AbortSignal.timeout(opts.timeoutMs ?? 30_000));
  const objRoot = join(storeDir, 'objects', 'sha256');
  await mkdir(objRoot, { recursive: true });
  const tmp = join(objRoot, `.tmp-${randomBytes(8).toString('hex')}`);
  const hash = createHash('sha256');
  const fh = await open(tmp, 'wx');
  let bytes = 0;
  try {
    if (res.body !== null) {
      for await (const chunk of res.body) {
        bytes += chunk.byteLength;
        if (bytes > maxBytes) throw new CollectError('MAX_BYTES_EXCEEDED', `${source.id} exceeded ${String(maxBytes)} bytes`);
        hash.update(chunk);
        await fh.write(chunk);
      }
    }
    await fh.sync();
  } catch (error) { // leaving for-await early cancels the response stream
    await fh.close();
    await rm(tmp, { force: true });
    throw error;
  }
  await fh.close();
  const sha = hash.digest('hex');
  try {
    if (source.expectedSha256 !== undefined && source.expectedSha256 !== sha) {
      throw new CollectError('PINNED_SHA_MISMATCH', `${source.id} expected ${source.expectedSha256} got ${sha}`);
    }
    const target = blobPath(storeDir, sha);
    await mkdir(join(objRoot, sha.slice(0, 2)), { recursive: true });
    try {
      await link(tmp, target);
    } catch (error) {
      if (errCode(error) !== 'EEXIST') throw error;
      if (sha256(await readFile(target)) !== sha) throw new CollectError('BLOB_CONFLICT', `existing ${target} holds different bytes`);
    }
  } finally {
    await rm(tmp, { force: true });
  }
  const capture: Capture = {
    sourceId: source.id, canonicalUrl: source.canonicalUrl, finalUrl: url, bytes, sha256: sha,
    mediaType: (res.headers.get('content-type') ?? '').split(';')[0]?.trim() ?? '', custody: source.custody, status: 'captured',
  };
  const captures = readManifest(storeDir) ?? [];
  if (!captures.some((c) => c.sourceId === capture.sourceId && c.sha256 === capture.sha256)) await writeManifest(storeDir, [...captures, capture]);
  const fetchedAt = (opts.now ?? ((): string => new Date().toISOString()))();
  const observation = { etag: res.headers.get('etag'), fetchedAt, lastModified: res.headers.get('last-modified'), sha256: sha, sourceId: source.id };
  await appendFile(join(storeDir, 'observations.jsonl'), `${JSON.stringify(observation)}\n`);
  return capture;
}

function parseAtom(v: unknown): DerivedAtom | null {
  if (!isRecord(v) || !str(v['id']) || typeof v['recipeSha256'] !== 'string' || !HEX64.test(v['recipeSha256'])) return null;
  const refs = v['sources'];
  if (!Array.isArray(refs) || refs.length === 0) return null;
  const out: SourceRef[] = [];
  for (const r of refs) {
    if (!isRecord(r)) return null;
    const { sourceId, sha256: sha, byteStart, byteEnd } = r;
    if (!str(sourceId) || typeof sha !== 'string' || !isInt(byteStart) || !isInt(byteEnd)) return null;
    out.push({ sourceId, sha256: sha, byteStart, byteEnd });
  }
  return { id: v['id'], sources: out, recipeSha256: v['recipeSha256'] };
}

/** Re-hashes every captured blob and checks every derived atom against the raw bytes. Never touches the network. */
export function verifyOffline(storeDir: string, derivedAtoms: readonly unknown[] = []): StoreProblem[] {
  const problems: StoreProblem[] = [];
  const add = (code: string, subject: string, detail: string): void => { problems.push({ code, subject, detail }); };
  let captures: Capture[] | null;
  try { captures = readManifest(storeDir); } catch (error) {
    add('MANIFEST_INVALID', 'manifest.json', error instanceof Error ? error.message : 'unreadable');
    return problems;
  }
  if (captures === null) { add('MANIFEST_MISSING', 'manifest.json', `no manifest in ${storeDir}`); return problems; }
  const verified = new Set<string>(); // sourceId NUL sha256 of blobs that re-hash and re-size exactly
  for (const c of captures) {
    const path = blobPath(storeDir, c.sha256);
    if (!existsSync(path)) { add('BLOB_MISSING', c.sourceId, c.sha256); continue; }
    const buf = readFileSync(path);
    if (buf.byteLength !== c.bytes) add('BLOB_SIZE_MISMATCH', c.sourceId, `${String(buf.byteLength)} != ${String(c.bytes)}`);
    if (sha256(buf) !== c.sha256) add('BLOB_HASH_MISMATCH', c.sourceId, `blob ${c.sha256} re-hashes differently`);
    else if (buf.byteLength === c.bytes) verified.add(`${c.sourceId}\u0000${c.sha256}`);
  }
  for (const [i, raw] of derivedAtoms.entries()) {
    const atom = parseAtom(raw);
    if (atom === null) { add('ATOM_INVALID', `atom[${String(i)}]`, 'needs id, recipeSha256 and sources[{sourceId,sha256,byteStart,byteEnd}]'); continue; }
    for (const ref of atom.sources) {
      const forSource = captures.filter((c) => c.sourceId === ref.sourceId);
      const cap = forSource.find((c) => c.sha256 === ref.sha256);
      if (forSource.length === 0) add('ATOM_SOURCE_UNKNOWN', atom.id, `${ref.sourceId} has no capture`);
      else if (forSource.some((c) => c.custody !== 'local-raw')) add('ATOM_SOURCE_NOT_LOCAL', atom.id, `${ref.sourceId} is not local-raw custody`);
      else if (cap === undefined) add('ATOM_SHA_MISMATCH', atom.id, `${ref.sourceId} has no capture ${ref.sha256}`);
      else if (!verified.has(`${cap.sourceId}\u0000${cap.sha256}`)) add('ATOM_BLOB_UNVERIFIED', atom.id, `${ref.sourceId} blob failed re-hash`);
      else if (ref.byteStart >= ref.byteEnd || ref.byteEnd > cap.bytes) {
        add('ATOM_RANGE_OUT_OF_BOUNDS', atom.id, `[${String(ref.byteStart)}, ${String(ref.byteEnd)}) outside ${String(cap.bytes)} bytes`);
      }
    }
  }
  return problems;
}

const USAGE = 'usage: collect-labs snapshot <source-id> --store <dir> [--sources <file>]\n       collect-labs check --offline --store <dir> [--atoms <file>]\n';

async function main(argv: readonly string[]): Promise<number> {
  const flag = (name: string): string | undefined => { const i = argv.indexOf(name); return i === -1 ? undefined : argv[i + 1]; };
  const store = flag('--store');
  if (store === undefined) { process.stderr.write(USAGE); return 2; }
  if (argv[0] === 'snapshot' && str(argv[1])) {
    const sourcesPath = flag('--sources') ?? fileURLToPath(new URL('../../corpus/raw/labs/sources.json', import.meta.url));
    const source = loadSources(sourcesPath).find((s) => s.id === argv[1]);
    if (source === undefined) { process.stderr.write(`unknown source ${argv[1]}\n`); return 2; }
    process.stdout.write(canonicalJson(await snapshotSource(source, resolve(store))));
    return 0;
  }
  if (argv[0] === 'check' && argv.includes('--offline')) {
    const atomsPath = flag('--atoms');
    const atoms = atomsPath === undefined ? { ok: true, value: [] } : parseStrictJson(readFileSync(atomsPath, 'utf8'));
    if (!atoms.ok || !Array.isArray(atoms.value)) { process.stderr.write('atoms file must be a JSON array\n'); return 2; }
    const problems = verifyOffline(resolve(store), atoms.value);
    process.stdout.write(canonicalJson({ ok: problems.length === 0, problems }));
    return problems.length === 0 ? 0 : 1;
  }
  process.stderr.write(USAGE);
  return 2;
}

if (import.meta.main) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; return code; }).catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : 'collect-labs failed'}\n`);
    process.exitCode = 1;
  });
}
