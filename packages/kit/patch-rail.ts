// Emergency patch rail: hash-pinned edits applied to a disposable copy, never to the source tree, plus the path that
// sends each one upstream so it can be retired. Every check fails closed: on any error no build folder appears.
import {
  chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync,
} from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { field, findSecrets, isRecord, isoDay, sha256, writeFileWhole } from '../contract/contract.api.ts';

export const PATCH_SCHEMA = 'siso.patch-rail/1';
export interface Replacement { readonly find: string; readonly replace: string }
export interface PatchManifest {
  readonly schema: typeof PATCH_SCHEMA;
  readonly id: string;
  /** Repo-relative, `/`-separated, with no `.` or `..` segment. */
  readonly file: string;
  readonly baseSha256: string;
  readonly patchedSha256: string;
  readonly reason: string;
  readonly testCmd: string;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly replacements: readonly Replacement[];
}

export type PatchErrorCode =
  | 'INVALID_MANIFEST' | 'BASE_HASH_MISMATCH' | 'FIND_NOT_FOUND' | 'PATCHED_HASH_MISMATCH' | 'PATCH_EXPIRED'
  | 'DUPLICATE_FILE' | 'FILE_UNSAFE' | 'BUILD_DIR_UNSAFE' | 'COPY_FAILED';
export interface PatchFailure { readonly ok: false; readonly code: PatchErrorCode; readonly message: string }
export type PatchOutcome<T> = { readonly ok: true; readonly value: T } | PatchFailure;

const failure = (code: PatchErrorCode, message: string): PatchFailure => ({ ok: false, code, message });
const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export const sha256Bytes = (buf: Uint8Array): string => sha256(buf);

const HEX64 = /^[0-9a-f]{64}$/;
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const isText = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '';
const isHash = (v: unknown): v is string => typeof v === 'string' && HEX64.test(v);
const isTime = (v: unknown): v is string =>
  typeof v === 'string' && ISO_TIME.test(v) && isoDay(v.slice(0, 10)) !== null && Number.isFinite(Date.parse(v));
const isRepoPath = (v: unknown): v is string => isText(v) && !/[\\\0\r\n]|^[A-Za-z]:/.test(v)
  && v.split('/').every((part) => part !== '' && part !== '.' && part !== '..');
const isReplacement = (v: unknown): v is Replacement =>
  isRecord(v) && typeof v['find'] === 'string' && v['find'] !== '' && typeof v['replace'] === 'string';

export function validatePatchManifest(raw: unknown): PatchOutcome<PatchManifest> {
  const bad = (why: string): PatchFailure => failure('INVALID_MANIFEST', why);
  if (!isRecord(raw)) return bad('the manifest must be an object');
  const { schema, id, file, baseSha256, patchedSha256, reason, testCmd, createdAt, expiresAt, replacements } = raw;
  if (schema !== PATCH_SCHEMA) return bad(`schema must be ${PATCH_SCHEMA}`);
  if (!isText(id)) return bad('id must be non-empty text');
  if (!isRepoPath(file)) return bad('file must be a repo-relative path with no . or .. segment');
  if (!isHash(baseSha256)) return bad('baseSha256 must be 64 lowercase hex characters');
  if (!isHash(patchedSha256)) return bad('patchedSha256 must be 64 lowercase hex characters');
  if (baseSha256 === patchedSha256) return bad('baseSha256 and patchedSha256 are equal: the patch changes nothing');
  if (!isText(reason)) return bad('reason must be non-empty text');
  if (!isText(testCmd)) return bad('testCmd must be non-empty text');
  if (!isTime(createdAt)) return bad('createdAt must be an ISO time with a zone');
  if (!isTime(expiresAt)) return bad('expiresAt must be an ISO time with a zone');
  if (Date.parse(expiresAt) <= Date.parse(createdAt)) return bad('expiresAt must be after createdAt');
  if (!Array.isArray(replacements) || replacements.length === 0) return bad('replacements must be a non-empty list');
  const edits: readonly unknown[] = replacements;
  if (!edits.every(isReplacement)) return bad('each replacement needs a non-empty find and a replace string');
  return { ok: true, value: {
    schema, id, file, baseSha256, patchedSha256, reason, testCmd, createdAt, expiresAt,
    replacements: edits.map(({ find, replace }) => ({ find, replace })),
  } };
}

