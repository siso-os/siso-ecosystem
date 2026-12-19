// sync: the auto-updating global -> client -> slice layer engine. The global kit owns an exact, namespaced set of files
// (`global-*` skills, hooks and wrappers plus the T3 manifest), each pinned by SHA-256 in a portable `agent-kit.lock`.
// Everything else is the client's: a client skill, a slice skill or a local hook is never written, moved or deleted.
// diff plans; sync applies, snapshotting the bytes it replaces under `.out/agent-kit-snapshots/<prevVersion>/` first; rollback
// restores that snapshot byte for byte; doctor fails closed on a stale or tampered lock or file, or a privacy wall breach.
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { isRecord, parseStrictJson, sha256, unknownKeys } from '../contract/contract.api.ts';
import { checkDrift, compareSemver, finding, listFiles, parseSemver, report } from '../rewrite-gates/index.ts';
import type { Finding, GateReport } from '../rewrite-gates/index.ts';
import { ADAPTERS, validateAdapterPolicy } from './adapters.ts';
import {
  ADAPTER_IDS, GLOBAL_PREFIX, HARNESS_TARGETS, isOneOf, KIT_LAYERS, LOCK_FILE, LOCK_SCHEMA, MANIFEST_SCHEMA, REPO_VISIBILITIES,
  SNAPSHOT_ROOT, SNAPSHOT_SCHEMA, T3_MANIFEST, WORKFLOW_ROOT,
} from './types.ts';
import type { AdapterId, AgentKitLock, HarnessTarget, KitLayer, RepoVisibility } from './types.ts';

const GATE = 'agent-kit-doctor';

/** globalSourceDir holds `skills/<name>/**`, `hooks/<file>`, `wrappers/<file>`. Visibility and adapters default to the lock (else private, none).
 *  `force` overwrites edits and adopts collisions after snapshot. `protectMissing` blocks repair of missing pinned files even with `force`. */
export interface SyncOptions {
  readonly targetDir: string; readonly globalSourceDir: string; readonly extraSourceDirs?: readonly string[]
  readonly kitVersion: string; readonly layers: readonly KitLayer[]; readonly harnessTargets: readonly HarnessTarget[]
  readonly repoVisibility?: RepoVisibility; readonly enabledAdapters?: readonly AdapterId[]
  readonly force?: boolean; readonly protectMissing?: boolean
}
export type ConflictReason = 'hand-edited' | 'unmanaged-collision';
export interface Conflict { readonly path: string; readonly reason: ConflictReason }
export interface AgentKitPlan {
  readonly ok: boolean; readonly kitVersion: string; readonly previousVersion: string | null; readonly added: readonly string[]
  readonly updated: readonly string[]; readonly unchanged: readonly string[]; readonly removed: readonly string[]
  readonly localConflict: readonly Conflict[]; readonly preservedClientFiles: readonly string[]; readonly errors: readonly string[]
}
/** snapshotDir: repo-relative, or null when nothing was written. */
export interface SyncResult extends AgentKitPlan { readonly applied: boolean; readonly snapshotDir: string | null }
export interface RollbackResult {
  readonly ok: boolean; readonly restoredVersion: string | null; readonly restored: readonly string[]; readonly deleted: readonly string[]
  readonly errors: readonly string[]
}

const SKILL_ROOTS: Readonly<Record<Exclude<HarnessTarget, 't3'>, string>> = { claude: '.claude/skills', codex: '.codex/skills', antigravity: '.agents/skills' };
const HOOK_ROOT = '.claude/hooks';
const WRAPPER_ROOT = '.siso/wrappers';
const CLIENT_ROOTS: readonly string[] = ['.claude', '.codex', '.agents', '.siso', 'slices', 'client'];
const MANAGED: readonly RegExp[] = [
  /^\.(?:claude|codex|agents)\/skills\/global-[a-z0-9][a-z0-9-]*\/[^/].*$/,
  /^\.claude\/hooks\/global-[A-Za-z0-9._-]+$/,
  /^\.siso\/wrappers\/global-[A-Za-z0-9._-]+$/,
  /^\.t3\/workflows\/global-[A-Za-z0-9._-]+$/,
];

/** Relative, forward-slash, no `..`, no drive, no home: the only path shape a lock may carry. */
export const isPortableRel = (rel: string): boolean =>
  rel !== '' && !rel.startsWith('/') && !rel.startsWith('~') && !/^[A-Za-z]:/.test(rel) && !rel.includes('\\')
  && rel.split('/').every((s) => s !== '' && s !== '.' && s !== '..');

