// logical-loc: pure logical-LOC cap (350 warn / 500 hard by default) with a shrink-only grandfathered ceiling
// ratchet, plus a generic scoped `pg_locks` safety scanner catching unscoped `pg_locks` queries missing a database
// or session-PID scope (`database = current_database()` / `datname = current_database()` / `pg_backend_pid()`).
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isRecord, parseJson } from '../../contract/contract.api.ts';

export const WARN_LOGICAL_LOC = 350;
export const HARD_LOGICAL_LOC = 500;
export const LOGICAL_LOC_CEILINGS_SCHEMA = 'siso.logical-loc-ceilings/1';
const GIT_TIMEOUT_MS = 30_000;

export interface LogicalLocFile { readonly file: string; readonly logical: number }
export interface LogicalLocFailure extends LogicalLocFile { readonly limit: number }
export interface LogicalLocReport {
  readonly ok: boolean; readonly warn: number; readonly hard: number; readonly scanned: number;
  readonly warnings: readonly LogicalLocFile[]; readonly failures: readonly LogicalLocFailure[];
}
export interface LogicalLocOptions {
  readonly warn?: number; readonly hard?: number; readonly files?: readonly string[];
  readonly ceilings?: Readonly<Record<string, number>>;
}
export interface CeilingRatchetOptions { readonly maxCount?: number; readonly maxSum?: number }
export interface TightenCeilingsResult {
  readonly ok: boolean; readonly ceilings: Readonly<Record<string, number>>;
  readonly refused: readonly string[]; readonly tightened: readonly string[]; readonly removed: readonly string[];
}
export interface PgLocksFinding {
  readonly rule: 'pg-locks-scoped'; readonly file: string; readonly line: number; readonly message: string; readonly fix: string;
}
export interface PgLocksOptions { readonly dirs?: readonly string[]; readonly files?: readonly string[]; readonly includeTests?: boolean }
export interface PgLocksReport { readonly ok: boolean; readonly scanned: number; readonly findings: readonly PgLocksFinding[] }

const cmpStr = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const SOURCE_RE = /\.(?:ts|tsx|mts)$/;
const NOT_SOURCE_RE = /\.d\.[cm]?ts$|\.(?:test|spec|heavy|test-util)\.[cm]?tsx?$|(?:^|\/)test-util\.[cm]?tsx?$/;
const NOT_SOURCE_DIR_RE = /(?:^|\/)(?:test|tests|__tests__|testdata|fixtures)\//;
const SKIP_DIRS = new Set([
  'node_modules', '.git', '.out', 'scratch', 'test', 'tests', '__tests__', 'testdata', 'fixtures', 'coverage',
]);
const PG_SCAN_EXT_RE = /\.(?:sql|ts|tsx|mts|js|mjs)$/;

/** True when `rel` (repo-relative, `/` separated) is measured source, excluding tests, declarations, and fixtures. */
export function isLogicalLocSource(rel: string): boolean {
  const norm = rel.replaceAll('\\', '/');
  if (!SOURCE_RE.test(norm) || NOT_SOURCE_RE.test(norm) || NOT_SOURCE_DIR_RE.test(norm)) return false;
  return !norm.split('/').some((seg) => seg.startsWith('.'));
}

const REGEX_AFTER_WORD = new Set([
  'return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw', 'case', 'do', 'else', 'yield', 'await',
]);
const LONGEST_WORD = Math.max(...[...REGEX_AFTER_WORD].map((w) => w.length));
const SPACE = 1, WORD = 2;
const KIND = Uint8Array.from({ length: 128 }, (_, c) => (
  /\s/.test(String.fromCharCode(c)) ? SPACE : /[\w$]/.test(String.fromCharCode(c)) ? WORD : 0
));
const kindOf = (c: number): number => (c < 128 ? (KIND[c] ?? 0) : /\s/.test(String.fromCharCode(c)) ? SPACE : 0);

const NEWLINE = 10, DOUBLE = 34, DOLLAR = 36, SINGLE = 39, STAR = 42, SLASH = 47;
const OPEN_CLASS = 91, BACKSLASH = 92, CLOSE_CLASS = 93, BACKTICK = 96, OPEN_BRACE = 123, CLOSE_BRACE = 125;
const OPERAND_END: ReadonlySet<number> = new Set([41, CLOSE_CLASS, DOUBLE, SINGLE, BACKTICK]);

