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
// Test files: *.test.*, *.spec.*, *.nightly.* (js/ts family) and any script under a tests/browser/ folder. Anything
// under a fixtures/ folder is data, not a test. A *.test.*, *.spec.* or *.nightly.* file must also contain at least
// one test( / it( / describe( / suite( call (zero registered tests is a failure).
// Runnable commands come from every package.json "scripts" (this is where the repo's test globs live: `npm test` and
// the opt-in `npm run crucible` suite), .github/workflows/*.yml run lines, siso-tests.json at the repo root, each
// --manifest ({ "commands": ["cmd" | { "cmd", "cwd" }] }) and each --run "cmd" (an ad hoc command from the repo root).
// A command covers a file when one of its arguments names it: an exact path, a folder above it or a glob
// (*, **, ?, {a,b}), resolved from the command's folder (cd X && ... is followed). A bare `node --test` covers
// Node's default test patterns under its folder; bare vitest / jest / playwright test cover *.test.* and *.spec.*
// under theirs. --strict turns those defaults off, so every file must be named.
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
  readonly manual: readonly ManualTool[];
  readonly orphans: readonly string[];
  readonly empty: readonly string[];
  readonly failures: readonly string[];
}
export interface Options { readonly repo: string; readonly manual?: string; readonly manifests: readonly string[]; readonly runs: readonly string[]; readonly strict: boolean; readonly today: string; readonly tree?: string }

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'coverage', '.next', '.turbo', '.cache', '.wrangler', 'out', '.out', '.siso', 'scratch']);
const SCRIPT = /\.[cm]?[jt]sx?$/;
const REGISTERS = /(^|[^\w.])(test|it|describe|suite)(\.\w+)?\s*\(/;
const toPosix = (p: string): string => p.split(sep).join('/');
const esc = (s: string): string => s.replace(/[.+^$()|[\]\\]/g, '\\$&');
const normalize = (p: string): string => posix.normalize(p).replace(/^\.$/, '');

const isTestFile = (rel: string): boolean => {
  const base = posix.basename(rel);
  if (!SCRIPT.test(base) || /(^|\/)fixtures\//.test(rel)) return false;
  return /\.(test|spec|nightly)\./.test(base) || /(^|\/)tests\/browser\//.test(rel);
};
const mustRegister = (rel: string): boolean => /\.(test|spec|nightly)\./.test(posix.basename(rel));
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

function workflowCommands(repo: string, out: Command[]): void {
  const wfDir = join(repo, '.github', 'workflows');
  if (!existsSync(wfDir)) return;
  for (const f of readdirSync(wfDir).filter((n) => /\.ya?ml$/.test(n))) {
    const lines = readFileSync(join(wfDir, f), 'utf8').split('\n');
    for (const [i, line] of lines.entries()) {
      const m = /^(\s*)-?\s*run:\s*(.*)$/.exec(line);
      if (!m) continue;
      const indent = (m[1] ?? '').length;
      const rest = m[2] ?? '';
      const body: string[] = [];
      if (/^[|>][-+]?\s*$/.test(rest)) {
        for (let j = i + 1; j < lines.length; j++) {
          const l = lines[j] ?? '';
          if (l.trim() !== '' && l.search(/\S/) <= indent) break;
          body.push(l);
        }
      } else body.push(rest);
      for (const cmd of body.map((l) => l.trim()).filter((l) => l && !l.startsWith('#'))) out.push({ cmd, cwd: '', source: `.github/workflows/${f}:${i + 1}` });
    }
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
  const cover = (pred: (f: string) => boolean, source: string): void => { for (const f of testFiles) if (!covered.has(f) && pred(f)) covered.set(f, source); };
  const under = (dir: string, f: string): boolean => dir === '' || f === dir || f.startsWith(`${dir}/`);
  for (const { cmd, cwd: startCwd, source } of commands) {
    let cwd = startCwd;
    for (const words of segmentsOf(cmd)) {
      const first = words[0];
      const second = words[1];
      if (first === 'cd' && second) { cwd = normalize(posix.join(cwd || '.', second)); continue; }
      let named = false;
      for (let w of words) {
        if (w.startsWith('-')) { const eq = w.indexOf('='); if (eq < 0) continue; w = w.slice(eq + 1); }
        if (!(w.includes('/') || w.includes('*') || SCRIPT.test(w))) continue;
        const rel = posix.normalize(posix.join(cwd || '.', w)).replace(/^\.\//, '');
        if (rel.startsWith('..')) continue;
        named = true;
        if (/[*?{]/.test(rel)) { const re = globToRegex(rel); cover((f) => re.test(f), source); }
        else if (fileSet.has(rel)) cover((f) => f === rel, source);
        else cover((f) => under(rel.replace(/\/$/, ''), f), source);
      }
      if (named || opt.strict) continue;
      const runnerAt = words.findIndex((w) => /(^|\/)(node|vitest|jest|playwright)$/.test(w));
      if (runnerAt < 0) continue;
      const rest = words.slice(runnerAt);
      const head = rest[0] ?? '';
      const dirOk = (f: string): boolean => under(cwd, f);
      if (head.endsWith('node') && rest.includes('--test')) cover((f) => dirOk(f) && nodeDefault(posix.relative(cwd || '.', f)), `${source} (node --test defaults)`);
      else if (/(vitest|jest)$/.test(head) || (head.endsWith('playwright') && rest[1] === 'test')) cover((f) => dirOk(f) && runnerDefault(f), `${source} (${posix.basename(head)} defaults)`);
    }
  }

  const manual = readManual(opt.manual ? resolve(opt.manual) : join(repo, 'manual-tools.json'), opt.manual !== undefined, fileSet, opt.today, failures);
  for (const m of manual) if (!covered.has(m.path)) covered.set(m.path, `manual-tools.json (owner ${m.owner})`);

  const orphans = testFiles.filter((f) => !covered.has(f));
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
    commands: commands.length,
    covered: Object.fromEntries(testFiles.filter((f) => covered.has(f)).map((f) => [f, covered.get(f) ?? ''])),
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
    for (const e of report.empty) lines.push(`EMPTY ${e}`);
    for (const f of report.failures.filter((x) => !x.startsWith('orphan') && !x.startsWith('empty'))) lines.push(`FAIL: ${f}`);
    lines.push(`${report.testFiles - report.orphans.length}/${report.testFiles} test files run by ${report.commands} commands (${report.manual.length} manual)`);
    lines.push(report.ok ? 'EVERY-TEST-RUNS: PASS' : 'EVERY-TEST-RUNS: FAIL');
    process.stdout.write(`${lines.join('\n')}\n`);
  }
  process.exitCode = report.ok ? 0 : 1;
}

if (process.argv[1] && realpathSync(resolve(process.argv[1])) === fileURLToPath(import.meta.url)) main();
