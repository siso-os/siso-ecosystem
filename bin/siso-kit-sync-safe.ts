#!/usr/bin/env node
// siso-kit-sync-safe: a kit upgrade that can never break a client repo (any stamped repo). It wraps the kit's own
// `siso-kit.ts sync` in four rules:
//   1. DRY-RUN BY DEFAULT. The sync runs in a throwaway copy of the working tree; the exact diff and the new rules are printed
//      and the repo is not touched (0 bytes, 0 mtimes). --apply REFUSES main / master / the remote default branch / a detached
//      HEAD: an upgrade lands as a PR from a branch. (--allow-branch is the explicit override, for tests and one-off repos.)
//   2. SHRINK-ONLY BASELINE RATCHET. A rule the upgrade newly introduces (kit.rules.json) has its EXISTING hits recorded in
//      .siso/sync-baseline.json, so the client's build stays green while any NEW hit fails at once. `shrink` may only remove
//      entries; nothing but a sync of a brand-new rule can add one. The baseline must be committable: if git ignores it, refuse.
//   3. KIT-OWNED AND REPO-OWNED NEVER MIX. Files listed in kit.lock are the kit's; gates.local.json (and the baseline, and any
//      --repo-owned path) are the repo's. A kit that claims or writes a repo-owned file aborts with exit 1 BEFORE anything is
//      touched, as does a kit that writes a file kit.lock does not list.
//   4. ATOMIC BACKUP, AUTOMATIC ROLLBACK. Every managed file + kit.lock is copied to .siso/sync-backup first (with a journal); the
//      sync is applied; the baseline ratchet and --verify-cmd (doctor + tier-1 verify) must pass; if either fails, every file and
//      kit.lock is restored byte for byte (files the sync created are removed) and the exit code is 1. A crash mid-apply leaves
//      the journal; `recover` restores from it.
//   siso-kit-sync-safe.ts <repo> [--apply --verify-cmd "<cmd>"] [--allow-branch] [--kit <bedrock dir>] [--repo-owned a,b] [--rules kit.rules.json] [--json]
//   siso-kit-sync-safe.ts check|shrink|recover <repo>
// Kit contract: `<kit>/bin/siso-kit.ts sync <dir>` rewrites the kit-owned files and kit.lock (a JSON object with a `files` map of
// path -> sha256); optional kit.rules.json (kit-owned) lists the lint rules: { rules: [{ id, pattern, flags?, include?, message? }] }.
// Zero dependencies: node:* only. Exit 0 ok, 1 refused / collision / rolled back, 2 usage.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmdirSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { isRecord, readJsonFile, writeFileWhole } from '../packages/contract/contract.api.ts';

export const LOCK = 'kit.lock';
export const RULES_FILE = 'kit.rules.json';
export const BASELINE = '.siso/sync-baseline.json';
export const BASELINE_SCHEMA = 'siso.sync-baseline/1';
export const BACKUP_DIR = '.siso/sync-backup';
export const DEFAULT_REPO_OWNED: readonly string[] = ['gates.local.json', BASELINE];
export const PROTECTED_BRANCHES: readonly string[] = ['main', 'master'];

const sha256 = (b: string | Buffer): string => createHash('sha256').update(b).digest('hex');
const git = (cwd: string, ...args: string[]): { code: number; out: string } => { const r = spawnSync('git', args, { cwd, encoding: 'utf8' }); return { code: r.status ?? -1, out: `${r.stdout}${r.stderr}`.trim() }; };

// ---- the repo's files, rules and hits -----------------------------------------------------------------------------------------
export interface Rule { readonly id: string; readonly pattern: string; readonly flags?: string; readonly include?: readonly string[]; readonly message?: string }
export interface Hit { readonly rule: string; readonly file: string; readonly line: number; readonly key: string }

/** git's view: tracked plus untracked-not-ignored. */
export function listTree(repo: string): string[] {
  const r = spawnSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: repo, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`siso-kit-sync-safe: ${repo} is not a git repository (${r.stderr.trim()})`);
  return r.stdout.split('\0').filter((f) => f !== '' && existsSync(join(repo, f))).toSorted();
}

/** Every file under dir, relative, `.git` excluded: how the sandbox is read back. */
function walk(dir: string, rel = ''): string[] {
  const out: string[] = [];
  for (const e of readdirSync(join(dir, rel), { withFileTypes: true })) {
    const r = rel === '' ? e.name : `${rel}/${e.name}`;
    if (e.name === '.git') continue;
    if (e.isDirectory()) out.push(...walk(dir, r)); else out.push(r);
  }
  return out.toSorted();
}