/** Count logical lines of TS/JS: blanks & comments excluded; strings, templates (`${...}`), and regex kept as code. */
export function countLogicalLoc(text: string): number {
  const templateDepth: number[] = [];
  const n = text.length;
  let count = 0, code = false, braces = 0, lastSig = -1, lastWord = '', i = 0;
  const keep = (c: number): void => {
    if (c === NEWLINE) { if (code) count += 1; code = false; } else if (!code && kindOf(c) !== SPACE) code = true;
  };
  const keepEscape = (): void => { code = true; if (i + 1 < n) keep(text.charCodeAt(i + 1)); i += 2; };
  const regexAllowed = (): boolean => (kindOf(lastSig) === WORD ? REGEX_AFTER_WORD.has(lastWord) : !OPERAND_END.has(lastSig));
  const keepTemplate = (): void => {
    while (i < n) {
      const c = text.charCodeAt(i);
      if (c === BACKSLASH) { keepEscape(); continue; }
      keep(c);
      i += 1;
      if (c === BACKTICK) { lastSig = BACKTICK; return; }
      if (c === DOLLAR && text.charCodeAt(i) === OPEN_BRACE) {
        i += 1; templateDepth.push(braces); braces += 1; lastSig = OPEN_BRACE; return;
      }
    }
  };
  while (i < n) {
    const c = text.charCodeAt(i);
    const kind = kindOf(c);
    if (kind === SPACE) { keep(c); i += 1; continue; }
    if (kind === WORD) {
      const from = i;
      while (i < n && kindOf(text.charCodeAt(i)) === WORD) i += 1;
      if (kindOf(lastSig) !== WORD) lastWord = text.slice(from, i);
      else if (lastWord.length <= LONGEST_WORD) lastWord += text.slice(from, i);
      lastSig = text.charCodeAt(i - 1);
      code = true;
      continue;
    }
    const next = text.charCodeAt(i + 1);
    if (c === SLASH && next === SLASH) { const end = text.indexOf('\n', i); i = end < 0 ? n : end; continue; }
    if (c === SLASH && next === STAR) {
      const close = text.indexOf('*/', i + 2);
      const end = close < 0 ? n : close;
      for (let at = text.indexOf('\n', i); at >= 0 && at < end; at = text.indexOf('\n', at + 1)) keep(NEWLINE);
      i = close < 0 ? n : close + 2;
      continue;
    }
    code = true;
    i += 1;
    if (c === DOUBLE || c === SINGLE) {
      while (i < n) {
        const q = text.charCodeAt(i);
        if (q === BACKSLASH) { keepEscape(); continue; }
        keep(q); i += 1;
        if (q === c || q === NEWLINE) break;
      }
      lastSig = c; lastWord = ''; continue;
    }
    if (c === BACKTICK) { keepTemplate(); lastWord = ''; continue; }
    if (c === SLASH && regexAllowed()) {
      let inClass = false;
      while (i < n) {
        const r = text.charCodeAt(i);
        if (r === BACKSLASH) { keepEscape(); continue; }
        if (r === NEWLINE) break;
        keep(r); i += 1;
        if (r === OPEN_CLASS) inClass = true;
        else if (r === CLOSE_CLASS) inClass = false;
        else if (r === SLASH && !inClass) break;
      }
      lastSig = 41; lastWord = ''; continue;
    }
    if (c === OPEN_BRACE) braces += 1;
    if (c === CLOSE_BRACE) {
      braces -= 1;
      if (templateDepth.length > 0 && templateDepth[templateDepth.length - 1] === braces) {
        templateDepth.pop(); keepTemplate(); continue;
      }
    }
    lastWord = ''; lastSig = c;
  }
  return code ? count + 1 : count;
}

