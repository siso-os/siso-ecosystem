#!/usr/bin/env node
// siso-every-test-runs: every test file is run by something, or is a named manual tool with an owner.
// Kills the orphaned-script class (a test file that no command ever runs) and the empty-file class (a test file that
// registers zero tests, so it "runs" and proves nothing).
//   siso-every-test-runs.ts --repo DIR [--manual manual-tools.json] [--manifest F]... [--run CMD]... [--strict]
//                           [--today YYYY-MM-DD] [--json] [--out FILE] [--tree SHA]
// --json prints the report ({ tree, orphans, empty, ... }); --out FILE also writes that JSON to FILE (parent dirs are
// created); --tree SHA is echoed into the report as `tree` (null when absent). .siso/, .out/ and scratch/ are output dirs
// and never scanned.
// Static: it reads the tree and the commands and never executes a test, so it takes well under a second. `--check`
// is accepted as a no-op alias because inspect-only is the only mode.
// Test files: *.test.*, *.spec.*, *.nightly.* (js/ts family), tests/browser/*, test_*.py, *_test.py, *_test.go,
// *Tests.swift and *.test.sh. Anything under a fixtures/ folder is data, not a test. JS/TS *.test.*, *.spec.* and
// *.nightly.* files must also contain at least one test( / it( / describe( / suite( call.
// Runnable commands come from every package.json "scripts", .github/workflows/*.{yml,yaml} run lines, Makefile targets
// and repo-local runner scripts referenced by them, siso-tests.json, --manifest, and --run "cmd".
// Supported runners: node --test (incl. globs), vitest, jest, playwright, pytest, unittest discover, go test,
// swift test, make targets, and repo-local runner scripts. When a runner is too dynamic to prove coverage statically,
// the affected uncovered file is reported under "uncertain" ("cannot tell") and does not fail.
// A suite kept apart on purpose (for example test/crucible, which reads an external checkout) is covered by its own
// package.json script; it needs no special case. A file run only by hand goes in manual-tools.json:
// [{ path, owner, reason, expires? }] or { tools: [...] }. Entries without owner or reason, for missing files, or past
// expires fail.
// Exit 0 = no orphans, no empty test files and no bad manual entries, 1 = otherwise, 2 = usage error.
import { parseArgs } from 'node:util';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync, realpathSync } from 'node:fs';
import { dirname, join, posix, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseJson } from '../../contract/contract.api.ts';

const USAGE = 'usage: siso-every-test-runs.ts --repo DIR [--manual manual-tools.json] [--manifest F]... [--run CMD]... [--strict] [--today YYYY-MM-DD] [--json] [--out FILE] [--tree SHA] [--check]';

interface Command { readonly cmd: string; readonly cwd: string; readonly source: string }
interface ManualTool { readonly path: string; readonly owner: string; readonly reason: string }
export interface Report {
  readonly schema: 'siso.every-test-runs/1';
  readonly generatedAt: string;
  readonly repo: string;
  readonly tree: string | null;
  readonly ok: boolean;
  readonly testFiles: number;
  readonly commands: number;
  readonly covered: Record<string, string>;
  readonly uncertain: Record<string, string>;
  readonly manual: readonly ManualTool[];
  readonly orphans: readonly string[];
  readonly empty: readonly string[];
  readonly failures: readonly string[];
}
export interface Options { readonly repo: string; readonly manual?: string; readonly manifests: readonly string[]; readonly runs: readonly string[]; readonly strict: boolean; readonly today: string; readonly tree?: string }