/** Each replacement edits the first match, in order, on raw bytes, so text that is not UTF-8 survives untouched. */
export function verifyAndApplyPatchContent(
  baseBytes: Uint8Array, patch: Pick<PatchManifest, 'baseSha256' | 'patchedSha256' | 'replacements'>,
): PatchOutcome<Buffer> {
  const base = sha256Bytes(baseBytes);
  if (base !== patch.baseSha256) return failure('BASE_HASH_MISMATCH', `base is ${base}, the patch is pinned to ${patch.baseSha256}`);
  let bytes = Buffer.from(baseBytes);
  for (const [i, { find, replace }] of patch.replacements.entries()) {
    const target = Buffer.from(find);
    const at = target.length === 0 ? -1 : bytes.indexOf(target);
    if (at < 0) return failure('FIND_NOT_FOUND', `replacement ${i}: the find text is not in the file`);
    bytes = Buffer.concat([bytes.subarray(0, at), Buffer.from(replace), bytes.subarray(at + target.length)]);
  }
  const patched = sha256Bytes(bytes);
  if (patched !== patch.patchedSha256) return failure('PATCHED_HASH_MISMATCH', `result is ${patched}, expected ${patch.patchedSha256}`);
  return { ok: true, value: bytes };
}

export interface ApplyOptions { readonly allowExpired?: boolean; readonly now?: Date }
export interface AppliedPatch { readonly id: string; readonly file: string; readonly baseSha256: string; readonly patchedSha256: string }
export interface PatchError { readonly id: string | null; readonly code: PatchErrorCode; readonly message: string }
export interface PatchReceipt {
  readonly applied: readonly AppliedPatch[];
  readonly warnings: readonly string[];
  readonly errors: readonly PatchError[];
}

/** The real path of `path`, resolving links in the part that exists. */
const realPathOf = (path: string): string => (existsSync(path) ? realpathSync(path) : join(realPathOf(dirname(path)), basename(path)));
const holds = (outer: string, inner: string): boolean => {
  const rel = relative(outer, inner);
  return rel !== '..' && !rel.startsWith(`..${sep}`);
};

/** Why `build` may not be used, or null. An existing folder must be empty: nothing already there is ever overwritten. */
function buildDirProblem(source: string, build: string): string | null {
  if (holds(source, build) || holds(build, source)) return 'the build folder and the source folder overlap';
  if (!existsSync(build)) return null;
  if (!statSync(build).isDirectory()) return 'the build path is not a folder';
  return readdirSync(build).length === 0 ? null : 'the build folder is not empty';
}

/** Patch one file of the staged copy. A linked file or folder is refused: writing through it could reach the source. */
function patchStaged(staging: string, patch: PatchManifest): PatchFailure | null {
  const target = join(staging, patch.file);
  if (!existsSync(target)) return failure('FILE_UNSAFE', `${patch.file} does not exist`);
  if (realpathSync(target) !== target || !lstatSync(target).isFile()) {
    return failure('FILE_UNSAFE', `${patch.file} is not a plain file, or is reached through a link`);
  }
  const result = verifyAndApplyPatchContent(readFileSync(target), patch);
  if (!result.ok) return result;
  writeFileWhole(target, result.value);
  return null;
}

/** Copy `sourceDir`, patch the copy, then rename it to `buildDir`: all patches land or `buildDir` is left as it was. */
export function applyPatchesToDisposableCopy(
  sourceDir: string, buildDir: string, patches: readonly PatchManifest[], opts: ApplyOptions = {},
): PatchReceipt {
  const warnings: string[] = [], errors: PatchError[] = [], valid: PatchManifest[] = [];
  const refuse = (id: string | null, f: PatchFailure): void => { errors.push({ id, code: f.code, message: f.message }); };
  const now = (opts.now ?? new Date()).getTime();
  const files = new Set<string>();
  for (const raw of patches) {
    const checked = validatePatchManifest(raw);
    if (!checked.ok) { const id = field(raw, 'id'); refuse(typeof id === 'string' ? id : null, checked); continue; }
    const patch = checked.value;
    // `!(now <= expiry)` also refuses an invalid clock.
    if (!(now <= Date.parse(patch.expiresAt))) {
      const why = `patch ${patch.id} expired at ${patch.expiresAt}`;
      if (opts.allowExpired === true) warnings.push(`${why}; applied because allowExpired is set`);
      else refuse(patch.id, failure('PATCH_EXPIRED', why));
    }
    if (files.has(patch.file)) refuse(patch.id, failure('DUPLICATE_FILE', `${patch.file} has two patches: merge their replacements`));
    files.add(patch.file);
    valid.push(patch);
  }
  if (errors.length > 0) return { applied: [], warnings, errors };

  let staging: string | null = null;
  try {
    const source = realpathSync(sourceDir), build = realPathOf(resolve(buildDir));
    const problem = buildDirProblem(source, build);
    if (problem !== null) { refuse(null, failure('BUILD_DIR_UNSAFE', problem)); return { applied: [], warnings, errors }; }
    mkdirSync(dirname(build), { recursive: true });
    staging = mkdtempSync(join(dirname(build), '.patch-rail-'));
    cpSync(source, staging, { recursive: true, verbatimSymlinks: true });
    for (const patch of valid) {
      const failed = patchStaged(staging, patch);
      if (failed) refuse(patch.id, failed);
    }
    if (errors.length > 0) return { applied: [], warnings, errors };
    chmodSync(staging, statSync(source).mode & 0o777);
    renameSync(staging, build);
    staging = null;
  } catch (e) {
    refuse(null, failure('COPY_FAILED', messageOf(e)));
    return { applied: [], warnings, errors };
  } finally {
    if (staging !== null) rmSync(staging, { recursive: true, force: true });
  }
  return { applied: valid.map(({ id, file, baseSha256, patchedSha256 }) => ({ id, file, baseSha256, patchedSha256 })), warnings, errors };
}