/** A small glob: `**` crosses directories, `*` and `?` do not. */
const globRe = (g: string): RegExp => {
  let re = '';
  for (let i = 0; i < g.length; i++) {
    const c = g.charAt(i);
    if (c === '*' && g.charAt(i + 1) === '*') {
      if (g.charAt(i + 2) === '/') { re += '(?:.*/)?'; i += 2; } else { re += '.*'; i += 1; }
    } else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
};

export function loadRules(dir: string, rulesFile = RULES_FILE): Rule[] {
  const p = join(dir, rulesFile);
  if (!existsSync(p)) return [];
  const j = readJsonFile(p);
  const rules: unknown = isRecord(j) ? j['rules'] : undefined;
  if (!Array.isArray(rules)) throw new Error(`siso-kit-sync-safe: ${rulesFile} must be { "rules": [...] }`);
  const out: Rule[] = [];
  for (const r of rules as readonly unknown[]) {
    const x: Record<string, unknown> = isRecord(r) ? r : {};
    if (typeof x['id'] !== 'string' || typeof x['pattern'] !== 'string') throw new Error(`siso-kit-sync-safe: ${rulesFile}: every rule needs a string id and pattern`);
    const flags = typeof x['flags'] === 'string' ? x['flags'] : undefined;
    const valid = new RegExp(x['pattern'], flags ?? '');
    if (valid.source === '') throw new Error(`siso-kit-sync-safe: ${rulesFile}: rule ${x['id']} has an empty pattern`);
    const inc: unknown = x['include'];
    if (inc !== undefined && !isStrings(inc)) throw new Error(`siso-kit-sync-safe: ${rulesFile}: rule ${x['id']} include must be an array of globs`);
    const include = inc;
    const message = typeof x['message'] === 'string' ? x['message'] : undefined;
    out.push({ id: x['id'], pattern: x['pattern'], ...(flags === undefined ? {} : { flags }), ...(include === undefined ? {} : { include }), ...(message === undefined ? {} : { message }) });
  }
  return out;
}

const MAX_SCAN_BYTES = 256 * 1024;
/** The default scanner: a regex rule over the repo's own (non-kit-owned) text files. A hit's key survives line shifts. */
export function scanRepo(root: string, files: readonly string[], rules: readonly Rule[], skip: ReadonlySet<string>): Hit[] {
  const hits: Hit[] = [];
  const compiled = rules.map((r) => ({ r, re: new RegExp(r.pattern, r.flags ?? ''), inc: (r.include ?? ['**']).map(globRe) }));
  for (const f of files) {
    if (skip.has(f) || f.startsWith('.siso/') || f.startsWith('node_modules/') || f === LOCK || f === RULES_FILE) continue;
    const p = join(root, f);
    if (statSync(p).size > MAX_SCAN_BYTES) continue;
    const buf = readFileSync(p);
    if (buf.includes(0)) continue;
    const lines = buf.toString('utf8').split('\n');
    for (const { r, re, inc } of compiled) {
      if (!inc.some((g) => g.test(f))) continue;
      for (const [i, l] of lines.entries()) if (re.test(l)) hits.push({ rule: r.id, file: f, line: i + 1, key: `${r.id}|${f}|${sha256(l.trim()).slice(0, 10)}` });
    }
  }
  return hits;
}

// ---- the baseline ratchet ------------------------------------------------------------------------------------------------------
export interface Baseline { readonly rules: string[]; readonly entries: string[] }
/** The baseline governs only the rules it names (the ones a sync introduced); every other rule is the client's own business. */
export const readBaseline = (repo: string): Baseline => {
  const p = join(repo, BASELINE);
  if (!existsSync(p)) return { rules: [], entries: [] };
  const j = readJsonFile(p);
  const rules: unknown = isRecord(j) ? j['rules'] : undefined;
  const entries: unknown = isRecord(j) ? j['entries'] : undefined;
  if (!isRecord(j) || j['schema'] !== BASELINE_SCHEMA || !isStrings(rules) || !isStrings(entries)) throw new Error(`siso-kit-sync-safe: ${BASELINE} is not a ${BASELINE_SCHEMA} file`);
  return { rules, entries };
};
export const writeBaseline = (repo: string, b: Baseline): void => {
  mkdirSync(join(repo, '.siso'), { recursive: true });
  writeFileSync(join(repo, BASELINE), `${JSON.stringify({ schema: BASELINE_SCHEMA, rules: [...new Set(b.rules)].toSorted(), entries: b.entries.toSorted() }, null, 2)}\n`);
};

export interface RatchetResult { readonly violations: Hit[]; readonly stale: string[]; readonly tolerated: number }
/** A hit is tolerated while the baseline still holds a matching entry (a multiset: two identical lines need two entries). */
export function ratchet(hits: readonly Hit[], baseline: readonly string[]): RatchetResult {
  const left = new Map<string, number>();
  for (const e of baseline) left.set(e, (left.get(e) ?? 0) + 1);
  const violations: Hit[] = [];
  let tolerated = 0;
  for (const h of hits) {
    const n = left.get(h.key) ?? 0;
    if (n > 0) { left.set(h.key, n - 1); tolerated++; } else violations.push(h);
  }
  return { violations, stale: [...left.entries()].flatMap(([k, n]) => Array.from({ length: n }, () => k)).toSorted(), tolerated };
}

/** Baseline entries that still hit: a rewrite can drop entries, never add one. */
export const shrunk = (hits: readonly Hit[], baseline: readonly string[]): string[] => {
  const live = new Map<string, number>();
  for (const h of hits) live.set(h.key, (live.get(h.key) ?? 0) + 1);
  const out: string[] = [];
  for (const e of baseline.toSorted()) { const n = live.get(e) ?? 0; if (n > 0) { live.set(e, n - 1); out.push(e); } }
  return out;
};

// ---- kit.lock ---------------------------------------------------------------------------------------------------------------------
export function lockedFiles(dir: string): Record<string, string> | null {
  const p = join(dir, LOCK);
  if (!existsSync(p)) return null;
  const j = readJsonFile(p);
  const files: unknown = isRecord(j) ? j['files'] : undefined;
  if (!isRecord(files)) throw new Error(`siso-kit-sync-safe: ${LOCK} has no "files" map`);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(files)) {
    if (typeof v !== 'string') throw new Error(`siso-kit-sync-safe: ${LOCK} files["${k}"] is not a sha256 string`);
    out[k] = v;
  }
  return out;
}