/** A skill whose skill.json says `"audience": "bedrock"` runs Bedrock itself (owner cockpit, promoter, miner, scout): it stays upstream. */
function bedrockOnly(manifest: string): boolean {
  const parsed = parseStrictJson(readFileSync(manifest, 'utf8'));
  return parsed.ok && isRecord(parsed.value) && parsed.value['audience'] === 'bedrock';
}

/** True only for paths the global kit owns. Client skills, slice skills and local hooks never match. */
export const isManagedPath = (rel: string): boolean => isPortableRel(rel) && (rel === T3_MANIFEST || MANAGED.some((re) => re.test(rel)));

const modeFor = (rel: string): number => (rel.startsWith(`${HOOK_ROOT}/`) || rel.startsWith(`${WRAPPER_ROOT}/`) ? 0o755 : 0o644);

const STRICT_SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const SAFE_SNAP_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** Walks every ancestor from `target` down to `rel`, refusing any symlink (external OR intra-repo alias) or escape. */
export function assertCleanRelPath(target: string, targetReal: string, rel: string): string {
  if (!isPortableRel(rel)) throw new Error(`agent-kit: refusing non-portable path "${rel}"`);
  let cur = target;
  for (const seg of rel.split('/')) {
    cur = join(cur, seg);
    if (!existsSync(cur)) break;
    if (lstatSync(cur).isSymbolicLink()) throw new Error(`agent-kit: ${rel} traverses symlink at ${seg}; refusing to follow it`);
    const real = realpathSync(cur);
    if (real !== targetReal && !real.startsWith(`${targetReal}${sep}`)) throw new Error(`agent-kit: ${rel} resolves outside the target`);
  }
  return join(target, rel);
}

/** Exclusive atomic write (random staging name + O_CREAT|O_EXCL `wx`): cannot follow a pre-existing symlink or truncate an unrelated file. */
export function safeAtomicWrite(target: string, targetReal: string, rel: string, bytes: Uint8Array, mode: number): void {
  const abs = assertCleanRelPath(target, targetReal, rel);
  mkdirSync(dirname(abs), { recursive: true });
  assertCleanRelPath(target, targetReal, rel);
  const tmp = join(dirname(abs), `.agent-kit-tmp-${randomBytes(8).toString('hex')}`);
  writeFileSync(tmp, bytes, { mode, flag: 'wx' });
  try { chmodSync(tmp, mode); renameSync(tmp, abs); } catch (e) { rmSync(tmp, { force: true }); throw e; }
}

/** Removes empty directories left by a deleted managed file: `global-*` chains and the kit's own wrapper root, nothing above. */
function pruneEmpty(target: string, rel: string): void {
  let dir = dirname(rel);
  while (dir !== '.' && (dir === WRAPPER_ROOT || dir.split('/').some((s) => s.startsWith(GLOBAL_PREFIX)))) {
    const abs = join(target, dir);
    if (!existsSync(abs) || readdirSync(abs).length > 0) return;
    rmdirSync(abs);
    dir = dirname(dir);
  }
}

/** Code-unit order: the same on every machine and locale (localeCompare is not). */
const byCodeUnit = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const content = (bytes: Buffer) => ({ bytes, sha: sha256(bytes) });
const readRegular = (abs: string) => lstatSync(abs, { throwIfNoEntry: false })?.isFile() ? content(readFileSync(abs)) : null;
export const fileSha = (abs: string): string | null => readRegular(abs)?.sha ?? null;

type LockState =
  | { readonly kind: 'none' }
  | { readonly kind: 'invalid'; readonly error: string; readonly raw: unknown }
  | { readonly kind: 'ok'; readonly lock: AgentKitLock; readonly raw: unknown; readonly bytes: Buffer };

const listOf = <T extends string>(all: readonly T[], v: unknown): T[] | null => {
  const xs: unknown[] = Array.isArray(v) ? v : [null];
  return xs.every((x) => isOneOf(all, x)) ? xs.filter((x): x is T => isOneOf(all, x)) : null;
};