/** Parse a strict literal-only `export const <name> = { 'file': 600 }` object; returns undefined on spreads/computed keys. */
export function parseCeilingsLiteral(text: string, exportName = 'GRANDFATHERED_CEILINGS'): Record<string, number> | undefined {
  if (!/^[A-Za-z_$][\w$]*$/.test(exportName)) return undefined;
  const escaped = exportName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const body = new RegExp(`export const ${escaped}\\b[^=]*=\\s*\\{([^}]*)\\}`).exec(text)?.[1]?.replace(/\/\/[^\n]*/g, '');
  const entry = /'([^'\n]+)'\s*:\s*(\d[\d_]*)\s*,?/g;
  if (body === undefined || body.replace(entry, '').trim() !== '') return undefined;
  return Object.fromEntries([...body.matchAll(entry)].map((m) => [m[1] ?? '', Number((m[2] ?? '').replaceAll('_', ''))]));
}

/** Verify that `next` ceilings only shrink relative to `base` (and optional count/sum bounds). */
export function checkCeilingRatchet(
  next: Readonly<Record<string, number>>,
  base: Readonly<Record<string, number>> | undefined,
  opts: CeilingRatchetOptions = {},
): readonly string[] {
  const out: string[] = [];
  const entries = Object.entries(next).toSorted(([a], [b]) => cmpStr(a, b));
  let sum = 0;
  for (const [file, ceiling] of entries) {
    if (!Number.isInteger(ceiling) || ceiling <= 0) { out.push(`${file}: invalid ceiling ${String(ceiling)} (must be positive integer)`); continue; }
    sum += ceiling;
    if (base !== undefined) {
      const was = base[file];
      if (was === undefined) out.push(`${file}: not grandfathered in baseline; split the file instead`);
      else if (ceiling > was) out.push(`${file}: ceiling ${String(ceiling)} > ${String(was)} in baseline`);
    }
  }
  if (opts.maxCount !== undefined && entries.length > opts.maxCount) out.push(`${String(entries.length)} grandfathered file(s) > max ${String(opts.maxCount)}`);
  if (opts.maxSum !== undefined && sum > opts.maxSum) out.push(`ceilings sum to ${String(sum)} > max ${String(opts.maxSum)}`);
  return out;
}

/** Tighten ceilings shrink-only from current measurements; refuses raises or new >hardCap files; drops files <= hardCap. */
export function tightenCeilings(
  ceilings: Readonly<Record<string, number>>,
  measured: Readonly<Record<string, number>>,
  hardCap = HARD_LOGICAL_LOC,
  opts: { readonly keepUnmeasured?: boolean } = {},
): TightenCeilingsResult {
  const refused: string[] = [], tightened: string[] = [], removed: string[] = [];
  const next: Record<string, number> = {};
  for (const file of Object.keys(measured).toSorted(cmpStr)) {
    const loc = measured[file] ?? 0, prev = ceilings[file];
    if (prev !== undefined) {
      if (loc > prev) refused.push(`${file}: logical LOC ${String(loc)} exceeds grandfathered ceiling ${String(prev)}`);
      else if (loc <= hardCap) removed.push(file);
      else { next[file] = loc; if (loc < prev) tightened.push(`${file}: ${String(prev)} -> ${String(loc)}`); }
    } else if (loc > hardCap) {
      refused.push(`${file}: logical LOC ${String(loc)} exceeds hard cap ${String(hardCap)} (cannot grandfather new file)`);
    }
  }
  for (const file of Object.keys(ceilings).toSorted(cmpStr)) {
    if (Object.hasOwn(measured, file)) continue;
    const prev = ceilings[file];
    if (opts.keepUnmeasured && prev !== undefined && prev > hardCap) next[file] = prev;
    else removed.push(file);
  }
  return refused.length > 0
    ? { ok: false, ceilings: { ...ceilings }, refused, tightened: [], removed: [] }
    : { ok: true, ceilings: next, refused: [], tightened, removed };
}

/** Read a JSON ceilings file (`siso.logical-loc-ceilings/1`). */
export function readCeilingsFile(filePath: string): Readonly<Record<string, number>> {
  if (!existsSync(filePath)) return {};
  const doc = parseJson(readFileSync(filePath, 'utf8'));
  if (!isRecord(doc) || doc['schema'] !== LOGICAL_LOC_CEILINGS_SCHEMA || !isRecord(doc['ceilings'])) {
    throw new Error(`${filePath}: expected ${LOGICAL_LOC_CEILINGS_SCHEMA} with a ceilings object`);
  }
  const out: Record<string, number> = {};
  for (const [file, val] of Object.entries(doc['ceilings']).toSorted(([a], [b]) => cmpStr(a, b))) {
    if (typeof val !== 'number' || !Number.isInteger(val) || val <= 0) throw new Error(`${filePath}: ceiling for "${file}" must be a positive integer`);
    out[file] = val;
  }
  return out;
}