// ---- diff -------------------------------------------------------------------------------------------------------------------------
const MAX_DIFF_LINES = 2500;
/** A unified diff (3 lines of context) of two texts; huge files are summarized instead of diffed. */
export function unifiedDiff(path: string, before: string | null, after: string | null): string {
  const lines = (t: string | null): string[] => (t === null || t === '' ? [] : t.endsWith('\n') ? t.slice(0, -1).split('\n') : t.split('\n'));
  const a = lines(before);
  const b = lines(after);
  const head = `--- ${before === null ? '/dev/null' : `a/${path}`}\n+++ ${after === null ? '/dev/null' : `b/${path}`}`;
  if (a.length > MAX_DIFF_LINES || b.length > MAX_DIFF_LINES) return `${head}\n@@ file too large to diff line by line: ${a.length} -> ${b.length} lines @@`;
  const dp: number[][] = Array.from({ length: a.length + 1 }, () => Array.from({ length: b.length + 1 }, () => 0));
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) (dp[i] as number[])[j] = a[i] === b[j] ? ((dp[i + 1] as number[])[j + 1] as number) + 1 : Math.max((dp[i + 1] as number[])[j] as number, (dp[i] as number[])[j + 1] as number);
  type Op = { t: ' ' | '-' | '+'; s: string };
  const ops: Op[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) { ops.push({ t: ' ', s: a[i] as string }); i++; j++; } else if (j < b.length && (i === a.length || ((dp[i] as number[])[j + 1] as number) > ((dp[i + 1] as number[])[j] as number))) { ops.push({ t: '+', s: b[j] as string }); j++; } else { ops.push({ t: '-', s: a[i] as string }); i++; }
  }
  const changed = ops.flatMap((o, k) => (o.t === ' ' ? [] : [k]));
  if (changed.length === 0) return `${head}\n(no line changes)`;
  const hunks: string[] = [];
  let k = 0;
  while (k < changed.length) {
    let start = Math.max(0, (changed[k] as number) - 3);
    let end = Math.min(ops.length, (changed[k] as number) + 4);
    while (k + 1 < changed.length && (changed[k + 1] as number) - 3 <= end) { k++; end = Math.min(ops.length, (changed[k] as number) + 4); }
    k++;
    start = Math.max(0, start);
    const slice = ops.slice(start, end);
    const aStart = ops.slice(0, start).filter((o) => o.t !== '+').length + 1;
    const bStart = ops.slice(0, start).filter((o) => o.t !== '-').length + 1;
    hunks.push(`@@ -${aStart},${slice.filter((o) => o.t !== '+').length} +${bStart},${slice.filter((o) => o.t !== '-').length} @@\n${slice.map((o) => `${o.t}${o.s}`).join('\n')}`);
  }
  return `${head}\n${hunks.join('\n')}`;
}