/** Narrows a parsed lock; any missing or mistyped field is an error (an unknown key is an error too). */
export function parseLock(raw: unknown): { readonly lock: AgentKitLock } | { readonly error: string } {
  if (!isRecord(raw)) return { error: 'lock is not a JSON object' };
  const extra = unknownKeys(raw, ['schema', 'kitVersion', 'ref', 'previousVersion', 'layers', 'harnessTargets', 'repoVisibility', 'enabledAdapters', 'files']);
  if (extra.length > 0) return { error: `unknown key(s): ${extra.join(', ')}` };
  const { schema, kitVersion, ref, previousVersion, repoVisibility, files } = raw;
  if (schema !== LOCK_SCHEMA) return { error: `schema must be ${LOCK_SCHEMA}` };
  if (typeof kitVersion !== 'string' || !STRICT_SEMVER.test(kitVersion) || parseSemver(kitVersion) === undefined) {
    return { error: 'kitVersion is not strict semver' };
  }
  if (typeof ref !== 'string') return { error: 'ref is not a string' };
  const badPrev = typeof previousVersion !== 'string' || !STRICT_SEMVER.test(previousVersion) || parseSemver(previousVersion) === undefined;
  if (previousVersion !== undefined && badPrev) return { error: 'previousVersion is not strict semver' };
  const layers = listOf(KIT_LAYERS, raw['layers']);
  const harnessTargets = listOf(HARNESS_TARGETS, raw['harnessTargets']);
  const enabledAdapters = listOf(ADAPTER_IDS, raw['enabledAdapters']);
  if (layers === null) return { error: 'layers must list global | client | slice' };
  if (harnessTargets === null) return { error: 'harnessTargets must list claude | codex | antigravity | t3' };
  if (enabledAdapters === null) return { error: 'enabledAdapters must list adopted adapter ids' };
  if (!isOneOf(REPO_VISIBILITIES, repoVisibility)) return { error: 'repoVisibility must be private | public-mit' };
  if (!isRecord(files)) return { error: 'files is not an object' };
  const pinned: Record<string, string> = {};
  for (const [k, v] of Object.entries(files)) {
    if (typeof v !== 'string' || !/^[0-9a-f]{64}$/.test(v)) return { error: `files["${k}"] is not a sha256` };
    pinned[k] = v;
  }
  const base = { schema: LOCK_SCHEMA, kitVersion, ref, layers, harnessTargets, repoVisibility, enabledAdapters, files: pinned } as const;
  return { lock: previousVersion === undefined ? base : { ...base, previousVersion } };
}

function readLockBytes(bytes: Buffer): LockState {
  const parsed = parseStrictJson(bytes.toString('utf8'));
  if (!parsed.ok) return { kind: 'invalid', error: parsed.error, raw: null };
  const r = parseLock(parsed.value);
  return 'lock' in r ? { kind: 'ok', lock: r.lock, raw: parsed.value, bytes } : { kind: 'invalid', error: r.error, raw: parsed.value };
}

const readLockState = (dir: string): LockState => (existsSync(join(dir, LOCK_FILE)) ? readLockBytes(readFileSync(join(dir, LOCK_FILE))) : { kind: 'none' });

export function renderLock(lock: AgentKitLock): string {
  const files: Record<string, string> = {};
  for (const k of Object.keys(lock.files).toSorted()) files[k] = lock.files[k] ?? '';
  const ordered = {
    schema: lock.schema, kitVersion: lock.kitVersion, ref: lock.ref,
    ...(lock.previousVersion === undefined ? {} : { previousVersion: lock.previousVersion }),
    layers: lock.layers, harnessTargets: lock.harnessTargets, repoVisibility: lock.repoVisibility, enabledAdapters: lock.enabledAdapters, files,
  };
  return `${JSON.stringify(ordered, null, 2)}\n`;
}

export const refOf = (files: ReadonlyMap<string, string>): string =>
  `sha256:${sha256([...files.entries()].toSorted(([a], [b]) => byCodeUnit(a, b)).map(([p, h]) => `${p} ${h}`).join('\n'))}`;

interface Desired { readonly files: Map<string, ReturnType<typeof content>>; readonly errors: string[] }

