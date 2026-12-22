#!/usr/bin/env node
// siso-basics: diff-scoped checks for any repository in any language (zero npm dependencies, Node >= 22.18).
// Checks: (1) secrets via pinned gitleaks (redacted), (2) new unrun test files via siso-every-test-runs,
// (3) workflow physics on touched workflows, (4) merge-conflict markers and blob size cap.
// Exit 0 = clean (or findings in --mode report), 1 = blocking findings, 2 = could not check.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { field, parseJson } from '../packages/contract/contract.api.ts';
import { checkWorkflowPhysics } from '../packages/gates/index.ts';
import { inspectEveryTestRuns as inspectTests } from '../packages/truth/index.ts';

export type CheckId = 'secrets' | 'tests' | 'workflows' | 'hygiene';
export type Severity = 'error' | 'warning' | 'info';
export interface BasicFinding {
  readonly check: CheckId;
  readonly severity: Severity;
  readonly rule: string;
  readonly file: string;
  readonly line: number;
  readonly message: string;
  readonly fix: string;
}
export interface BasicReport {
  readonly schema: 'siso.basics/1';
  readonly repo: string;
  readonly base: string;
  readonly head: string;
  readonly mode: 'block' | 'report';
  readonly blobCap: number;
  readonly exit: 0 | 1 | 2;
  readonly errors: readonly string[];
  readonly findings: readonly BasicFinding[];
  readonly durationMs: number;
}
export interface RunOptions {
  readonly repo: string;
  readonly base: string;
  readonly blobCap?: number;
  readonly mode?: 'block' | 'report';
  readonly gitleaksConfig?: string;
  readonly gitleaksBin?: string;
}