// ---- the plan: run the kit's sync in a throwaway copy ---------------------------------------------------------------------------
export type RunSync = (dir: string, kit: string) => { code: number; out: string };
export const defaultRunSync: RunSync = (dir, kit) => {
  const env = { ...process.env, SISO_BEDROCK: resolve(kit), SISO_KIT_NO_LOCAL_LOCATOR: '1' };
  const r = spawnSync(process.execPath, [join(resolve(kit), 'bin/siso-kit.ts'), 'sync', dir], { encoding: 'utf8', env });
  return { code: r.status ?? -1, out: `${r.stdout}${r.stderr}`.trim() };
};

export interface Options {
  readonly kit: string;
  readonly repoOwned?: readonly string[];
  readonly rulesFile?: string;
  readonly runSync?: RunSync;
  readonly allowBranch?: boolean;
}
export interface Change { readonly path: string; readonly kind: 'added' | 'modified' | 'deleted'; readonly diff: string }
export interface RuleReport { readonly rule: Rule; readonly existingHits: number }
export interface Plan {
  readonly ok: boolean;
  readonly errors: string[];
  readonly changes: Change[];
  readonly managed: string[];
  readonly newRules: RuleReport[];
  readonly baselineEntries: string[];
  readonly syncOutput: string;
  /** The sandbox the sync ran in: apply copies from it; always call dispose(). */
  readonly sandbox: string;
  dispose(): void;
}

export function planSync(repo: string, o: Options): Plan {
  const made: string[] = [];
  try { return planInner(repo, o, made); } catch (e) { for (const d of made) rmSync(d, { recursive: true, force: true }); throw e; }
}

function planInner(repo: string, o: Options, made: string[]): Plan {
  const repoOwned = [...new Set([...DEFAULT_REPO_OWNED, ...(o.repoOwned ?? [])])];
  const rulesFile = o.rulesFile ?? RULES_FILE;
  const errors: string[] = [];
  const tree = listTree(repo);
  const sandbox = mkdtempSync(join(tmpdir(), 'siso-sync-plan-'));
  made.push(sandbox);
  const dispose = (): void => rmSync(sandbox, { recursive: true, force: true });
  const before = lockedFiles(repo);
  if (before === null) throw new Error(`siso-kit-sync-safe: ${repo} has no ${LOCK}: stamp it with siso-kit init first`);
  for (const f of tree) { mkdirSync(dirname(join(sandbox, f)), { recursive: true }); cpSync(join(repo, f), join(sandbox, f), { preserveTimestamps: true }); }
  const rulesBefore = loadRules(repo, rulesFile);
  const ran = (o.runSync ?? defaultRunSync)(sandbox, o.kit);
  if (ran.code !== 0) errors.push(`the kit's sync exited ${ran.code}${ran.out === '' ? '' : `:\n${ran.out}`}`);
  let after: Record<string, string> | null = null;
  try { after = lockedFiles(sandbox); } catch (e) { errors.push(String(e instanceof Error ? e.message : e)); }
  const managed = [...new Set([...Object.keys(before), ...Object.keys(after ?? {}), LOCK])].toSorted();

  // changes: the sandbox against the repo, over the union of both file sets (ignoring machine-local locator cache)
  const LOCAL_IGNORED = new Set(['.siso/kit-root.local']);
  const sandboxFiles = walk(sandbox).filter((p) => !LOCAL_IGNORED.has(p));
  const changes: Change[] = [];
  for (const p of [...new Set([...tree, ...sandboxFiles])].toSorted()) {
    if (LOCAL_IGNORED.has(p)) continue;
    const was = tree.includes(p) ? readFileSync(join(repo, p)) : null;
    const now = existsSync(join(sandbox, p)) ? readFileSync(join(sandbox, p)) : null;
    if (was !== null && now !== null && was.equals(now)) continue;
    const text = (b: Buffer | null): string | null => (b === null ? null : b.includes(0) ? '(binary file)' : b.toString('utf8'));
    changes.push({ path: p, kind: was === null ? 'added' : now === null ? 'deleted' : 'modified', diff: unifiedDiff(p, text(was), text(now)) });
  }

  // rule 3: kit-owned and repo-owned never mix
  const owned = (p: string, who: readonly string[]): boolean => who.some((r) => p === r || p.startsWith(`${r.replace(/\/$/, '')}/`));
  for (const p of managed) if (owned(p, repoOwned)) errors.push(`COLLISION: ${p} is repo-owned but the kit claims it in ${LOCK}; the kit must not own it`);
  for (const c of changes) if (owned(c.path, repoOwned)) errors.push(`COLLISION: the kit's sync would ${c.kind === 'added' ? 'create' : c.kind === 'deleted' ? 'delete' : 'rewrite'} repo-owned ${c.path}`);
  for (const c of changes) if (!managed.includes(c.path) && !owned(c.path, repoOwned)) errors.push(`UNLISTED: the kit's sync would ${c.kind === 'added' ? 'create' : c.kind === 'deleted' ? 'delete' : 'rewrite'} ${c.path}, which ${LOCK} does not list: kit writes must be kit-owned`);

  // rule 2: new rules and their existing hits
  const rulesAfter = (() => { try { return loadRules(sandbox, rulesFile); } catch (e) { errors.push(String(e instanceof Error ? e.message : e)); return [] as Rule[]; } })();
  const known = new Set(rulesBefore.map((r) => r.id));
  const fresh = rulesAfter.filter((r) => !known.has(r.id));
  const skip = new Set(managed);
  const hits = fresh.length === 0 ? [] : scanRepo(sandbox, sandboxFiles, fresh, skip);
  const newRules = fresh.map((rule) => ({ rule, existingHits: hits.filter((h) => h.rule === rule.id).length }));
  // judged on the .gitignore the sync leaves behind: a kit upgrade that itself un-ignores the baseline is the documented fix
  if (fresh.length > 0 && baselineIgnored(sandbox)) errors.push(`BASELINE IGNORED: git ignores ${BASELINE}, so the ratchet would not be committed and CI would fail on every existing hit. Use ".siso/*" and "!${BASELINE}" in .gitignore, then retry`);
  return { ok: errors.length === 0, errors, changes, managed, newRules, baselineEntries: hits.map((h) => h.key), syncOutput: ran.out, sandbox, dispose };
}