function buildDesired(source: string, o: SyncOptions, visibility: RepoVisibility, adapters: readonly AdapterId[]): Desired {
  const files: Desired['files'] = new Map();
  const targets = o.harnessTargets.filter((t) => t !== 't3');
  const errors: string[] = [];
  const sources = [source, ...(o.extraSourceDirs ?? [])];
  const skills = new Map<string, string>();
  const hooks: string[] = [], wrappers: string[] = [], workflows: string[] = [];
  const setFile = (dest: string, file: ReturnType<typeof content>): void => {
    const prev = files.get(dest);
    if (prev !== undefined && prev.sha !== file.sha) errors.push(`${dest}: conflicting file across multiple --source packs`);
    else files.set(dest, file);
  };
  for (const [idx, src] of sources.entries()) {
    const skillDir = join(src, 'skills');
    if (idx === 0 && !existsSync(skillDir)) errors.push('global source has no skills/ directory');
    const skillFiles = existsSync(skillDir) ? listFiles(skillDir) : [];
    const localSkills = new Set<string>();
    const internal = new Set(skillFiles.filter((rel) => rel.endsWith('/skill.json') && rel.split('/').length === 2)
      .map((rel) => rel.split('/')[0] ?? '').filter((name) => bedrockOnly(join(skillDir, name, 'skill.json'))));
    for (const rel of skillFiles) {
      const [name, ...rest] = rel.split('/');
      if (name === undefined || rest.length === 0) { errors.push(`skills/${rel}: a skill is a directory, not a loose file`); continue; }
      if (internal.has(name)) { localSkills.add(name); continue; } // Bedrock's own runbooks never reach a client repo.
      const badName = !/^[a-z0-9][a-z0-9-]*$/.test(name) || name.startsWith(GLOBAL_PREFIX);
      if (badName) { errors.push(`skills/${name}: name must be kebab-case without the global- prefix`); continue; }
      const path = rest.join('/');
      if (!targets.length && path !== 'SKILL.md') continue;
      const file = content(readFileSync(join(skillDir, rel)));
      if (path === 'SKILL.md') { skills.set(`${GLOBAL_PREFIX}${name}`, file.sha); localSkills.add(name); }
      for (const t of targets) setFile(`${SKILL_ROOTS[t]}/${GLOBAL_PREFIX}${name}/${path}`, file);
    }
    for (const name of new Set(skillFiles.map((f) => f.split('/')[0] ?? ''))) {
      if (name !== '' && !localSkills.has(name)) errors.push(`skills/${name}: missing SKILL.md`);
    }
    const loose = (dir: string, root: string, wanted: boolean, acc: string[]): void => {
      if (!existsSync(join(src, dir))) return;
      for (const rel of listFiles(join(src, dir))) {
        if (rel.includes('/') || !/^[A-Za-z0-9._-]+$/.test(rel)) { errors.push(`${dir}/${rel}: must be a flat, plainly named file`); continue; }
        acc.push(`${GLOBAL_PREFIX}${rel}`);
        if (wanted) setFile(`${root}/${GLOBAL_PREFIX}${rel}`, content(readFileSync(join(src, dir, rel))));
      }
    };
    loose('hooks', HOOK_ROOT, o.harnessTargets.includes('claude'), hooks);
    loose('wrappers', WRAPPER_ROOT, true, wrappers);
    loose('workflows', WORKFLOW_ROOT, o.harnessTargets.includes('t3'), workflows);
  }
  if (o.harnessTargets.includes('t3')) {
    const manifest = {
      schema: MANIFEST_SCHEMA, kitVersion: o.kitVersion, precedence: [...o.layers].toReversed(), harnessTargets: o.harnessTargets,
      repoVisibility: visibility,
      adapters: ADAPTERS.filter((a) => adapters.includes(a.id))
        .map((a) => ({ id: a.id, upstream: a.upstream, license: a.license, cli: a.cli, artifacts: a.artifacts })),
      globalSkills: [...skills.entries()].toSorted(([a], [b]) => byCodeUnit(a, b)).map(([name, sha]) => ({ name, sha256: sha })),
      hooks: [...new Set(hooks)].toSorted(), wrappers: [...new Set(wrappers)].toSorted(),
      ...(workflows.length > 0 ? { workflows: [...new Set(workflows)].toSorted() } : {}),
    };
    files.set(T3_MANIFEST, content(Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`)));
  }
  for (const p of files.keys()) if (!isManagedPath(p)) errors.push(`${p}: kit would write outside its namespace`);
  return { files, errors };
}

interface Computed {
  readonly plan: AgentKitPlan; readonly target: string; readonly desired: Desired['files']; readonly nextLock: AgentKitLock; readonly prev: LockState
}

const sameOrder = <T extends string>(all: readonly T[], xs: readonly T[]): boolean =>
  new Set(xs).size === xs.length && xs.every((x, i) => i === 0 || all.indexOf(x) > all.indexOf(xs[i - 1] ?? x));

const preservedFiles = (target: string): string[] => CLIENT_ROOTS
  .filter((root) => existsSync(join(target, root)) && lstatSync(join(target, root)).isDirectory())
  .flatMap((root) => listFiles(join(target, root)).map((rel) => `${root}/${rel}`))
  .filter((p) => !isManagedPath(p) && !p.endsWith('.agent-kit-tmp')).toSorted();

function compute(o: SyncOptions): Computed {
  const errors: string[] = [];
  const target = resolve(o.targetDir);
  const version = STRICT_SEMVER.test(o.kitVersion) ? parseSemver(o.kitVersion) : undefined;
  if (version === undefined) errors.push(`kitVersion "${o.kitVersion}" is not strict semver`);
  if (!o.layers.includes('global') || !sameOrder(KIT_LAYERS, o.layers)) errors.push('layers must include global and keep the order global, client, slice');
  const targetsOk = o.harnessTargets.length > 0 && sameOrder(HARNESS_TARGETS, o.harnessTargets);
  if (!targetsOk) errors.push('harnessTargets must be a non-empty, ordered, de-duplicated list');
  const prev = readLockState(target);
  if (prev.kind === 'invalid') errors.push(`${LOCK_FILE} is invalid (${prev.error}); repair or remove it before syncing`);
  const prevLock = prev.kind === 'ok' ? prev.lock : null;
  const visibility = o.repoVisibility ?? prevLock?.repoVisibility ?? 'private';
  const adapters = o.enabledAdapters ?? prevLock?.enabledAdapters ?? [];
  for (const f of validateAdapterPolicy(visibility, adapters).findings) errors.push(`${f.code} ${f.subject}: ${f.message}`);
  const pinned = prevLock === null ? undefined : parseSemver(prevLock.kitVersion);
  if (version !== undefined && pinned !== undefined && compareSemver(version, pinned) < 0 && o.force !== true) {
    errors.push(`refusing to downgrade ${prevLock?.kitVersion ?? '?'} -> ${o.kitVersion} by sync; use rollback (or --force)`);
  }
  const source = resolve(o.globalSourceDir);
  const desired: Desired = existsSync(source) ? buildDesired(source, o, visibility, adapters) : { files: new Map(), errors: ['no global source dir'] };
  errors.push(...desired.errors);
  const prevFiles = prevLock?.files ?? {};
  for (const p of Object.keys(prevFiles)) if (!isManagedPath(p)) errors.push(`${LOCK_FILE} pins "${p}", which the kit does not own; refusing to touch it`);
  const added: string[] = [], updated: string[] = [], unchanged: string[] = [], removed: string[] = [], localConflict: Conflict[] = [];
  const hashes = new Map<string, string>();
  for (const [p, { sha: want }] of [...desired.files.entries()].toSorted(([a], [b]) => byCodeUnit(a, b))) {
    hashes.set(p, want);
    const abs = join(target, p);
    const pinnedSha = prevFiles[p];
    const onDisk = fileSha(abs);
    if (onDisk === null && existsSync(abs)) errors.push(`${p}: non-regular collision (directory or symlink) on managed path; remove manually before syncing`);
    else if (onDisk === null && pinnedSha !== undefined && o.protectMissing === true) errors.push(`MANAGED_MISSING ${p}: --protect-missing blocks repair`);
    else if (onDisk === null) added.push(p);
    else if (onDisk === want) unchanged.push(p);
    else if (onDisk !== pinnedSha) localConflict.push({ path: p, reason: pinnedSha === undefined ? 'unmanaged-collision' : 'hand-edited' });
    else updated.push(p);
  }
  for (const [p, pinnedSha] of Object.entries(prevFiles).toSorted(([a], [b]) => byCodeUnit(a, b))) {
    if (desired.files.has(p) || !isManagedPath(p)) continue;
    const onDisk = fileSha(join(target, p));
    if (onDisk === null) continue;
    if (onDisk === pinnedSha) removed.push(p);
    else localConflict.push({ path: p, reason: 'hand-edited' });
  }
  // A same-version re-sync is a repair: it keeps pointing back at the version before, so rollback still means "undo the upgrade".
  const back = prevLock === null ? undefined : prevLock.kitVersion === o.kitVersion ? prevLock.previousVersion : prevLock.kitVersion;
  const nextLock: AgentKitLock = {
    schema: LOCK_SCHEMA, kitVersion: o.kitVersion, ref: refOf(hashes),
    ...(back === undefined ? {} : { previousVersion: back }),
    layers: [...o.layers], harnessTargets: [...o.harnessTargets], repoVisibility: visibility, enabledAdapters: [...adapters],
    files: Object.fromEntries(hashes),
  };
  const plan: AgentKitPlan = {
    ok: errors.length === 0 && (localConflict.length === 0 || o.force === true),
    kitVersion: o.kitVersion, previousVersion: prevLock?.kitVersion ?? null,
    added, updated, unchanged, removed, localConflict, preservedClientFiles: preservedFiles(target), errors,
  };
  return { plan, target, desired: desired.files, nextLock, prev };
}

/** Read-only: what a sync would do. Writes nothing, not even the snapshot directory. */
export const diffAgentKit = (o: SyncOptions): AgentKitPlan => compute(o).plan;

function snapshotName(v: string | null): string {
  const name = v ?? 'none';
  if (!SAFE_SNAP_NAME.test(name) || name.includes('..')) throw new Error(`agent-kit: unsafe snapshot name "${name}"`);
  return name;
}

/** Copies every path the sync is about to touch (bytes or absence) and the current lock into a fresh verified snapshot directory. */
function writeSnapshot(c: Computed, targetReal: string, touched: readonly string[]): string {
  const rel = `${SNAPSHOT_ROOT}/${snapshotName(c.plan.previousVersion)}`;
  assertCleanRelPath(c.target, targetReal, SNAPSHOT_ROOT);
  const finalDir = assertCleanRelPath(c.target, targetReal, rel);
  mkdirSync(join(c.target, SNAPSHOT_ROOT), { recursive: true });
  assertCleanRelPath(c.target, targetReal, SNAPSHOT_ROOT);
  const stage = assertCleanRelPath(c.target, targetReal, `${SNAPSHOT_ROOT}/.staging-${randomBytes(8).toString('hex')}`);
  mkdirSync(join(stage, 'files'), { recursive: true });
  const files: Record<string, string | null> = {};
  for (const p of touched) {
    const file = readRegular(assertCleanRelPath(c.target, targetReal, p));
    files[p] = file?.sha ?? null;
    if (!file) continue;
    const copy = join(stage, 'files', p);
    mkdirSync(dirname(copy), { recursive: true });
    writeFileSync(copy, file.bytes, { flag: 'wx' });
  }
  if (c.prev.kind === 'ok') writeFileSync(join(stage, LOCK_FILE), c.prev.bytes, { flag: 'wx' });
  const { previousVersion: fromVersion, kitVersion: toVersion } = c.plan;
  const meta = { schema: SNAPSHOT_SCHEMA, fromVersion, toVersion, toRef: c.nextLock.ref, hasLock: c.prev.kind === 'ok', files };
  writeFileSync(join(stage, 'snapshot.json'), `${JSON.stringify(meta, null, 2)}\n`, { flag: 'wx' });
  safeAtomicWrite(c.target, targetReal, `${SNAPSHOT_ROOT}/.gitignore`, Buffer.from('*\n'), 0o644);
  if (existsSync(finalDir)) { assertCleanRelPath(c.target, targetReal, rel); rmSync(finalDir, { recursive: true, force: true }); }
  renameSync(stage, finalDir);
  return rel;
}

/** Applies the plan. Refuses (writes nothing) on any error, symlink alias, or local conflict unless `force`. */
export function syncAgentKit(o: SyncOptions): SyncResult {
  const c = compute(o);
  if (!c.plan.ok) return { ...c.plan, applied: false, snapshotDir: null };
  const conflicts = c.plan.localConflict.map((x) => x.path);
  const writes = [...c.plan.added, ...c.plan.updated, ...conflicts.filter((p) => c.desired.has(p))];
  const deletes = [...c.plan.removed, ...conflicts.filter((p) => !c.desired.has(p))];
  const lockText = renderLock(c.nextLock);
  const lockChanged = c.prev.kind !== 'ok' || c.prev.bytes.toString('utf8') !== lockText;
  if (writes.length === 0 && deletes.length === 0 && !lockChanged) return { ...c.plan, applied: true, snapshotDir: null };
  const targetReal = realpathSync(c.target);
  try {
    assertCleanRelPath(c.target, targetReal, LOCK_FILE);
    assertCleanRelPath(c.target, targetReal, SNAPSHOT_ROOT);
    for (const p of [...writes, ...deletes]) assertCleanRelPath(c.target, targetReal, p);
  } catch (e) { return { ...c.plan, ok: false, errors: [...c.plan.errors, e instanceof Error ? e.message : String(e)], applied: false, snapshotDir: null }; }
  const snapshotDir = writeSnapshot(c, targetReal, [...writes, ...deletes].toSorted());
  for (const p of writes) safeAtomicWrite(c.target, targetReal, p, c.desired.get(p)?.bytes ?? Buffer.alloc(0), modeFor(p));
  for (const p of deletes) { rmSync(assertCleanRelPath(c.target, targetReal, p), { force: true }); pruneEmpty(c.target, p); }
  safeAtomicWrite(c.target, targetReal, LOCK_FILE, Buffer.from(lockText), 0o644);
  return { ...c.plan, applied: true, snapshotDir };
}

/** Restores the snapshot the current lock points back to. Verifies symlink-free ownership, policy and generation binding. */
export function rollbackAgentKit(targetDir: string, opts: { readonly force?: boolean } = {}): RollbackResult {
  const target = resolve(targetDir);
  const fail = (...errors: string[]): RollbackResult => ({ ok: false, restoredVersion: null, restored: [], deleted: [], errors });
  const state = readLockState(target);
  if (state.kind !== 'ok') return fail(state.kind === 'none' ? `no ${LOCK_FILE}: nothing to roll back` : `${LOCK_FILE} is invalid (${state.error})`);
  const lock = state.lock;
  const targetReal = realpathSync(target);
  let snapRel: string, metaPath: string, savedLock: string;
  try {
    snapRel = `${SNAPSHOT_ROOT}/${snapshotName(lock.previousVersion ?? null)}`;
    metaPath = assertCleanRelPath(target, targetReal, `${snapRel}/snapshot.json`);
    savedLock = assertCleanRelPath(target, targetReal, `${snapRel}/${LOCK_FILE}`);
  } catch (e) { return fail(e instanceof Error ? e.message : String(e)); }
  if (!existsSync(metaPath)) return fail(`no snapshot for ${lock.previousVersion ?? 'the pre-kit state'} under ${SNAPSHOT_ROOT}`);
  const meta = parseStrictJson(readFileSync(metaPath, 'utf8'));
  if (!meta.ok || !isRecord(meta.value) || meta.value['schema'] !== SNAPSHOT_SCHEMA || !isRecord(meta.value['files'])) return fail('snapshot.json is invalid');
  if (meta.value['toVersion'] !== lock.kitVersion || (meta.value['toRef'] !== undefined && meta.value['toRef'] !== lock.ref)) {
    return fail('snapshot generation does not match current lock');
  }
  const hasLock = meta.value['hasLock'] === true;
  const snap = meta.value['files'];
  const errors: string[] = [], writes: string[] = [], deletes: string[] = [];
  for (const p of Object.keys(snap).toSorted()) {
    if (!isManagedPath(p)) errors.push(`snapshot names "${p}", which the kit does not own`);
    else if (snap[p] === null) deletes.push(p);
    else if (typeof snap[p] === 'string') writes.push(p);
    else errors.push(`snapshot entry ${p} is malformed`);
  }
  const prevLockBytes = hasLock && existsSync(savedLock) ? readFileSync(savedLock) : null;
  const prevLockState = prevLockBytes === null ? null : readLockBytes(prevLockBytes);
  if (hasLock && (prevLockState === null || prevLockState.kind !== 'ok')) errors.push('snapshot lock is missing or invalid');
  const was = prevLockState?.kind === 'ok' ? prevLockState.lock : null;
  const restoredPolicy = was === null ? [] : validateAdapterPolicy(was.repoVisibility, was.enabledAdapters).findings;
  for (const f of restoredPolicy) errors.push(`restored lock violates policy: ${f.code} ${f.subject}: ${f.message}`);
  for (const p of new Set([...Object.keys(lock.files), ...deletes])) {
    if (!isManagedPath(p)) { errors.push(`${LOCK_FILE} pins "${p}", which the kit does not own`); continue; }
    if (opts.force === true) continue;
    const onDisk = fileSha(join(target, p));
    if (onDisk === null || onDisk === lock.files[p]) continue;
    errors.push(lock.files[p] === undefined ? `${p} does not match current lock; refusing to delete untracked bytes without --force`
      : `${p} was hand-edited since the sync; rollback refuses without --force`);
  }
  if (errors.length > 0) return fail(...errors);
  const staged: { readonly tmp: string; readonly dest: string }[] = [];
  try {
    for (const p of [LOCK_FILE, ...writes, ...deletes]) assertCleanRelPath(target, targetReal, p);
    for (const p of writes) {
      const file = readRegular(assertCleanRelPath(target, targetReal, `${snapRel}/files/${p}`));
      if (!file || file.sha !== snap[p]) throw new Error(`snapshot copy of ${p} is corrupt`);
      const dest = assertCleanRelPath(target, targetReal, p);
      let parent = dirname(dest);
      while (parent !== target && !existsSync(parent)) parent = dirname(parent);
      const tmp = join(parent, `.agent-kit-rb-${randomBytes(8).toString('hex')}`);
      writeFileSync(tmp, file.bytes, { mode: modeFor(p), flag: 'wx' });
      staged.push({ tmp, dest });
      chmodSync(tmp, modeFor(p));
    }
    for (const p of writes) {
      mkdirSync(dirname(assertCleanRelPath(target, targetReal, p)), { recursive: true });
      assertCleanRelPath(target, targetReal, p);
    }
    for (const s of staged) renameSync(s.tmp, s.dest);
  } catch (e) { for (const s of staged) rmSync(s.tmp, { force: true }); return fail(e instanceof Error ? e.message : String(e)); }
  const deleted: string[] = [];
  for (const p of deletes.filter((d) => existsSync(join(target, d)))) { rmSync(join(target, p), { force: true }); pruneEmpty(target, p); deleted.push(p); }
  if (prevLockBytes === null) rmSync(join(target, LOCK_FILE), { force: true });
  else safeAtomicWrite(target, targetReal, LOCK_FILE, prevLockBytes, 0o644);
  const bad = writes.filter((p) => fileSha(join(target, p)) !== snap[p]);
  if (bad.length > 0) return { ok: false, restoredVersion: null, restored: writes, deleted, errors: bad.map((p) => `${p} did not restore byte for byte`) };
  return { ok: true, restoredVersion: lock.previousVersion ?? null, restored: writes, deleted, errors: [] };
}

/** maxMinorBehind: most minors a lock may trail upstream (default 1). */
export interface DoctorOptions { readonly maxMinorBehind?: number }

/** Fails closed on anything that makes the installed kit untrustworthy. Read-only. */
export function doctorAgentKit(targetDir: string, upstreamVersion: string, opts: DoctorOptions = {}): GateReport {
  const target = resolve(targetDir);
  const findings: Finding[] = [];
  const state = readLockState(target);
  if (state.kind === 'none') return report(GATE, [finding(GATE, 'LOCK_MISSING', 'hard', LOCK_FILE, 'no lock: run sync')], { files: 0 });
  if (state.raw === null) return report(GATE, [finding(GATE, 'LOCK_INVALID', 'hard', LOCK_FILE, state.kind === 'invalid' ? state.error : '')], { files: 0 });
  const drift = checkDrift(state.raw, { version: upstreamVersion, ref: '', graduated: [] }, { maxMinorBehind: opts.maxMinorBehind ?? 1 });
  for (const f of drift.findings) findings.push(finding(GATE, f.code, f.severity, f.subject.replace(/^kit\.lock/, LOCK_FILE), f.message));
  if (state.kind === 'invalid') return report(GATE, [...findings, finding(GATE, 'LOCK_INVALID', 'hard', LOCK_FILE, state.error)], { files: 0 });
  const lock = state.lock;
  const add = (code: string, at: string, message: string): void => { findings.push(finding(GATE, code, 'hard', at, message)); };
  if (lock.ref !== refOf(new Map(Object.entries(lock.files)))) add('LOCK_REF_MISMATCH', LOCK_FILE, 'lock ref digest does not match files map (tampered lock)');
  for (const [p, sha] of Object.entries(lock.files).toSorted(([a], [b]) => byCodeUnit(a, b))) {
    const onDisk = isManagedPath(p) ? fileSha(join(target, p)) : '';
    if (!isPortableRel(p)) add('LOCK_ABSOLUTE_PATH', `${LOCK_FILE}:files`, 'machine-specific or escaping path; a lock must be portable');
    else if (!isManagedPath(p)) add('LOCK_FOREIGN_PATH', p, 'lock pins a path outside the global namespace');
    else if (onDisk === null) add('MANAGED_MISSING', p, 'managed file is missing: re-run sync');
    else if (onDisk !== sha) add('MANAGED_TAMPERED', p, 'sha256 differs from the lock: hand edit or tamper');
  }
  if (!lock.layers.includes('global') || !sameOrder(KIT_LAYERS, lock.layers)) add('LOCK_BAD_LAYERS', LOCK_FILE, 'layers out of order');
  const policy = validateAdapterPolicy(lock.repoVisibility, lock.enabledAdapters).findings;
  for (const f of policy) findings.push(finding(GATE, f.code, f.severity, f.subject, f.message));
  return report(GATE, findings, { files: Object.keys(lock.files).length });
}