const DEFAULT_GITLEAKS_CONFIG = join(dirname(fileURLToPath(import.meta.url)), '..', '.github', 'basics-gitleaks.toml');
const PIN_SHA40 = /^[0-9a-f]{40}$/;
/** Written by a package manager, so their size is not a choice the pull request made. */
const LOCKFILES: ReadonlySet<string> = new Set([
  'package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lock', 'bun.lockb',
  'uv.lock', 'poetry.lock', 'Cargo.lock', 'go.sum', 'Package.resolved',
]);
/** Per file, bytes added by one pull request. Pictures and bundles fit; a database dump or build output does not. */
const BLOB_CAP = 2 * 1024 * 1024;
const WF_RE = /^\.github\/workflows\/[^/]+\.ya?ml$/;
const NOT_PR_IF_RE = /github\.event_name\s*!=\s*['"]pull_request['"]/;
const USAGE = 'usage: siso-basics.ts --repo DIR --base SHA [--blob-cap BYTES] [--mode block|report] [--gitleaks-config FILE] [--summary FILE] [--json]';

const git = (repo: string, args: string[]) =>
  spawnSync('git', args, { cwd: repo, encoding: 'utf8', maxBuffer: 64 << 20, timeout: 60_000 });

const lineStr = (err: unknown): string => (err instanceof Error ? err.message : String(err));

function parseAddedLines(diffText: string): { lines: Map<string, Set<number>>; text: Map<string, Array<{ line: number; text: string }>> } {
  const lines = new Map<string, Set<number>>();
  const text = new Map<string, Array<{ line: number; text: string }>>();
  let file = '';
  let newLine = 0;
  for (const raw of diffText.split('\n')) {
    if (raw.startsWith('+++ ')) {
      const target = raw.slice(4);
      file = target === '/dev/null' ? '' : target.replace(/^b\//, '');
      continue;
    }
    if (!file) continue;
    const h = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
    if (h) { newLine = Number(h[1]); continue; }
    if (raw.startsWith('+') && !raw.startsWith('+++')) {
      let s = lines.get(file);
      if (!s) { s = new Set(); lines.set(file, s); }
      s.add(newLine);
      let arr = text.get(file);
      if (!arr) { arr = []; text.set(file, arr); }
      arr.push({ line: newLine, text: raw.slice(1) });
      newLine++;
    } else if (!raw.startsWith('-') && !raw.startsWith('\\') && newLine > 0) {
      newLine++;
    }
  }
  return { lines, text };
}

function checkSecrets(
  repo: string, base: string, head: string, cfgPath: string, bin: string, findings: BasicFinding[], errors: string[],
): void {
  if (!existsSync(cfgPath)) { errors.push(`secrets: gitleaks config not found: ${cfgPath}`); return; }
  const ver = spawnSync(bin, ['version'], { encoding: 'utf8', timeout: 15_000 });
  if (ver.status !== 0 || !ver.stdout.trim()) { errors.push(`secrets: gitleaks binary unavailable (${bin})`); return; }
  if (base === head) return;
  const args = [
    'git', '--no-banner', '--no-color', '--redact', '--exit-code', '9', '--log-level', 'error',
    '--report-format', 'json', '--report-path', '-', '--config', cfgPath, `--log-opts=${base}..${head}`, repo,
  ];
  const r = spawnSync(bin, args, { encoding: 'utf8', maxBuffer: 64 << 20, timeout: 120_000 });
  if (r.status === 0) return;
  if (r.status !== 9) {
    errors.push(`secrets: gitleaks failed (exit ${String(r.status)}): ${(r.stderr || r.stdout).trim().slice(0, 200)}`);
    return;
  }
  const idx = r.stdout.indexOf('[');
  if (idx < 0) { errors.push('secrets: gitleaks returned exit 9 with unreadable report'); return; }
  let doc: unknown;
  try { doc = parseJson(r.stdout.slice(idx)); } catch (e) { errors.push(`secrets: invalid gitleaks JSON (${lineStr(e)})`); return; }
  if (!Array.isArray(doc) || doc.length === 0) { errors.push('secrets: gitleaks returned empty/invalid findings array'); return; }
  for (const item of doc) {
    const text = (key: string, otherwise: string): string => { const v = field(item, key); return typeof v === 'string' ? v : otherwise; };
    const file = text('File', 'unknown');
    const line = Number(field(item, 'StartLine') ?? 1);
    const rule = text('RuleID', 'secret');
    findings.push({
      check: 'secrets', severity: 'error', rule: `secrets/${rule}`, file, line: Number.isFinite(line) && line > 0 ? line : 1,
      message: `possible secret (${rule}) in PR commit (value redacted)`,
      fix: 'Remove it from the PR, rotate it if real, and read credentials from environment/secrets instead.',
    });
  }
}

function checkTests(repo: string, addedFiles: ReadonlySet<string>, findings: BasicFinding[], errors: string[]): void {
  let rep;
  try {
    rep = inspectTests({ repo, manifests: [], runs: [], strict: false, today: new Date().toISOString().slice(0, 10) });
  } catch (e) {
    errors.push(`tests: failed to scan test files (${lineStr(e)})`);
    return;
  }
  for (const o of rep.orphans) {
    const isNew = addedFiles.has(o);
    findings.push({
      check: 'tests', severity: isNew ? 'error' : 'warning', rule: isNew ? 'tests/new-orphan' : 'tests/existing-orphan',
      file: o, line: 1,
      message: isNew ? 'new test file is not run by any CI/package/Makefile/runner command' : 'pre-existing unrun test file (warning only)',
      fix: 'Wire it into CI/package.json/Makefile/runner script, or add { path, owner, reason } to manual-tools.json.',
    });
  }
  for (const [f, why] of Object.entries(rep.uncertain)) {
    findings.push({
      check: 'tests', severity: 'info', rule: 'tests/cannot-tell', file: f, line: 1,
      message: `cannot tell whether a runner covers this test (${why})`,
      fix: 'No failure. Optionally name it explicitly in CI or manual-tools.json if it should be tracked.',
    });
  }
  for (const bad of rep.failures) {
    if (bad.startsWith('orphan ') || bad.startsWith('empty ')) continue;
    const isNew = addedFiles.has('manual-tools.json');
    findings.push({
      check: 'tests', severity: isNew ? 'error' : 'warning', rule: 'tests/waiver-invalid',
      file: 'manual-tools.json', line: 1, message: bad,
      fix: 'Fix the invalid or expired manual-tools.json entry (needs path, owner, reason, and existing file).',
    });
  }
}

function isTsRepo(repo: string): boolean {
  if (existsSync(join(repo, 'tsconfig.json'))) return true;
  const r = git(repo, ['ls-files', '--', '*.ts', '*.tsx', '*.mts', '*.cts']);
  return r.status === 0 && r.stdout.trim() !== '';
}

function workflowReadable(absPath: string): { ok: true; text: string } | { ok: false; error: string } {
  let buf: Buffer;
  try { buf = readFileSync(absPath); } catch (e) { return { ok: false, error: lineStr(e) }; }
  if (buf.includes(0)) return { ok: false, error: 'binary content (contains NUL byte)' };
  let text: string;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(buf); } catch { return { ok: false, error: 'invalid UTF-8 encoding' }; }
  if (text.trim() === '') return { ok: false, error: 'empty workflow file' };
  if (/^\t+/m.test(text)) return { ok: false, error: 'leading tab indentation (invalid YAML)' };
  if (!/^(?:on|jobs):/m.test(text) && !/^["']on["']:/m.test(text)) return { ok: false, error: 'missing top-level on: or jobs: section' };
  return { ok: true, text };
}

function checkExtraWorkflowRules(
  file: string, text: string, added: boolean, touched: ReadonlySet<number>, findings: BasicFinding[], coveredLines: ReadonlySet<number>,
): void {
  const lines = text.split('\n');
  const inTouch = (line: number): boolean => added || touched.has(line);
  const hasPrTrigger = /^\s{2}pull_request(?::|\s|$)|^on:.*\bpull_request\b/m.test(text);
  const hasPrTarget = /^\s{2}pull_request_target(?::|\s|$)|^on:.*\bpull_request_target\b/m.test(text);
  const jobsIdx = lines.findIndex((l) => /^jobs:\s*(?:#.*)?$/.test(l));
  const topLines = jobsIdx >= 0 ? lines.slice(0, jobsIdx) : lines;
  for (let i = 0; i < topLines.length; i++) {
    const raw = (topLines[i] ?? '').replace(/\s+#.*$/, '');
    const ln = i + 1;
    if (!inTouch(ln)) continue;
    if (/\bpull_request_target\b/.test(raw)) {
      findings.push({
        check: 'workflows', severity: 'error', rule: 'workflows/pull-request-target', file, line: ln,
        message: 'pull_request_target runs with write access and repository secrets near pull request code',
        fix: 'Use pull_request with permissions: contents: read instead.',
      });
    }
    if (/^permissions:\s*write-all\b/.test(raw) || /^\s+[a-z-]+:\s*write\b/.test(raw)) {
      if (hasPrTrigger || hasPrTarget) {
        findings.push({
          check: 'workflows', severity: 'error', rule: 'workflows/pr-write-permission', file, line: ln,
          message: 'workflow triggered by pull request grants write permission',
          fix: 'Set top-level permissions: contents: read and grant write only on trusted push jobs.',
        });
      }
    }
  }
  for (let i = 0; i < lines.length; i++) {
    const ln = i + 1;
    if (!inTouch(ln)) continue;
    const raw = (lines[i] ?? '').replace(/\s+#.*$/, '');
    const uses = /^\s*(?:-\s+)?uses:\s*['"]?([^'"\s]+)['"]?\s*$/.exec(raw);
    if (uses?.[1]) {
      const ref = uses[1];
      const local = ref.startsWith('./') || /^docker:\/\/[^@]+@sha256:[0-9a-f]{64}$/.test(ref);
      const at = ref.lastIndexOf('@');
      if (!local && (at < 0 || !PIN_SHA40.test(ref.slice(at + 1))) && !coveredLines.has(ln)) {
        findings.push({
          check: 'workflows', severity: 'error', rule: 'workflows/unpinned-action', file, line: ln,
          message: `action "${ref}" is not pinned to a full 40-character commit SHA`,
          fix: 'Pin to owner/action@<40-hex-sha> # vX.Y.Z.',
        });
      }
    }
  }
  if (jobsIdx < 0) return;
  const heads: Array<{ name: string; idx: number }> = [];
  for (let i = jobsIdx + 1; i < lines.length; i++) {
    const l = lines[i] ?? '';
    if (!l.trim() || /^\s*#/.test(l)) continue;
    if (!l.startsWith(' ')) break;
    const m = /^ {2}([A-Za-z0-9_-]+):\s*(?:#.*)?$/.exec(l);
    if (m?.[1]) heads.push({ name: m[1], idx: i });
  }
  for (const [hi, h] of heads.entries()) {
    const endIdx = heads[hi + 1]?.idx ?? lines.length;
    const block = lines.slice(h.idx + 1, endIdx);
    const hasTimeout = block.some((l) => /^ {4}timeout-minutes:\s*/.test(l.replace(/\s+#.*$/, '')));
    const jobIf = block.find((l) => /^ {4}if:\s*/.test(l)) ?? '';
    const prJob = (hasPrTrigger || hasPrTarget) && !NOT_PR_IF_RE.test(jobIf);
    const jobTouched = added || [...touched].some((ln) => ln >= h.idx + 1 && ln <= endIdx);
    if (!hasTimeout && jobTouched) {
      const headTouched = added || touched.has(h.idx + 1);
      if (!coveredLines.has(h.idx + 1)) {
        findings.push({
          check: 'workflows', severity: headTouched ? 'error' : 'warning', rule: 'workflows/missing-timeout',
          file, line: h.idx + 1,
          message: `job "${h.name}" omits timeout-minutes (defaults to 360 min)`,
          fix: 'Add `timeout-minutes: 15` (or <= 30) to the job.',
        });
      }
    }
    if (prJob) {
      for (let j = h.idx + 1; j < endIdx; j++) {
        const ln = j + 1;
        if (!inTouch(ln)) continue;
        const raw = (lines[j] ?? '').replace(/\s+#.*$/, '');
        if (/^ {4}permissions:\s*write-all\b/.test(raw) || /^ {6}[a-z-]+:\s*write\b/.test(raw)) {
          findings.push({
            check: 'workflows', severity: 'error', rule: 'workflows/pr-write-permission', file, line: ln,
            message: `pull_request job "${h.name}" grants write permission`,
            fix: 'Use permissions: contents: read for pull request jobs.',
          });
        }
      }
    }
  }
}

function checkWorkflows(
  repo: string, base: string, addedFiles: ReadonlySet<string>, addedMap: ReadonlyMap<string, Set<number>>,
  findings: BasicFinding[], errors: string[],
): void {
  const diff = git(repo, ['diff', '--name-only', '--diff-filter=AMR', '-z', base, 'HEAD', '--', '.github/workflows']);
  if (diff.status !== 0) { errors.push(`workflows: git diff failed: ${diff.stderr.trim()}`); return; }
  const wfs = diff.stdout.split('\0').filter((f) => WF_RE.test(f));
  if (!wfs.length) return;
  const tsRepo = isTsRepo(repo);
  for (const rel of wfs) {
    const abs = join(repo, rel);
    const read = workflowReadable(abs);
    if (!read.ok) { errors.push(`workflows: unreadable workflow ${rel}: ${read.error}`); continue; }
    const isNew = addedFiles.has(rel);
    const touched = addedMap.get(rel) ?? new Set<number>();
    const coveredLines = new Set<number>();
    for (const f of checkWorkflowPhysics(rel, read.text)) {
      if (!tsRepo && f.rule === 'ci-physics/missing-compile-cache') continue;
      if (!isNew && !touched.has(f.line)) continue;
      if (f.rule === 'ci-physics/floating-action-ref' || f.rule === 'ci-physics/pr-slow-tier') coveredLines.add(f.line);
      // How slow a repo's own checks are is its owner's call: say it, do not block on it.
      const severity = f.rule === 'ci-physics/pr-slow-tier' ? 'warning' : 'error';
      findings.push({ check: 'workflows', severity, rule: f.rule, file: f.file, line: f.line, message: f.message, fix: f.fix });
    }
    checkExtraWorkflowRules(rel, read.text, isNew, touched, findings, coveredLines);
  }
}

function checkHygiene(
  repo: string, base: string, blobCap: number, addedFiles: ReadonlySet<string>,
  addedText: ReadonlyMap<string, Array<{ line: number; text: string }>>, findings: BasicFinding[], errors: string[],
): void {
  for (const [file, entries] of addedText) {
    const hasOpen = entries.some((e) => /^(?:<{7} |>{7} )/.test(e.text));
    for (const e of entries) {
      if (/^(?:<{7} |>{7} |\|{7} )/.test(e.text) || (hasOpen && /^={7}$/.test(e.text))) {
        findings.push({
          check: 'hygiene', severity: 'error', rule: 'hygiene/conflict-marker', file, line: e.line,
          message: 'leftover merge-conflict marker in added line',
          fix: 'Resolve the conflict and remove the <<<<<<< / ======= / >>>>>>> marker lines.',
        });
      }
    }
  }
  const changed = git(repo, ['diff', '--name-only', '--diff-filter=AM', '-z', base, 'HEAD']);
  if (changed.status !== 0) { errors.push(`hygiene: git diff failed: ${changed.stderr.trim()}`); return; }
  for (const file of changed.stdout.split('\0').filter(Boolean)) {
    const abs = join(repo, file);
    if (!existsSync(abs) || !statSync(abs).isFile()) continue;
    const size = statSync(abs).size;
    if (size <= blobCap || LOCKFILES.has(basename(file))) continue;
    const isNew = addedFiles.has(file);
    let oldSize = 0;
    if (!isNew) {
      const sz = git(repo, ['cat-file', '-s', `${base}:${file}`]);
      if (sz.status === 0) oldSize = Number(sz.stdout.trim()) || 0;
    }
    const grew = size - oldSize > blobCap;
    findings.push({
      check: 'hygiene', severity: grew ? 'error' : 'warning', rule: grew ? 'hygiene/blob-size' : 'hygiene/existing-blob-size',
      file, line: 1,
      message: `${size} bytes, ${size - oldSize} of them added here; the cap is ${blobCap}`,
      fix: 'Store large assets/data outside git or raise the caller blob-cap input with a reason.',
    });
  }
}

export function runBasics(opts: RunOptions): BasicReport {
  const start = Date.now();
  const repo = resolve(opts.repo);
  const blobCap = opts.blobCap ?? BLOB_CAP;
  const mode = opts.mode ?? 'block';
  const errors: string[] = [];
  const findings: BasicFinding[] = [];
  const fail = (msg: string): BasicReport => ({
    schema: 'siso.basics/1', repo, base: opts.base, head: '', mode, blobCap,
    exit: 2, errors: [...errors, msg], findings, durationMs: Date.now() - start,
  });
  if (!existsSync(repo) || !statSync(repo).isDirectory()) return fail(`--repo ${repo} is not a directory`);
  const headR = git(repo, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
  if (headR.status !== 0) return fail(`cannot resolve HEAD commit in ${repo}`);
  const head = headR.stdout.trim();
  const baseR = git(repo, ['rev-parse', '--verify', '--quiet', `${opts.base}^{commit}`]);
  if (baseR.status !== 0) return fail(`cannot resolve --base commit "${opts.base}" in ${repo}`);
  const mbR = git(repo, ['merge-base', baseR.stdout.trim(), head]);
  if (mbR.status !== 0) return fail(`cannot compute merge-base between ${opts.base} and HEAD (shallow clone?)`);
  const base = mbR.stdout.trim();
  const addedR = git(repo, ['diff', '--name-only', '--diff-filter=A', '-z', base, head]);
  if (addedR.status !== 0) return fail(`git diff --diff-filter=A failed: ${addedR.stderr.trim()}`);
  const addedFiles = new Set(addedR.stdout.split('\0').filter(Boolean));
  const diffU0 = git(repo, ['diff', '-U0', '--no-color', '--no-ext-diff', '--diff-filter=AM', base, head]);
  if (diffU0.status !== 0) return fail(`git diff -U0 failed: ${diffU0.stderr.trim()}`);
  const { lines: addedMap, text: addedText } = parseAddedLines(diffU0.stdout);
  checkSecrets(repo, base, head, opts.gitleaksConfig ?? DEFAULT_GITLEAKS_CONFIG, opts.gitleaksBin ?? 'gitleaks', findings, errors);
  checkTests(repo, addedFiles, findings, errors);
  checkWorkflows(repo, base, addedFiles, addedMap, findings, errors);
  checkHygiene(repo, base, blobCap, addedFiles, addedText, findings, errors);
  const blocking = findings.some((f) => f.severity === 'error');
  const exit: 0 | 1 | 2 = errors.length > 0 ? 2 : blocking && mode === 'block' ? 1 : 0;
  return { schema: 'siso.basics/1', repo, base, head, mode, blobCap, exit, errors, findings, durationMs: Date.now() - start };
}

export function formatReport(r: BasicReport): string {
  const out: string[] = [];
  for (const e of r.errors) out.push(`ERROR [could-not-check]: ${e}`);
  for (const f of r.findings) {
    const tag = f.severity === 'error' ? 'FAIL' : f.severity === 'warning' ? 'WARN' : 'INFO';
    out.push(`${tag} [${f.rule}] ${f.file}:${f.line}: ${f.message}\n  fix: ${f.fix}`);
  }
  const nErr = r.findings.filter((f) => f.severity === 'error').length;
  const nWarn = r.findings.filter((f) => f.severity === 'warning').length;
  const nInfo = r.findings.filter((f) => f.severity === 'info').length;
  const label = r.exit === 2 ? 'COULD-NOT-CHECK' : nErr > 0 ? (r.mode === 'report' ? 'REPORT-FINDINGS' : 'FAIL') : 'PASS';
  out.push(`siso-basics: ${label} (${nErr} error, ${nWarn} warning, ${nInfo} cannot-tell, ${r.errors.length} checker error, ${r.durationMs} ms)`);
  return `${out.join('\n')}\n`;
}

function formatSummary(r: BasicReport): string {
  const nErr = r.findings.filter((f) => f.severity === 'error').length;
  const nWarn = r.findings.filter((f) => f.severity === 'warning').length;
  const nInfo = r.findings.filter((f) => f.severity === 'info').length;
  const status = r.exit === 2 ? 'COULD NOT CHECK' : nErr > 0 ? (r.mode === 'report' ? 'FINDINGS (report mode)' : 'FAILED') : 'PASSED';
  const rows = r.findings.slice(0, 50).map((f) => `| ${f.severity} | \`${f.rule}\` | \`${f.file}:${f.line}\` | ${f.message} | ${f.fix} |`);
  const lines = [
    `## siso-basics: ${status}`,
    '',
    `Errors: **${nErr}** · Warnings: **${nWarn}** · Cannot tell: **${nInfo}** · Checker errors: **${r.errors.length}** · Time: **${r.durationMs} ms**`,
    '',
  ];
  for (const e of r.errors) lines.push(`- **ERROR:** ${e}`);
  if (rows.length) {
    lines.push('| Level | Rule | Location | Problem | Fix |', '|---|---|---|---|---|', ...rows);
    if (r.findings.length > 50) lines.push('', `...and ${r.findings.length - 50} more findings in the job log.`);
  }
  return `${lines.join('\n')}\n`;
}

function main(): void {
  let values;
  try {
    values = parseArgs({
      options: {
        repo: { type: 'string', default: '.' },
        base: { type: 'string' },
        'blob-cap': { type: 'string' },
        mode: { type: 'string', default: 'block' },
        'gitleaks-config': { type: 'string' },
        summary: { type: 'string' },
        json: { type: 'boolean', default: false },
      },
    }).values;
  } catch (e) {
    process.stderr.write(`siso-basics: ${lineStr(e)}\n${USAGE}\n`);
    process.exit(2);
  }
  if (!values.base) { process.stderr.write(`siso-basics: --base SHA is required\n${USAGE}\n`); process.exit(2); }
  if (values.mode !== 'block' && values.mode !== 'report') { process.stderr.write(`siso-basics: --mode must be block or report\n`); process.exit(2); }
  let blobCap: number | undefined;
  if (values['blob-cap'] !== undefined) {
    blobCap = Number(values['blob-cap']);
    if (!Number.isSafeInteger(blobCap) || blobCap < 1) { process.stderr.write('siso-basics: --blob-cap must be a positive integer\n'); process.exit(2); }
  }
  const rep = runBasics({
    repo: values.repo, base: values.base, mode: values.mode,
    ...(blobCap === undefined ? {} : { blobCap }),
    ...(values['gitleaks-config'] === undefined ? {} : { gitleaksConfig: values['gitleaks-config'] }),
  });
  if (values.summary) writeFileSync(values.summary, formatSummary(rep));
  process.stdout.write(values.json ? `${JSON.stringify(rep, null, 2)}\n` : formatReport(rep));
  process.exitCode = rep.exit;
}

if (process.argv[1] && realpathSync(resolve(process.argv[1])) === fileURLToPath(import.meta.url)) main();