export function formatPlan(plan: Plan, repo: string, apply: boolean): string {
  const out: string[] = [];
  out.push(`siso-kit-sync-safe: ${apply ? 'APPLY' : 'DRY RUN (nothing was written)'} for ${repo}`);
  if (plan.errors.length > 0) out.push('', ...plan.errors.map((e) => `ERROR ${e}`));
  out.push('', `${plan.changes.length} file change(s):`);
  for (const c of plan.changes) out.push(`  ${c.kind.padEnd(8)} ${c.path}`);
  for (const c of plan.changes) out.push('', c.diff);
  out.push('', plan.newRules.length === 0 ? 'no new rules' : `${plan.newRules.length} new rule(s):`);
  for (const r of plan.newRules) out.push(`  + ${r.rule.id}: ${r.rule.message ?? r.rule.pattern}  [${r.existingHits} existing hit(s) would be baselined in ${BASELINE}; any NEW hit fails immediately]`);
  if (!apply && plan.ok) out.push('', 'rerun with --apply --verify-cmd "<doctor + verify>" on a PR branch to apply.');
  return `${out.join('\n')}\n`;
}

// ---- the journal: backup, restore ---------------------------------------------------------------------------------------------------
interface JournalEntry { readonly path: string; readonly existed: boolean; readonly sha256: string | null; readonly mode: number | null }
interface Journal { readonly schema: 'siso.sync-journal/1'; readonly entries: JournalEntry[]; readonly createdDirs: string[] }

/**
 * Would git ignore the baseline in this tree? The sandbox is a plain copy, so it gets a throwaway git dir to ask (walk() skips
 * .git, so the plan never sees it). Fails closed: anything but git's "not ignored" (exit 1) counts as ignored.
 */
function baselineIgnored(tree: string): boolean {
  if (!existsSync(join(tree, '.git')) && git(tree, 'init', '-q').code !== 0) return true;
  return git(tree, 'check-ignore', '-q', '--no-index', BASELINE).code !== 1;
}
const isStrings = (x: unknown): x is string[] => Array.isArray(x) && x.every((e) => typeof e === 'string');
const isJournal = (x: unknown): x is Journal => isRecord(x) && x['schema'] === 'siso.sync-journal/1' && isStrings(x['createdDirs'])
  && Array.isArray(x['entries']) && x['entries'].every((e: unknown) => isRecord(e) && typeof e['path'] === 'string' && typeof e['existed'] === 'boolean'
    && (e['sha256'] === null || typeof e['sha256'] === 'string') && (e['mode'] === null || typeof e['mode'] === 'number'));
/** rmdir that leaves a non-empty or already-missing directory alone; any other failure (permissions, I/O) is raised. */
function rmdirIfEmpty(dir: string): void {
  try { rmdirSync(dir); } catch (e) {
    const code = e instanceof Error && 'code' in e ? e.code : undefined;
    if (code !== 'ENOTEMPTY' && code !== 'EEXIST' && code !== 'ENOENT') throw e;
  }
}

function ancestors(p: string): string[] { const out: string[] = []; for (let d = dirname(p); d !== '.' && d !== '/'; d = dirname(d)) out.push(d); return out; }