export interface HomeSum { readonly sha256: string; readonly path: string }

/** Parse `sha256sum` output. Blank lines and `#` comments are skipped; any other odd line throws. */
export function parseHomeSums(text: string): readonly HomeSum[] {
  const out: HomeSum[] = [];
  for (const [i, line] of text.split(/\r?\n/).entries()) {
    if (line.trim() === '' || line.startsWith('#')) continue;
    const m = /^([0-9a-fA-F]{64}) [ *](\S.*)$/.exec(line);
    if (!m?.[1] || !m[2]) throw new Error(`home.sums line ${i + 1}: expected "<64-hex>  <path>"`);
    out.push({ sha256: m[1].toLowerCase(), path: m[2] });
  }
  return out;
}

export interface Reconciliation {
  readonly retired: readonly PatchManifest[];
  readonly active: readonly PatchManifest[];
  readonly conflict: readonly PatchManifest[];
}

/** Retired: upstream has the fix. Active: the base is still the pinned one. Conflict: the base moved, or is gone. */
export function reconcilePatchesWithHomeSums(
  patches: readonly PatchManifest[], homeSums: readonly HomeSum[], currentBaseHashes: Readonly<Record<string, string>>,
): Reconciliation {
  const home = new Set(homeSums.map((s) => s.sha256));
  const retired: PatchManifest[] = [], active: PatchManifest[] = [], conflict: PatchManifest[] = [];
  for (const patch of patches) {
    const current = currentBaseHashes[patch.file];
    if (home.has(patch.patchedSha256) || current === patch.patchedSha256) retired.push(patch);
    else if (current === patch.baseSha256) active.push(patch);
    else conflict.push(patch);
  }
  return { retired, active, conflict };
}

export interface ReturnPathOptions { readonly originTag: string; readonly denyPatterns: readonly RegExp[] }
export interface ReturnPathPacket {
  readonly originHeader: string;
  readonly files: readonly string[];
  readonly testCommands: readonly string[];
  readonly patches: readonly PatchManifest[];
}
/** Where a hit is and which rule fired. The matched text is never repeated, nor is a deny pattern's own source. */
export interface ReturnPathHit { readonly patchId: string | null; readonly field: string; readonly rule: string }
export type ReturnPathResult =
  | { readonly ok: true; readonly packet: ReturnPathPacket }
  | { readonly ok: false; readonly code: 'RETURN_PATH_BLOCKED'; readonly hits: readonly ReturnPathHit[] };

/** Build the upstream pull request packet. Every string that would leave is scanned; one hit blocks the whole packet. */
export function buildReturnPathPacket(patches: readonly PatchManifest[], opts: ReturnPathOptions): ReturnPathResult {
  const hits: ReturnPathHit[] = [], clean: PatchManifest[] = [];
  // A `g` or `y` pattern remembers where it stopped, so a second scan could miss: drop those flags.
  const deny = opts.denyPatterns.map((re) => new RegExp(re.source, re.flags.replace(/[gy]/g, '')));
  const scan = (patchId: string | null, name: string, text: string): void => {
    for (const secret of findSecrets(text)) hits.push({ patchId, field: name, rule: `secret:${secret.id}` });
    for (const [i, re] of deny.entries()) if (re.test(text)) hits.push({ patchId, field: name, rule: `deny-pattern:${i}` });
  };
  if (!isText(opts.originTag) || /[\r\n]/.test(opts.originTag)) hits.push({ patchId: null, field: 'originTag', rule: 'one-line-text' });
  scan(null, 'originTag', opts.originTag);
  for (const [n, raw] of patches.entries()) {
    const checked = validatePatchManifest(raw);
    if (!checked.ok) { hits.push({ patchId: null, field: `patches[${n}]`, rule: 'invalid-manifest' }); continue; }
    const patch = checked.value;
    for (const key of ['id', 'file', 'reason', 'testCmd'] as const) scan(patch.id, key, patch[key]);
    for (const [i, edit] of patch.replacements.entries()) {
      scan(patch.id, `replacements[${i}].find`, edit.find);
      scan(patch.id, `replacements[${i}].replace`, edit.replace);
    }
    clean.push(patch);
  }
  if (hits.length > 0) return { ok: false, code: 'RETURN_PATH_BLOCKED', hits };
  return { ok: true, packet: {
    originHeader: `Patch-Origin: ${opts.originTag}`,
    files: [...new Set(clean.map((p) => p.file))],
    testCommands: [...new Set(clean.map((p) => p.testCmd))],
    patches: clean,
  } };
}