/** Write a sorted `siso.logical-loc-ceilings/1` JSON ceilings file. */
export function writeCeilingsFile(filePath: string, ceilings: Readonly<Record<string, number>>): void {
  const sorted: Record<string, number> = {};
  for (const file of Object.keys(ceilings).toSorted(cmpStr)) {
    const val = ceilings[file];
    if (val !== undefined) sorted[file] = val;
  }
  mkdirSync(dirname(resolve(filePath)), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify({ schema: LOGICAL_LOC_CEILINGS_SCHEMA, ceilings: sorted }, null, 2)}\n`);
}

function inGit(root: string): boolean {
  if ('GIT_DIR' in process.env) return true;
  if (!existsSync(root)) return false;
  for (let dir = realpathSync(root), below = ''; dir !== below; below = dir, dir = dirname(dir)) {
    if (existsSync(join(dir, '.git')) || existsSync(join(dir, 'HEAD'))) return true;
  }
  return false;
}

function readGitBlob(root: string, ref: string, relPath: string): 'absent' | 'unreadable' | { readonly text: string } {
  if (!inGit(root)) return 'absent';
  const show = spawnSync('git', ['-C', root, 'cat-file', '--batch'], { input: `${ref}:${relPath}\n`, timeout: GIT_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 });
  const out = show.stdout;
  const end = show.status === 0 && Buffer.isBuffer(out) ? out.indexOf(10) : -1;
  const size = end >= 0 && Buffer.isBuffer(out) ? /^[0-9a-f]+ blob (\d+)$/.exec(out.subarray(0, end).toString('utf8'))?.[1] : undefined;
  if (size !== undefined && Buffer.isBuffer(out) && out.length === end + Number(size) + 2) return { text: out.subarray(end + 1, -1).toString('utf8') };
  return spawnSync('git', ['-C', root, 'cat-file', '-e', `${ref}:${relPath}`], { timeout: GIT_TIMEOUT_MS }).status === 0 ? 'unreadable' : 'absent';
}

/** Verify shrink-only ceilings against a git ref (`origin/main` by default); fails closed if base map is unreadable. */
export function checkGitCeilingRatchet(
  root: string,
  relPath: string,
  next: Readonly<Record<string, number>>,
  opts: { readonly ref?: string; readonly format?: 'json' | 'ts'; readonly exportName?: string; readonly maxCount?: number; readonly maxSum?: number } = {},
): readonly string[] {
  const ref = opts.ref ?? 'origin/main';
  const copy = readGitBlob(root, ref, relPath);
  const ratchetOpts: CeilingRatchetOptions = {
    ...(opts.maxCount !== undefined ? { maxCount: opts.maxCount } : {}),
    ...(opts.maxSum !== undefined ? { maxSum: opts.maxSum } : {}),
  };
  if (copy === 'absent') return checkCeilingRatchet(next, undefined, ratchetOpts);
  if (copy === 'unreadable') return [`${ref}:${relPath}: ceiling map unreadable, failing closed`];
  let base: Record<string, number> | undefined;
  if ((opts.format ?? (relPath.endsWith('.json') ? 'json' : 'ts')) === 'json') {
    try {
      const parsed = parseJson(copy.text);
      if (isRecord(parsed) && parsed['schema'] === LOGICAL_LOC_CEILINGS_SCHEMA && isRecord(parsed['ceilings'])) {
        const rec: Record<string, number> = {};
        for (const [k, v] of Object.entries(parsed['ceilings'])) {
          if (typeof v !== 'number' || !Number.isInteger(v) || v <= 0) return [`${ref}:${relPath}: invalid ceiling value for "${k}"`];
          rec[k] = v;
        }
        base = rec;
      }
    } catch { base = undefined; }
  } else {
    base = parseCeilingsLiteral(copy.text, opts.exportName);
  }
  return base === undefined ? [`${ref}:${relPath}: ceiling map unreadable, failing closed`] : checkCeilingRatchet(next, base, ratchetOpts);
}

function walkFiles(root: string, rel: string, skipDirs: ReadonlySet<string>, acc: string[]): void {
  let entries;
  try { entries = readdirSync(rel ? join(root, rel) : root, { withFileTypes: true }); } catch { return; }
  for (const ent of entries) {
    const p = rel ? `${rel}/${ent.name}` : ent.name;
    if (ent.isDirectory()) { if (!skipDirs.has(ent.name) && !ent.name.startsWith('.')) walkFiles(root, p, skipDirs, acc); }
    else if (ent.isFile()) acc.push(p);
  }
}

function listSourceFiles(root: string): string[] {
  if (existsSync(join(root, '.git'))) {
    const git = spawnSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
      cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: GIT_TIMEOUT_MS,
    });
    if (git.status === 0) return git.stdout.split('\0').filter((f) => isLogicalLocSource(f) && existsSync(join(root, f))).toSorted(cmpStr);
  }
  const acc: string[] = [];
  walkFiles(root, '', SKIP_DIRS, acc);
  return acc.filter(isLogicalLocSource).toSorted(cmpStr);
}

function longerThan(bytes: Buffer, cap: number): boolean {
  if (bytes.length < cap) return false;
  let lines = 1;
  for (let at = bytes.indexOf(NEWLINE); at >= 0; at = bytes.indexOf(NEWLINE, at + 1)) if (++lines > cap) return true;
  return lines > cap;
}

/** Measure source files under `root` (or `opts.files`) against warn, hard, and shrink-only ceiling caps. */
export function checkLogicalLoc(root: string, opts: LogicalLocOptions = {}): LogicalLocReport {
  const warn = opts.warn ?? WARN_LOGICAL_LOC, hard = opts.hard ?? HARD_LOGICAL_LOC, ceilings = opts.ceilings ?? {};
  const files = (opts.files !== undefined ? opts.files.filter(isLogicalLocSource) : listSourceFiles(root)).toSorted(cmpStr);
  const warnings: LogicalLocFile[] = [], failures: LogicalLocFailure[] = [];
  const cap = Math.min(warn, hard);
  for (const file of files) {
    const bytes = readFileSync(join(root, file));
    const limit = Math.max(hard, ceilings[file] ?? 0);
    if (!longerThan(bytes, cap)) continue;
    const logical = countLogicalLoc(bytes.toString('utf8'));
    if (logical > limit) failures.push({ file, logical, limit });
    else if (logical > warn) warnings.push({ file, logical });
  }
  return { ok: failures.length === 0, warn, hard, scanned: files.length, warnings, failures };
}

/** Measure logical LOC for every in-scope file under `root` (used by `--update` to tighten ceilings). */
export function measureLogicalLocMap(root: string, files?: readonly string[]): Readonly<Record<string, number>> {
  const targets = (files !== undefined ? files.filter(isLogicalLocSource) : listSourceFiles(root)).toSorted(cmpStr);
  const out: Record<string, number> = {};
  for (const file of targets) out[file] = countLogicalLoc(readFileSync(join(root, file), 'utf8'));
  return out;
}

// --- Scoped `pg_locks` safety scanner ---
const PG_LOCKS_REF_RE = /\b(?:FROM|JOIN)\s+(?:pg_catalog\.)?pg_locks\b/i;
const PG_LOCKS_SCOPE_RE = /\b(?:current_database\s*\(\s*\)|pg_backend_pid\s*\(\s*\)|pg_blocking_pids\s*\()/i;
interface SqlSnippet { readonly text: string; readonly line: number }

function stripSqlComments(src: string): string {
  let clean = '', i = 0;
  while (i < src.length) {
    const ch = src.charAt(i), next = src.charAt(i + 1);
    if (ch === '-' && next === '-') { while (i < src.length && src.charAt(i) !== '\n') i += 1; continue; }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < src.length && !(src.charAt(i) === '*' && src.charAt(i + 1) === '/')) { if (src.charAt(i) === '\n') clean += '\n'; i += 1; }
      i += 2;
      continue;
    }
    clean += ch; i += 1;
  }
  return clean;
}

function extractSqlStatements(src: string): SqlSnippet[] {
  const out: SqlSnippet[] = [];
  let line = 1;
  for (const part of stripSqlComments(src).split(';')) {
    const startLine = line;
    for (let k = 0; k < part.length; k += 1) if (part.charAt(k) === '\n') line += 1;
    if (PG_LOCKS_REF_RE.test(part)) out.push({ text: part, line: startLine });
  }
  return out;
}

function extractTsStringLiterals(src: string): SqlSnippet[] {
  const out: SqlSnippet[] = [];
  let i = 0, line = 1;
  while (i < src.length) {
    const ch = src.charAt(i), next = src.charAt(i + 1);
    if (ch === '\n') { line += 1; i += 1; continue; }
    if (ch === '/' && next === '/') { while (i < src.length && src.charAt(i) !== '\n') i += 1; continue; }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < src.length && !(src.charAt(i) === '*' && src.charAt(i + 1) === '/')) { if (src.charAt(i) === '\n') line += 1; i += 1; }
      i += 2;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch, startLine = line;
      i += 1;
      let val = '';
      while (i < src.length) {
        const c = src.charAt(i);
        if (c === '\\') { val += src.charAt(i + 1); i += 2; continue; }
        if (c === quote) { i += 1; break; }
        if (c === '\n') line += 1;
        val += c; i += 1;
      }
      const cleanVal = stripSqlComments(val);
      if (PG_LOCKS_REF_RE.test(cleanVal)) out.push({ text: cleanVal, line: startLine });
      continue;
    }
    i += 1;
  }
  return out;
}

/** Scan one SQL or TS/JS file's text for unscoped `pg_locks` queries missing DB or backend-PID filtering. */
export function scanPgLocksText(file: string, text: string): readonly PgLocksFinding[] {
  if (!text.toLowerCase().includes('pg_locks')) return [];
  const snippets = file.endsWith('.sql') ? extractSqlStatements(text) : extractTsStringLiterals(text);
  const findings: PgLocksFinding[] = [];
  for (const snip of snippets) {
    if (PG_LOCKS_SCOPE_RE.test(snip.text)) continue;
    findings.push({
      rule: 'pg-locks-scoped',
      file: file.replaceAll('\\', '/'),
      line: snip.line,
      message: 'unscoped pg_locks query lacks database = current_database(), datname = current_database(), or backend-PID scope',
      fix: 'Scope with database = (SELECT oid FROM pg_database WHERE datname = current_database()), datname = current_database(), or pid = pg_backend_pid().',
    });
  }
  return findings;
}

/** Scan SQL and TS/JS source files under `root` for unscoped `pg_locks` queries. */
export function scanPgLocks(root: string, opts: PgLocksOptions = {}): PgLocksReport {
  const skip = opts.includeTests ? new Set(['node_modules', '.git', '.out', 'scratch', 'coverage']) : SKIP_DIRS;
  let files: string[];
  if (opts.files !== undefined) {
    files = [...opts.files].toSorted(cmpStr);
  } else {
    const acc: string[] = [];
    for (const d of opts.dirs !== undefined && opts.dirs.length > 0 ? opts.dirs : ['']) {
      if (existsSync(d === '' ? root : join(root, d))) walkFiles(root, d, skip, acc);
    }
    files = acc.filter((f) => PG_SCAN_EXT_RE.test(f) && (opts.includeTests || !NOT_SOURCE_RE.test(f))).toSorted(cmpStr);
  }
  const findings: PgLocksFinding[] = [];
  for (const rel of files) {
    const abs = join(root, rel);
    if (existsSync(abs)) findings.push(...scanPgLocksText(rel, readFileSync(abs, 'utf8')));
  }
  return { ok: findings.length === 0, scanned: files.length, findings };
}

const USAGE = 'usage: logical-loc [--repo|--root DIR] [--warn 350] [--hard 500] [--ceilings FILE] [--base REF] [--update] [--pg-locks] [--json]\n';

/** CLI entry point for logical-LOC cap, shrink-only ceilings ratchet, and scoped `pg_locks` check. */
export function logicalLocMain(
  argv: readonly string[],
  out: (s: string) => void = (s) => { process.stdout.write(s); },
  err: (s: string) => void = (s) => { process.stderr.write(s); },
): number {
  let root = '.', warn = WARN_LOGICAL_LOC, hard = HARD_LOGICAL_LOC;
  let ceilingsPath: string | undefined, baseRef: string | undefined;
  let update = false, checkPgLocksFlag = false, json = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? '', next = argv[i + 1];
    if (arg === '--help' || arg === '-h') { out(USAGE); return 0; }
    if ((arg === '--root' || arg === '--repo') && next !== undefined) { root = next; i += 1; }
    else if (arg === '--warn' && next !== undefined && Number(next) > 0) { warn = Number(next); i += 1; }
    else if (arg === '--hard' && next !== undefined && Number(next) > 0) { hard = Number(next); i += 1; }
    else if (arg === '--ceilings' && next !== undefined) { ceilingsPath = next; i += 1; }
    else if (arg === '--base' && next !== undefined) { baseRef = next; i += 1; }
    else if (arg === '--update') update = true;
    else if (arg === '--pg-locks') checkPgLocksFlag = true;
    else if (arg === '--json') json = true;
    else { err(`logical-loc: unknown or invalid argument ${arg}\n${USAGE}`); return 2; }
  }
  const absRoot = resolve(root);
  let ceilings: Readonly<Record<string, number>> = {};
  if (ceilingsPath !== undefined) {
    try { ceilings = readCeilingsFile(resolve(absRoot, ceilingsPath)); } catch (e) {
      err(`logical-loc: ${e instanceof Error ? e.message : String(e)}\n`);
      return 2;
    }
  }
  if (update) {
    if (ceilingsPath === undefined) { err('logical-loc: --update requires --ceilings FILE\n'); return 2; }
    const result = tightenCeilings(ceilings, measureLogicalLocMap(absRoot), hard);
    if (!result.ok) {
      if (json) out(`${JSON.stringify({ ok: false, refused: result.refused }, null, 2)}\n`);
      else for (const r of result.refused) err(`FAIL  logical-loc --update: ${r}\n`);
      return 1;
    }
    writeCeilingsFile(resolve(absRoot, ceilingsPath), result.ceilings);
    if (json) out(`${JSON.stringify(result, null, 2)}\n`);
    else out(`PASS  logical-loc --update: ${String(result.tightened.length)} tightened, ${String(result.removed.length)} removed\n`);
    return 0;
  }
  const report = checkLogicalLoc(absRoot, { warn, hard, ceilings });
  const raises = ceilingsPath !== undefined && baseRef !== undefined
    ? checkGitCeilingRatchet(absRoot, ceilingsPath, ceilings, { ref: baseRef, format: 'json' }) : [];
  const pgLocks = checkPgLocksFlag ? scanPgLocks(absRoot) : null;
  const ok = report.ok && raises.length === 0 && (pgLocks === null || pgLocks.ok);
  if (json) {
    out(`${JSON.stringify({ ...report, ok, ceilingRaises: raises, ...(pgLocks !== null ? { pgLocks } : {}) }, null, 2)}\n`);
    return ok ? 0 : 1;
  }
  for (const w of report.warnings) out(`WARN  logical-loc ${w.file}:${String(w.logical)} (> ${String(warn)} logical lines)\n`);
  for (const f of report.failures) err(`FAIL  logical-loc ${f.file}:${String(f.logical)} (> ${String(f.limit)} logical lines). Split it by capability.\n`);
  for (const r of raises) err(`FAIL  logical-loc ceilings: ${r}\n`);
  if (pgLocks !== null) for (const f of pgLocks.findings) err(`FAIL  ${f.rule} ${f.file}:${String(f.line)}: ${f.message}\n`);
  if (ok) {
    const summary = `${String(report.scanned)} source files <= ${String(hard)} logical lines (${String(report.warnings.length)} over ${String(warn)})`;
    out(`PASS  logical-loc: ${summary}\n`);
  }
  return ok ? 0 : 1;
}

if (process.argv[1] !== undefined && existsSync(process.argv[1]) && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  process.exitCode = logicalLocMain(process.argv.slice(2));
}