/** Snapshot every path the sync could touch (existing ones are copied byte for byte) before anything is written. */
export function takeBackup(repo: string, paths: readonly string[]): void {
  const root = join(repo, BACKUP_DIR);
  if (existsSync(root)) throw new Error(`siso-kit-sync-safe: ${BACKUP_DIR} already exists: a previous apply was interrupted. Run \`siso-kit-sync-safe.ts recover ${repo}\` first`);
  const createdDirs = [...new Set(paths.flatMap((p) => [...ancestors(p), ...ancestors(`${BACKUP_DIR}/x`)]))].filter((d) => !existsSync(join(repo, d))).toSorted((a, b) => b.length - a.length);
  mkdirSync(join(root, 'files'), { recursive: true });
  const entries: JournalEntry[] = [];
  for (const p of [...new Set(paths)].toSorted()) {
    const abs = join(repo, p);
    if (existsSync(abs)) {
      mkdirSync(dirname(join(root, 'files', p)), { recursive: true });
      cpSync(abs, join(root, 'files', p));
      entries.push({ path: p, existed: true, sha256: sha256(readFileSync(abs)), mode: statSync(abs).mode & 0o777 });
    } else entries.push({ path: p, existed: false, sha256: null, mode: null });
  }
  const journal: Journal = { schema: 'siso.sync-journal/1', entries, createdDirs };
  writeFileWhole(join(root, 'journal.json'), `${JSON.stringify(journal, null, 2)}\n`);
}

/** The journal goes first: a backup without one, not finished or not needed any more, owes nothing. */
function dropBackup(repo: string): void {
  rmSync(join(repo, BACKUP_DIR, 'journal.json'), { force: true });
  rmSync(join(repo, BACKUP_DIR), { recursive: true, force: true });
  rmdirIfEmpty(join(repo, dirname(BACKUP_DIR))); // kept when it holds the baseline or other files
}

/** Put every journaled path back exactly as it was and verify it; true when the tree is restored. */
export function restoreBackup(repo: string): { ok: boolean; restored: number; problems: string[] } {
  const root = join(repo, BACKUP_DIR);
  const jp = join(root, 'journal.json');
  if (!existsSync(root)) throw new Error(`siso-kit-sync-safe: no ${BACKUP_DIR} in ${repo}: nothing to restore`);
  if (!existsSync(jp)) { dropBackup(repo); return { ok: true, restored: 0, problems: [] }; }
  const raw = readJsonFile(jp);
  if (!isJournal(raw)) throw new Error(`siso-kit-sync-safe: ${BACKUP_DIR}/journal.json is not a siso.sync-journal/1 file: restore by hand from ${BACKUP_DIR}/files`);
  const j = raw;
  const problems: string[] = [];
  for (const e of j.entries) {
    const abs = join(repo, e.path);
    if (e.existed) {
      mkdirSync(dirname(abs), { recursive: true });
      cpSync(join(root, 'files', e.path), abs);
      if (e.mode !== null) chmodSync(abs, e.mode);
      if (sha256(readFileSync(abs)) !== e.sha256) problems.push(`${e.path} did not restore byte for byte`);
    } else {
      rmSync(abs, { force: true });
      if (existsSync(abs)) problems.push(`${e.path} could not be removed`);
    }
  }
  if (problems.length === 0) {
    for (const d of j.createdDirs) rmdirIfEmpty(join(repo, d)); // not empty or already gone: not ours to force
    dropBackup(repo); // last: a stop before it leaves the journal that says what is still to do
  }
  return { ok: problems.length === 0, restored: j.entries.length, problems };
}