const SKIP_DIRS = new Set([
  'node_modules', '.git', 'dist', 'build', 'coverage', '.next', '.turbo', '.cache', '.wrangler',
  'out', '.out', '.siso', 'scratch', '.venv', 'venv', '__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache',
]);
const SCRIPT = /\.[cm]?[jt]sx?$/;
const TEST_EXT = /\.(?:[cm]?[jt]sx?|py|go|swift|sh)$/;
const REGISTERS = /(^|[^\w.])(test|it|describe|suite)(\.\w+)?\s*\(/;
const DYNAMIC_RE = /\$(?:\{|\(|[A-Za-z_])|`[^`]+`/;
const WALKS_RE = /\b(?:os\.walk|rglob|iglob|listdir|scandir|readdir(?:Sync)?|find\s+)\b|\bglob(?:Sync)?\(/;
const DYNAMIC_SCRIPT_RE = new RegExp(`${WALKS_RE.source}|\\b(?:pytest|unittest)\\b|\\$\\{|\\$\\(`);
/** The word itself, not "latest", a spec sheet, or a tool's own --self-test. */
const NAMES_TESTS_RE = /(?<![a-z]|self-)tests?(?![a-z])|Tests?(?![a-z])|pytest|unittest|\.spec\.[cm]?[jt]sx?\b/;
const toPosix = (p: string): string => p.split(sep).join('/');
const esc = (s: string): string => s.replace(/[.+^$()|[\]\\]/g, '\\$&');
const normalize = (p: string): string => posix.normalize(p).replace(/^\.$/, '');

const isPyTest = (rel: string): boolean => {
  const base = posix.basename(rel);
  return (base.startsWith('test_') || base.endsWith('_test.py')) && base.endsWith('.py');
};
const isGoTest = (rel: string): boolean => posix.basename(rel).endsWith('_test.go');
const isSwiftTest = (rel: string): boolean => posix.basename(rel).endsWith('Tests.swift');
const isShTest = (rel: string): boolean => posix.basename(rel).endsWith('.test.sh');
const isJsTest = (rel: string): boolean => {
  const base = posix.basename(rel);
  return SCRIPT.test(base) && (/\.(test|spec|nightly)\./.test(base) || /(^|\/)tests\/browser\//.test(rel));
};
const isTestFile = (rel: string): boolean => {
  if (/(^|\/)fixtures\//.test(rel)) return false;
  return isJsTest(rel) || isPyTest(rel) || isGoTest(rel) || isSwiftTest(rel) || isShTest(rel);
};
const mustRegister = (rel: string): boolean => {
  const base = posix.basename(rel);
  return SCRIPT.test(base) && /\.(test|spec|nightly)\./.test(base);
};
const nodeDefault = (rel: string): boolean => {
  const base = posix.basename(rel);
  if (!/\.[cm]?[jt]s$/.test(base)) return false;
  return /^(test|.+[.\-_]test)\.[cm]?[jt]s$/.test(base) || /^test-.+\.[cm]?[jt]s$/.test(base) || /(^|\/)test\//.test(rel);
};
const runnerDefault = (rel: string): boolean => /\.(test|spec)\.[cm]?[jt]sx?$/.test(posix.basename(rel));

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

function readJson(file: string): { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly error: string } {
  try { return { ok: true, value: parseJson(readFileSync(file, 'utf8')) }; } catch (e) { return { ok: false, error: message(e) }; }
}

export function globToRegex(glob: string): RegExp {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob.charAt(i);
    if (c === '*') {
      if (glob.charAt(i + 1) === '*') {
        i++;
        if (glob.charAt(i + 1) === '/') { i++; re += '(?:.*/)?'; } else re += '.*';
      } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else if (c === '{') {
      const close = glob.indexOf('}', i);
      if (close < 0) { re += '\\{'; continue; }
      re += `(?:${glob.slice(i + 1, close).split(',').map((s) => esc(s).replace(/\*/g, '[^/]*')).join('|')})`;
      i = close;
    } else re += esc(c);
  }
  return new RegExp(`^${re}$`);
}

/** Split a shell line into segments (&&, ||, ;, |) of unquoted words. */
export function segmentsOf(cmd: string): string[][] {
  const segs: string[][] = [[]];
  let word = '';
  let q = '';
  const endWord = (): void => { if (word) segs[segs.length - 1]?.push(word); word = ''; };
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd.charAt(i);
    if (q) { if (c === q) q = ''; else word += c; continue; }
    if (c === '"' || c === "'") { q = c; continue; }
    if (/\s/.test(c)) { endWord(); continue; }
    if (c === '&' || c === '|' || c === ';') { endWord(); if (cmd.charAt(i + 1) === c) i++; segs.push([]); continue; }
    word += c;
  }
  endWord();
  return segs.filter((s) => s.length > 0);
}

function walk(repo: string, abs: string, files: string[], packageJsons: string[]): void {
  for (const ent of readdirSync(abs, { withFileTypes: true })) {
    const p = join(abs, ent.name);
    if (ent.isDirectory()) { if (!SKIP_DIRS.has(ent.name)) walk(repo, p, files, packageJsons); continue; }
    if (!ent.isFile()) continue;
    const rel = toPosix(relative(repo, p));
    files.push(rel);
    if (ent.name === 'package.json') packageJsons.push(rel);
  }
}

interface WorkflowLine { readonly indent: number; readonly text: string; readonly number: number }

// Group sibling keys before interpreting them so a trailing condition applies to the whole mapping.
// An unindented sequence ("steps:" followed by "- run:" at the same depth) belongs to its key.
function workflowBlocks(lines: WorkflowLine[]): WorkflowLine[][] {
  const blocks: WorkflowLine[][] = [];
  const first = lines[0];
  if (!first) return blocks;
  let block: WorkflowLine[] = [];
  for (const line of lines) {
    if (line.indent === first.indent && /^-(?:\s|$)/.test(line.text) === /^-(?:\s|$)/.test(first.text)) {
      block = [];
      blocks.push(block);
    }
    block.push(line);
  }
  return blocks;
}

function disabled(fields: WorkflowLine[][]): boolean {
  return fields.some(([key]) => /^if:\s*(['"]?)(?:false|\$\{\{\s*false\s*\}\})\1(?:\s+#.*)?$/.test(key?.text ?? ''));
}

function workflowStep(step: WorkflowLine[], file: string, out: Command[]): void {
  const [first, ...rest] = step;
  if (!first) return;
  const prefix = /^-\s*/.exec(first.text)?.[0] ?? '';
  const fields = workflowBlocks(first.text === '-' ? rest : [
    { ...first, indent: first.indent + prefix.length, text: first.text.slice(prefix.length) }, ...rest,
  ]);
  if (disabled(fields)) return;
  const [run, ...body] = fields.find(([key]) => key?.text.startsWith('run:')) ?? [];
  if (!run) return;
  const dir = fields.find(([key]) => key?.text.startsWith('working-directory:'))?.[0]?.text ?? '';
  const cwd = normalize(/^working-directory:\s*['"]?([^'"#\s]+)/.exec(dir)?.[1] ?? '').replace(/^\.\//, '');
  const value = run.text.slice(4).trim();
  const commands = /^[|>][-+]?(?:\s+#.*)?$/.test(value) ? body.map((line) => line.text) : [value];
  for (const cmd of commands) {
    if (cmd) out.push({ cmd, cwd: cwd === '.' ? '' : cwd, source: `.github/workflows/${file}:${run.number}` });
  }
}

function workflowCommands(repo: string, out: Command[]): void {
  const wfDir = join(repo, '.github', 'workflows');
  if (!existsSync(wfDir)) return;
  for (const f of readdirSync(wfDir).filter((n) => /\.ya?ml$/.test(n))) {
    const lines = readFileSync(join(wfDir, f), 'utf8').split('\n')
      .map((line, i) => ({ indent: line.search(/\S/), text: line.trim(), number: i + 1 }))
      .filter((line) => line.text && !line.text.startsWith('#'));
    const jobs = workflowBlocks(lines).find(([key]) => /^jobs:(?:\s+#.*)?$/.test(key?.text ?? ''));
    for (const job of workflowBlocks(jobs?.slice(1) ?? [])) {
      const fields = workflowBlocks(job.slice(1));
      if (disabled(fields)) continue;
      const steps = fields.find(([key]) => key?.text.startsWith('steps:'));
      for (const step of workflowBlocks(steps?.slice(1) ?? [])) workflowStep(step, f, out);
    }
  }
}

interface MakeTarget { readonly deps: readonly string[]; readonly recipes: readonly string[] }
function parseMakefile(file: string): { targets: Map<string, MakeTarget>; first: string } {
  const targets = new Map<string, MakeTarget>();
  let first = '';
  let current = '';
  const text = readFileSync(file, 'utf8').replace(/\\\r?\n/g, ' ');
  for (const raw of text.split('\n')) {
    if (!raw.trim() || /^\s*#/.test(raw)) continue;
    if (raw.startsWith('\t')) {
      if (current) {
        const cur = targets.get(current);
        if (cur) targets.set(current, { deps: cur.deps, recipes: [...cur.recipes, raw.trim().replace(/^[@+-]+/, '')] });
      }
      continue;
    }
    const m = /^([A-Za-z0-9_.-]+)\s*:(?!=)\s*(.*)$/.exec(raw);
    if (!m?.[1]) { current = ''; continue; }
    current = m[1];
    if (current.startsWith('.') || !first) { if (!current.startsWith('.') && !first) first = current; }
    const deps = (m[2] ?? '').split('#')[0]?.trim().split(/\s+/).filter(Boolean) ?? [];
    const prev = targets.get(current);
    targets.set(current, { deps: [...(prev?.deps ?? []), ...deps], recipes: [...(prev?.recipes ?? [])] });
  }
  return { targets, first };
}

function expandMake(
  repo: string, dir: string, requested: readonly string[], source: string, out: Command[], seen: Set<string>,
): void {
  const name = ['Makefile', 'GNUmakefile', 'makefile'].find((n) => existsSync(join(repo, dir, n)));
  if (!name) return;
  const mf = parseMakefile(join(repo, dir, name));
  const queue = requested.length ? [...requested] : mf.first ? [mf.first] : [];
  while (queue.length) {
    const t = queue.shift() ?? '';
    const key = `${dir}/${name}#${t}`;
    if (!t || seen.has(key)) continue;
    seen.add(key);
    const tgt = mf.targets.get(t);
    if (!tgt) continue;
    for (const d of tgt.deps) if (mf.targets.has(d)) queue.push(d);
    for (const r of tgt.recipes) out.push({ cmd: r, cwd: dir, source: `${source} (${name}#${t})` });
  }
}

function collectJsonPaths(val: unknown, out: string[]): void {
  if (typeof val === 'string' && val.includes('.') && !val.includes(' ')) { out.push(normalize(val).replace(/^\.\//, '')); return; }
  if (Array.isArray(val)) { for (const x of val) collectJsonPaths(x, out); return; }
  if (isRecord(val)) { for (const x of Object.values(val)) collectJsonPaths(x, out); }
}

function readRunnerScript(
  repo: string, scriptRel: string, source: string, fileSet: ReadonlySet<string>,
  commands: Command[], seenScripts: Set<string>, uncertainScripts: Map<string, string>,
): void {
  if (seenScripts.has(scriptRel) || !fileSet.has(scriptRel)) return;
  seenScripts.add(scriptRel);
  const abs = join(repo, scriptRel);
  if (statSync(abs).size > 128 * 1024) { uncertainScripts.set(scriptRel, `${source} runs ${scriptRel} (too large to read)`); return; }
  const text = readFileSync(abs, 'utf8');
  if (text.includes('\0')) return;
  const dir = posix.dirname(scriptRel) === '.' ? '' : posix.dirname(scriptRel);
  let foundInv = false;
  for (const m of text.matchAll(/["']([A-Za-z0-9_./-]+\.json)["']/g)) {
    const raw = m[1] ?? '';
    const cand = [normalize(posix.join(dir || '.', raw)), normalize(raw)].map((p) => p.replace(/^\.\//, ''))
      .find((p) => fileSet.has(p));
    if (!cand) continue;
    const parsed = readJson(join(repo, cand));
    if (!parsed.ok) continue;
    const paths: string[] = [];
    collectJsonPaths(parsed.value, paths);
    for (const p of paths) {
      if (fileSet.has(p) && isTestFile(p)) {
        commands.push({ cmd: p, cwd: '', source: `${source} -> ${cand}` });
        foundInv = true;
      }
    }
  }
  const isSh = /\.(?:sh|bash)$/.test(scriptRel) || /^#!.*\b(?:ba)?sh\b/.test(text);
  if (isSh) {
    for (const raw of text.split('\n')) {
      const l = raw.trim();
      if (!l || l.startsWith('#') || /^(?:set|export|local|if|then|elif|else|fi|for|do|done|while|case|esac)\b/.test(l)) continue;
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(l)) continue;
      commands.push({ cmd: l, cwd: dir, source: `${source} -> ${scriptRel}` });
    }
  }
  // A JSON list settles which tests run, unless the script also walks folders: then the list may be only its exceptions.
  // Whatever picks tests says so somewhere: in its text, its name, or the command that starts it. A server does not.
  if (NAMES_TESTS_RE.test(`${source} ${scriptRel} ${text}`) && (foundInv ? WALKS_RE : DYNAMIC_SCRIPT_RE).test(text)) {
    uncertainScripts.set(scriptRel, `${source} runs ${scriptRel} (dynamic runner)`);
  }
}

function readManual(manualFile: string, explicit: boolean, fileSet: ReadonlySet<string>, today: string, failures: string[]): ManualTool[] {
  const manual: ManualTool[] = [];
  if (explicit && !existsSync(manualFile)) failures.push(`manual tools file ${manualFile} not found`);
  if (!existsSync(manualFile)) return manual;
  const raw = readJson(manualFile);
  if (!raw.ok) { failures.push(`manual-tools.json: ${raw.error}`); return manual; }
  const list = Array.isArray(raw.value) ? raw.value : isRecord(raw.value) ? raw.value['tools'] : undefined;
  if (!Array.isArray(list)) { failures.push('manual-tools.json must be an array or { "tools": [...] }'); return manual; }
  for (const t of list as unknown[]) {
    const rec = isRecord(t) ? t : {};
    const str = (k: string): string => { const v = rec[k]; return typeof v === 'string' ? v : ''; };
    const path = normalize(str('path')).replace(/^\.\//, '');
    const missing = ['path', 'owner', 'reason'].filter((k) => !str(k).trim());
    if (missing.length) { failures.push(`manual-tools.json entry "${path || '(no path)'}": missing ${missing.join(', ')}`); continue; }
    if (!fileSet.has(path)) { failures.push(`manual-tools.json entry "${path}": file does not exist (stale registration)`); continue; }
    const expires = rec['expires'];
    if (expires !== undefined && (typeof expires !== 'string' || expires < today)) { failures.push(`manual-tools.json entry "${path}": expired ${JSON.stringify(expires)}`); continue; }
    manual.push({ path, owner: str('owner'), reason: str('reason') });
  }
  return manual;
}

interface CoverCtx {
  readonly repo: string;
  readonly fileSet: ReadonlySet<string>;
  readonly strict: boolean;
  readonly queue: Command[];
  readonly seenMake: Set<string>;
  readonly seenScripts: Set<string>;
  readonly uncertainScripts: Map<string, string>;
  readonly cover: (pred: (f: string) => boolean, source: string) => void;
  readonly markUncertain: (pred: (f: string) => boolean, reason: string) => void;
}
const underDir = (dir: string, f: string): boolean => dir === '' || f === dir || f.startsWith(`${dir}/`);
const dirOfFile = (f: string): string => (posix.dirname(f) === '.' ? '' : posix.dirname(f));

function handlePytest(words: readonly string[], cwd: string, source: string, isDyn: boolean, ctx: CoverCtx): void {
  const argIdx = words.findIndex((w, idx) => posix.basename(w) === 'pytest' || (w === 'pytest' && words[idx - 1] === '-m'));
  const args = words.slice(argIdx + 1);
  const paths: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? '';
    if (/^(?:-k|-m|-c|--ignore|--rootdir|-o|-p)$/.test(a)) { i++; continue; }
    if (a.startsWith('-')) continue;
    paths.push(a.split('::')[0] ?? a);
  }
  if (isDyn) { ctx.markUncertain((f) => underDir(cwd, f) && isPyTest(f), `${source} (dynamic pytest args)`); return; }
  if (!paths.length) { ctx.cover((f) => underDir(cwd, f) && isPyTest(f), `${source} (pytest defaults)`); return; }
  for (const p of paths) {
    const rel = normalize(posix.join(cwd || '.', p)).replace(/^\.\//, '');
    if (/[*?{]/.test(rel)) { const re = globToRegex(rel); ctx.cover((f) => re.test(f) && isPyTest(f), source); }
    else if (ctx.fileSet.has(rel)) ctx.cover((f) => f === rel, source);
    else ctx.cover((f) => underDir(rel.replace(/\/$/, ''), f) && isPyTest(f), `${source} (pytest)`);
  }
}

function handleUnittest(words: readonly string[], utIdx: number, cwd: string, source: string, isDyn: boolean, ctx: CoverCtx): void {
  const args = words.slice(utIdx + 1);
  if (isDyn) { ctx.markUncertain((f) => underDir(cwd, f) && isPyTest(f), `${source} (dynamic unittest args)`); return; }
  if (args[0] === 'discover' || args.length === 0) {
    let startDir = cwd;
    let pat = 'test*.py';
    for (let i = args[0] === 'discover' ? 1 : 0; i < args.length; i++) {
      const a = args[i] ?? '';
      if ((a === '-s' || a === '--start-directory') && args[i + 1]) startDir = normalize(posix.join(cwd || '.', args[++i] ?? ''));
      else if ((a === '-p' || a === '--pattern') && args[i + 1]) pat = args[++i] ?? pat;
    }
    const dir = startDir === '.' ? '' : startDir;
    const re = globToRegex(pat);
    ctx.cover((f) => underDir(dir, f) && isPyTest(f) && re.test(posix.basename(f)), `${source} (unittest discover)`);
    return;
  }
  for (const a of args.filter((x) => !x.startsWith('-'))) {
    const asPath = normalize(posix.join(cwd || '.', a.endsWith('.py') ? a : `${a.replace(/\./g, '/')}.py`)).replace(/^\.\//, '');
    if (ctx.fileSet.has(asPath)) ctx.cover((f) => f === asPath, source);
  }
}

function handleGoTest(words: readonly string[], goIdx: number, cwd: string, source: string, ctx: CoverCtx): void {
  const pkgs = words.slice(goIdx + 2).filter((w) => !w.startsWith('-'));
  if (!pkgs.length) { ctx.cover((f) => isGoTest(f) && dirOfFile(f) === cwd, `${source} (go test)`); return; }
  for (const p of pkgs) {
    if (p === './...' || p === '...') { ctx.cover((f) => underDir(cwd, f) && isGoTest(f), `${source} (go test ./...)`); continue; }
    if (p.endsWith('/...')) {
      const d = normalize(posix.join(cwd || '.', p.slice(0, -4))).replace(/^\.\//, '');
      ctx.cover((f) => underDir(d === '.' ? '' : d, f) && isGoTest(f), `${source} (go test)`);
    } else {
      const d = normalize(posix.join(cwd || '.', p)).replace(/^\.\//, '');
      ctx.cover((f) => isGoTest(f) && dirOfFile(f) === (d === '.' ? '' : d), `${source} (go test)`);
    }
  }
}

function applySegment(words: readonly string[], cwd: string, source: string, ctx: CoverCtx): string {
  const first = words[0] ?? '';
  const second = words[1] ?? '';
  if (first === 'cd' && second) return normalize(posix.join(cwd || '.', second));
  const baseFirst = posix.basename(first);
  if (baseFirst === 'make') {
    let makeDir = cwd;
    const targets: string[] = [];
    for (let i = 1; i < words.length; i++) {
      const w = words[i] ?? '';
      if ((w === '-C' || w === '--directory') && words[i + 1]) { makeDir = normalize(posix.join(cwd || '.', words[++i] ?? '')); continue; }
      if (!w.startsWith('-') && !w.includes('=')) targets.push(w);
    }
    expandMake(ctx.repo, makeDir === '.' ? '' : makeDir, targets, source, ctx.queue, ctx.seenMake);
    return cwd;
  }
  const scriptIdx = /^(?:bash|sh|python3?|node)$/.test(baseFirst) ? 1 : 0;
  const scriptTok = words[scriptIdx] ?? '';
  if (scriptTok && !scriptTok.startsWith('-') && (scriptTok.includes('/') || /\.(?:sh|bash|py)$/.test(scriptTok))) {
    const scriptRel = normalize(posix.join(cwd || '.', scriptTok)).replace(/^\.\//, '');
    if (!scriptRel.startsWith('..') && ctx.fileSet.has(scriptRel) && !isTestFile(scriptRel)) {
      readRunnerScript(ctx.repo, scriptRel, source, ctx.fileSet, ctx.queue, ctx.seenScripts, ctx.uncertainScripts);
    }
  }
  const isDyn = DYNAMIC_RE.test(words.join(' '));
  if (words.some((w, idx) => posix.basename(w) === 'pytest' || (w === '-m' && words[idx + 1] === 'pytest'))) {
    handlePytest(words, cwd, source, isDyn, ctx);
    return cwd;
  }
  const utIdx = words.findIndex((w, idx) => posix.basename(w) === 'unittest' || (w === 'unittest' && words[idx - 1] === '-m'));
  if (utIdx >= 0) { handleUnittest(words, utIdx, cwd, source, isDyn, ctx); return cwd; }
  const goIdx = words.findIndex((w) => posix.basename(w) === 'go');
  if (goIdx >= 0 && words[goIdx + 1] === 'test') { handleGoTest(words, goIdx, cwd, source, ctx); return cwd; }
  const swIdx = words.findIndex((w) => posix.basename(w) === 'swift');
  if (swIdx >= 0 && words[swIdx + 1] === 'test') {
    ctx.cover((f) => underDir(cwd ? `${cwd}/Tests` : 'Tests', f) && isSwiftTest(f), `${source} (swift test)`);
    return cwd;
  }
  let named = false;
  for (let w of words) {
    if (w.startsWith('-')) { const eq = w.indexOf('='); if (eq < 0) continue; w = w.slice(eq + 1); }
    if (!(w.includes('/') || w.includes('*') || TEST_EXT.test(w))) continue;
    const rel = posix.normalize(posix.join(cwd || '.', w)).replace(/^\.\//, '');
    if (rel.startsWith('..')) continue;
    named = true;
    if (/[*?{]/.test(rel)) { const re = globToRegex(rel); ctx.cover((f) => re.test(f), source); }
    else if (ctx.fileSet.has(rel)) ctx.cover((f) => f === rel, source);
    else ctx.cover((f) => underDir(rel.replace(/\/$/, ''), f), source);
  }
  if (isDyn && words.some((w) => /(^|\/)(node|vitest|jest|playwright|bash|sh|bats)$/.test(w))) {
    ctx.markUncertain((f) => underDir(cwd, f), `${source} (dynamic command)`);
    return cwd;
  }
  if (named || ctx.strict) return cwd;
  const runnerAt = words.findIndex((w) => /(^|\/)(node|vitest|jest|playwright)$/.test(w));
  if (runnerAt < 0) return cwd;
  const rest = words.slice(runnerAt);
  const head = rest[0] ?? '';
  if (head.endsWith('node') && rest.includes('--test')) {
    ctx.cover((f) => underDir(cwd, f) && nodeDefault(posix.relative(cwd || '.', f)), `${source} (node --test defaults)`);
  } else if (/(vitest|jest)$/.test(head) || (head.endsWith('playwright') && rest[1] === 'test')) {
    ctx.cover((f) => underDir(cwd, f) && runnerDefault(f), `${source} (${posix.basename(head)} defaults)`);
  }
  return cwd;
}

export function inspect(opt: Options): Report {
  const repo = resolve(opt.repo);
  const files: string[] = [];
  const packageJsons: string[] = [];
  walk(repo, repo, files, packageJsons);
  const fileSet = new Set(files);
  const testFiles = files.filter(isTestFile).toSorted();
  const failures: string[] = [];
  const commands: Command[] = [];

  for (const pj of packageJsons) {
    const data = readJson(join(repo, pj));
    if (!data.ok) { failures.push(`${pj}: not JSON (${data.error})`); continue; }
    const scripts = isRecord(data.value) && isRecord(data.value['scripts']) ? data.value['scripts'] : {};
    const dir = posix.dirname(pj) === '.' ? '' : posix.dirname(pj);
    for (const [name, cmd] of Object.entries(scripts)) if (typeof cmd === 'string') commands.push({ cmd, cwd: dir, source: `${pj}#${name}` });
  }
  workflowCommands(repo, commands);
  const manifests = opt.manifests.map((m) => resolve(m));
  if (existsSync(join(repo, 'siso-tests.json'))) manifests.push(join(repo, 'siso-tests.json'));
  for (const mf of manifests) {
    const data = readJson(mf);
    if (!data.ok) { failures.push(`manifest ${mf}: ${data.error}`); continue; }
    const list = isRecord(data.value) ? data.value['commands'] : undefined;
    if (!Array.isArray(list)) { failures.push(`manifest ${mf}: needs a "commands" array`); continue; }
    const base = toPosix(relative(repo, dirname(mf)));
    for (const c of list as unknown[]) {
      const cmd = typeof c === 'string' ? c : isRecord(c) ? c['cmd'] : undefined;
      if (typeof cmd !== 'string') { failures.push(`manifest ${mf}: bad command entry`); continue; }
      const cwdField = isRecord(c) && typeof c['cwd'] === 'string' && c['cwd'] ? c['cwd'] : '.';
      commands.push({ cmd, cwd: normalize(posix.join(base, cwdField)), source: toPosix(relative(repo, mf)) });
    }
  }
  for (const [i, cmd] of opt.runs.entries()) commands.push({ cmd, cwd: '', source: `--run #${i + 1}` });

  const covered = new Map<string, string>();
  const uncertain = new Map<string, string>();
  const cover = (pred: (f: string) => boolean, source: string): void => {
    for (const f of testFiles) if (!covered.has(f) && pred(f)) covered.set(f, source);
  };
  const markUncertain = (pred: (f: string) => boolean, reason: string): void => {
    for (const f of testFiles) if (!covered.has(f) && !uncertain.has(f) && pred(f)) uncertain.set(f, reason);
  };
  const ctx: CoverCtx = {
    repo, fileSet, strict: opt.strict, queue: [...commands],
    seenMake: new Set<string>(), seenScripts: new Set<string>(), uncertainScripts: new Map<string, string>(),
    cover, markUncertain,
  };
  for (let qi = 0; qi < ctx.queue.length && qi < 4000; qi++) {
    const item = ctx.queue[qi];
    if (!item) continue;
    let cwd = item.cwd;
    for (const words of segmentsOf(item.cmd)) cwd = applySegment(words, cwd, item.source, ctx);
  }
  for (const [, reason] of ctx.uncertainScripts) markUncertain(() => true, reason);

  const manual = readManual(opt.manual ? resolve(opt.manual) : join(repo, 'manual-tools.json'), opt.manual !== undefined, fileSet, opt.today, failures);
  for (const m of manual) if (!covered.has(m.path)) { covered.set(m.path, `manual-tools.json (owner ${m.owner})`); uncertain.delete(m.path); }

  const orphans = testFiles.filter((f) => !covered.has(f) && !uncertain.has(f));
  for (const o of orphans) failures.push(`orphan test file: ${o} (no command runs it and manual-tools.json does not list it)`);
  const empty = testFiles.filter((f) => mustRegister(f) && !REGISTERS.test(readFileSync(join(repo, f), 'utf8')));
  for (const e of empty) failures.push(`empty test file: ${e} (registers zero tests)`);
  return {
    schema: 'siso.every-test-runs/1',
    generatedAt: new Date().toISOString(),
    repo,
    tree: opt.tree ?? null,
    ok: failures.length === 0,
    testFiles: testFiles.length,
    commands: ctx.queue.length,
    covered: Object.fromEntries(testFiles.filter((f) => covered.has(f)).map((f) => [f, covered.get(f) ?? ''])),
    uncertain: Object.fromEntries(testFiles.filter((f) => uncertain.has(f)).map((f) => [f, uncertain.get(f) ?? ''])),
    manual,
    orphans,
    empty,
    failures,
  };
}

function usage(msg?: string): never {
  if (msg) process.stderr.write(`siso-every-test-runs: ${msg}\n`);
  process.stderr.write(`${USAGE}\n`);
  process.exit(2);
}

function main(): void {
  let values;
  try {
    values = parseArgs({
      options: {
        repo: { type: 'string', default: '.' }, manual: { type: 'string' }, manifest: { type: 'string', multiple: true, default: [] },
        run: { type: 'string', multiple: true, default: [] }, strict: { type: 'boolean', default: false },
        today: { type: 'string', default: new Date().toISOString().slice(0, 10) }, json: { type: 'boolean', default: false },
        check: { type: 'boolean', default: false }, out: { type: 'string' }, tree: { type: 'string' },
      },
    }).values;
  } catch (e) { return usage(message(e)); }
  const repo = resolve(values.repo);
  if (!existsSync(repo) || !statSync(repo).isDirectory()) return usage(`--repo ${repo} is not a directory`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(values.today)) return usage('--today must be YYYY-MM-DD');
  const report = inspect({ repo, ...(values.manual === undefined ? {} : { manual: values.manual }), manifests: values.manifest, runs: values.run, strict: values.strict, today: values.today, ...(values.tree === undefined ? {} : { tree: values.tree }) });
  if (values.out !== undefined) {
    mkdirSync(dirname(resolve(values.out)), { recursive: true });
    writeFileSync(resolve(values.out), `${JSON.stringify(report, null, 2)}\n`);
  }
  if (values.json) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  else {
    const lines: string[] = [];
    for (const o of report.orphans) lines.push(`ORPHAN ${o}`);
    for (const [f, why] of Object.entries(report.uncertain)) lines.push(`CANNOT-TELL ${f} (${why})`);
    for (const e of report.empty) lines.push(`EMPTY ${e}`);
    for (const f of report.failures.filter((x) => !x.startsWith('orphan') && !x.startsWith('empty'))) lines.push(`FAIL: ${f}`);
    const ct = Object.keys(report.uncertain).length;
    const ranCount = report.testFiles - report.orphans.length - ct;
    lines.push(`${ranCount}/${report.testFiles} test files run by ${report.commands} commands (${report.manual.length} manual, ${ct} cannot tell)`);
    lines.push(report.ok ? 'EVERY-TEST-RUNS: PASS' : 'EVERY-TEST-RUNS: FAIL');
    process.stdout.write(`${lines.join('\n')}\n`);
  }
  process.exitCode = report.ok ? 0 : 1;
}

if (process.argv[1] && realpathSync(resolve(process.argv[1])) === fileURLToPath(import.meta.url)) main();