// ---- apply ------------------------------------------------------------------------------------------------------------------------------
export function branchOf(repo: string): { branch: string | null; protectedNames: string[] } {
  const b = git(repo, 'symbolic-ref', '--short', '-q', 'HEAD');
  const head = git(repo, 'symbolic-ref', '--short', '-q', 'refs/remotes/origin/HEAD');
  const remoteDefault = head.code === 0 ? head.out.replace(/^origin\//, '') : null;
  return { branch: b.code === 0 && b.out !== '' ? b.out : null, protectedNames: [...new Set([...PROTECTED_BRANCHES, ...(remoteDefault === null ? [] : [remoteDefault])])] };
}

export interface ApplyResult { readonly code: 0 | 1; readonly lines: string[]; readonly plan: Plan | null }
export interface ApplyOptions extends Options { readonly verifyCmd: string; readonly verifyTimeoutMs?: number }

export function applySync(repo: string, o: ApplyOptions): ApplyResult {
  const lines: string[] = [];
  // rule 1: never on the default branch
  const { branch, protectedNames } = branchOf(repo);
  if (o.allowBranch !== true) {
    if (branch === null) return { code: 1, plan: null, lines: ['REFUSED: HEAD is detached. Apply an upgrade from a named PR branch (or pass --allow-branch).'] };
    if (protectedNames.includes(branch)) return { code: 1, plan: null, lines: [`REFUSED: --apply will not run on "${branch}". Create a PR branch first: git switch -c chore/kit-upgrade (or pass --allow-branch).`] };
  }
  if (existsSync(join(repo, BACKUP_DIR))) return { code: 1, plan: null, lines: [`REFUSED: ${BACKUP_DIR} exists: an earlier apply was interrupted. Run \`siso-kit-sync-safe.ts recover ${repo}\` first.`] };
  const plan = planSync(repo, o);
  try {
    if (!plan.ok) return { code: 1, plan, lines: [formatPlan(plan, repo, true).trimEnd(), '', 'ABORTED before touching anything.'] };
    if (plan.changes.length === 0 && plan.newRules.length === 0) return { code: 0, plan, lines: ['already current: nothing to apply.'] };

    // rule 4: back everything up, apply, verify, roll back on any failure
    const touched = [...new Set([...plan.changes.map((c) => c.path), ...plan.managed, BASELINE])];
    takeBackup(repo, touched);
    let failure: string | null = null;
    try {
      for (const c of plan.changes) {
        const abs = join(repo, c.path);
        if (c.kind === 'deleted') rmSync(abs, { force: true });
        else { mkdirSync(dirname(abs), { recursive: true }); cpSync(join(plan.sandbox, c.path), abs); chmodSync(abs, statSync(join(plan.sandbox, c.path)).mode & 0o777); }
      }
      // rule 2: only a brand-new rule's existing hits enter the baseline
      if (plan.newRules.length > 0) { const b0 = readBaseline(repo); writeBaseline(repo, { rules: [...b0.rules, ...plan.newRules.map((n) => n.rule.id)], entries: [...b0.entries, ...plan.baselineEntries] }); }
      const b1 = readBaseline(repo);
      const r = ratchet(scanRepo(repo, listTree(repo), loadRules(repo, o.rulesFile).filter((x) => b1.rules.includes(x.id)), new Set(plan.managed)), b1.entries);
      if (r.violations.length > 0) failure = `the baseline ratchet failed: ${r.violations.length} new hit(s):\n${r.violations.map((h) => `  ${h.file}:${h.line} [${h.rule}]`).join('\n')}`;
      if (failure === null) {
        const v = spawnSync('sh', ['-c', o.verifyCmd], { cwd: repo, encoding: 'utf8', timeout: o.verifyTimeoutMs ?? 600_000, env: { ...process.env, SISO_BEDROCK: resolve(o.kit) } });
        lines.push(`verify: ${o.verifyCmd} -> exit ${v.status ?? `signal ${v.signal}`}`);
        if (v.status !== 0) failure = `verify-cmd failed (exit ${v.status ?? `signal ${v.signal}`}):\n${`${v.stdout}${v.stderr}`.trim().split('\n').slice(-20).join('\n')}`;
      }
    } catch (e) { failure = `the apply threw: ${e instanceof Error ? e.message : String(e)}`; }
    if (failure !== null) {
      const back = restoreBackup(repo);
      lines.push(`ROLLED BACK: ${failure}`, back.ok ? `restored ${back.restored} path(s) byte for byte (every managed file and ${LOCK}); the repo is as it was.` : `RESTORE INCOMPLETE: ${back.problems.join('; ')}. The backup is kept in ${BACKUP_DIR}; run recover.`);
      return { code: 1, plan, lines };
    }
    dropBackup(repo);
    lines.push(`applied: ${plan.changes.length} file change(s), ${plan.newRules.length} new rule(s), ${plan.baselineEntries.length} existing hit(s) baselined. Commit the result on ${branch ?? 'your branch'} and open a PR.`);
    return { code: 0, plan, lines };
  } finally {
    plan.dispose();
  }
}

// ---- check / shrink -----------------------------------------------------------------------------------------------------------------------
export function checkRatchet(repo: string, o: { rulesFile?: string; strictStale?: boolean } = {}): { code: 0 | 1; lines: string[] } {
  const b = readBaseline(repo);
  const rules = loadRules(repo, o.rulesFile).filter((x) => b.rules.includes(x.id));
  const managed = new Set(Object.keys(lockedFiles(repo) ?? {}));
  const hits = scanRepo(repo, listTree(repo), rules, managed);
  const r = ratchet(hits, b.entries);
  const lines = r.violations.map((h) => `${h.file}:${h.line}: [${h.rule}] new hit (not in ${BASELINE})`);
  if (r.stale.length > 0) lines.push(`${r.stale.length} stale baseline entr${r.stale.length === 1 ? 'y' : 'ies'} (debt paid): run \`siso-kit-sync-safe.ts shrink ${repo}\` to drop them`);
  lines.push(`ratchet: ${r.tolerated} tolerated, ${r.violations.length} new, ${r.stale.length} stale`);
  return { code: r.violations.length > 0 || (o.strictStale === true && r.stale.length > 0) ? 1 : 0, lines };
}

export function shrinkBaseline(repo: string, o: { rulesFile?: string } = {}): { before: number; after: number } {
  const b = readBaseline(repo);
  const hits = scanRepo(repo, listTree(repo), loadRules(repo, o.rulesFile).filter((x) => b.rules.includes(x.id)), new Set(Object.keys(lockedFiles(repo) ?? {})));
  const next = shrunk(hits, b.entries);
  if (next.length > b.entries.length) throw new Error('siso-kit-sync-safe: a shrink can never add an entry');
  if (existsSync(join(repo, BASELINE))) writeBaseline(repo, { rules: b.rules, entries: next });
  return { before: b.entries.length, after: next.length };
}

// ---- CLI ---------------------------------------------------------------------------------------------------------------------------------------
export function main(argv: readonly string[], io: { out: (s: string) => void; err: (s: string) => void } = { out: (s) => void process.stdout.write(s), err: (s) => void process.stderr.write(s) }): number {
  let parsed;
  try {
    parsed = parseArgs({ args: [...argv], allowPositionals: true, strict: true, options: { apply: { type: 'boolean', default: false }, 'allow-branch': { type: 'boolean', default: false }, kit: { type: 'string' }, 'verify-cmd': { type: 'string' }, 'repo-owned': { type: 'string' }, rules: { type: 'string' }, json: { type: 'boolean', default: false }, 'strict-stale': { type: 'boolean', default: false } } });
  } catch (e) { io.err(`siso-kit-sync-safe: ${e instanceof Error ? e.message : String(e)}\n`); return 2; }
  const { values, positionals } = parsed;
  const sub = ['check', 'shrink', 'recover'].includes(positionals[0] ?? '') ? positionals[0] : undefined;
  const repoArg = sub === undefined ? positionals[0] : positionals[1];
  if (repoArg === undefined) { io.err('usage: siso-kit-sync-safe.ts <repo> [--apply --verify-cmd "<cmd>"] [--allow-branch] [--kit <bedrock>] [--repo-owned a,b] [--rules kit.rules.json] [--json]\n       siso-kit-sync-safe.ts check|shrink|recover <repo>\n'); return 2; }
  const repo = resolve(repoArg);
  try {
    const rulesOpt = values.rules === undefined ? {} : { rulesFile: values.rules };
    if (sub === 'check') { const r = checkRatchet(repo, { ...rulesOpt, strictStale: values['strict-stale'] }); io.out(`${r.lines.join('\n')}\n`); return r.code; }
    if (sub === 'shrink') { const r = shrinkBaseline(repo, rulesOpt); io.out(`baseline: ${r.before} -> ${r.after} entries\n`); return 0; }
    if (sub === 'recover') { const r = restoreBackup(repo); io.out(r.ok ? `recovered ${r.restored} path(s) byte for byte\n` : `RESTORE INCOMPLETE: ${r.problems.join('; ')}\n`); return r.ok ? 0 : 1; }
    const kit = values.kit ?? process.env['SISO_BEDROCK'];
    if (kit === undefined) { io.err('siso-kit-sync-safe: --kit <bedrock dir> (or $SISO_BEDROCK) is required\n'); return 2; }
    const base: Options = { kit, ...(values['repo-owned'] === undefined ? {} : { repoOwned: values['repo-owned'].split(',').filter(Boolean) }), ...rulesOpt, allowBranch: values['allow-branch'] };
    if (values.apply) {
      if (values['verify-cmd'] === undefined || values['verify-cmd'].trim() === '') { io.err('siso-kit-sync-safe: --apply needs --verify-cmd "<doctor + tier-1 verify>": an unverified upgrade is not safe\n'); return 2; }
      const r = applySync(repo, { ...base, verifyCmd: values['verify-cmd'] });
      io.out(`${r.lines.join('\n')}\n`);
      return r.code;
    }
    const plan = planSync(repo, base);
    try {
      io.out(values.json ? `${JSON.stringify({ ok: plan.ok, errors: plan.errors, changes: plan.changes, newRules: plan.newRules, baselineEntries: plan.baselineEntries.length }, null, 2)}\n` : formatPlan(plan, repo, false));
      return plan.ok ? 0 : 1;
    } finally { plan.dispose(); }
  } catch (e) { io.err(`${e instanceof Error ? e.message : String(e)}\n`); return 1; }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) process.exitCode = main(process.argv.slice(2));
