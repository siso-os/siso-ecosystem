#!/usr/bin/env node
// siso-basics: diff-scoped checks for any repository in any language (zero npm dependencies, Node >= 22.18).
// Checks: (1) secrets via pinned gitleaks (redacted), (2) new unrun test files via siso-every-test-runs,
// (3) short limits on elapsed time in added test lines, (4) workflow physics on touched workflows,
// (5) merge-conflict markers and blob size cap, (6) mistakes we have already paid for: see siso-mistakes.ts.
// Exit 0 = clean (or findings in --mode report), 1 = blocking findings, 2 = could not check.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { field, parseJson } from '../packages/contract/contract.api.ts';
import { checkWorkflowPhysics, enforcementOf, knownMistakes } from '../packages/gates/index.ts';
import { inspectEveryTestRuns as inspectTests } from '../packages/truth/index.ts';

const CHECKS = ['secrets', 'tests', 'workflows', 'hygiene', 'mistakes'] as const;
export type CheckId = (typeof CHECKS)[number];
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
  /** This check alone. */
  readonly only?: CheckId;
  readonly gitleaksConfig?: string;
  readonly gitleaksBin?: string;
}

const DEFAULT_GITLEAKS_CONFIG = join(dirname(fileURLToPath(import.meta.url)), '..', '.github', 'basics-gitleaks.toml');
/** Written by a package manager, so their size is not a choice the pull request made. */
const LOCKFILES: ReadonlySet<string> = new Set([
  'package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lock', 'bun.lockb',
  'uv.lock', 'poetry.lock', 'Cargo.lock', 'go.sum', 'Package.resolved',
]);
/** Per file, bytes added by one pull request. Pictures and bundles fit; a database dump or build output does not. */
const BLOB_CAP = 2 * 1024 * 1024;
const WF_RE = /^\.github\/workflows\/[^/]+\.ya?ml$/;
const NOT_PR_IF_RE = /github\.event_name\s*!=\s*['"]pull_request['"]/;
/** A limit this long only ever catches a hang; a shorter one also catches a busy machine. */
const HANG_LIMIT_MS = 20_000;
const TIMED_TEST_RE = /(?:[._-](?:test|spec)\.[cm]?[jt]sx?|(?:^|\/)test_[^/]*\.py|_test\.py)$/;
/** An elapsed time (a clock minus a start, or a name that says so), then the number it must stay under. */
const TIME_LIMIT_RE = new RegExp([
  String.raw`(?:(?:(?:Date|performance)\.now|time\.(?:monotonic|perf_counter|time))\(\)\s*-\s*[\w.]+`,
  String.raw`|\b(?:took(?:_?ms)?|\w*elapsed(?:_?ms|_?s|_?seconds)?|wall_?ms|duration_?ms)\b['"]?\]?)`,
  String.raw`[\s)]*(?:\*\s*1000)?[\s)]*(?:<=?|\.toBeLessThan(?:OrEqual)?\(|,)\s*(\d[\d_]*(?:\.\d+)?)\s*(?=[^\w.\s*]|$|and\b)`,
].join(''), 'i');
const USAGE = 'usage: siso-basics.ts --repo DIR --base SHA [--blob-cap BYTES] [--mode block|report] [--gitleaks-config FILE] [--only CHECK]'
  + ' [--summary FILE] [--json]';

const git = (repo: string, args: string[]) =>
  spawnSync('git', args, { cwd: repo, encoding: 'utf8', maxBuffer: 64 << 20, timeout: 60_000 });

const lineStr = (err: unknown): string => (err instanceof Error ? err.message : String(err));

interface AddedLine { readonly line: number; readonly text: string }

/** Every added line of a -U0 diff, by file. What starts with + is a header until the file's first @@, and content after it. */
function parseAddedLines(diff: string): Map<string, AddedLine[]> {
  const files = new Map<string, AddedLine[]>();
  let added: AddedLine[] = [];
  let next = 0; // the next added line's number; 0 in a file's header
  for (const raw of diff.split('\n')) {
    const hunk = /^@@ -\S+ \+(\d+)/.exec(raw);
    if (raw.startsWith('diff --git ')) next = 0;
    else if (hunk) next = Number(hunk[1]);
    else if (next === 0 && raw.startsWith('+++ b/')) files.set(raw.slice(6).replace(/\t$/, ''), added = []);
    else if (next > 0 && raw.startsWith('+')) added.push({ line: next++, text: raw.slice(1) });
  }
  return files;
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
    const rule = text('RuleID', 'secret');
    findings.push({
      check: 'secrets', severity: 'error', rule: `secrets/${rule}`, file, line: Number(field(item, 'StartLine') ?? 1),
      message: `possible secret (${rule}) in PR commit (value redacted)`,
      fix: 'Remove it from the PR, rotate it if real, and read credentials from environment/secrets instead.',
    });
  }
}

/** True when one line of a test fails on a slow machine whatever the code did: it holds elapsed time to a short limit. */
export function timesTheMachine(file: string, line: string): boolean {
  if (!TIMED_TEST_RE.test(file) || !/\b(?:assert|expect)|\.assert/.test(line)) return false;
  const code = line.replace(/(?<!\[)(["'`])(?:\\.|(?!\1).)*\1/g, "''");
  const m = TIME_LIMIT_RE.exec(code);
  if (!m?.[1] || (m[0].includes(',') && !/assertLess(?:Equal)?\(/.test(code))) return false;
  const inSeconds = file.endsWith('.py') && !/ms\b|\* *1000/i.test(m[0]);
  return Number(m[1].replaceAll('_', '')) * (inSeconds ? 1000 : 1) < HANG_LIMIT_MS;
}

function checkTests(
  repo: string, addedFiles: ReadonlySet<string>, added: ReadonlyMap<string, readonly AddedLine[]>, findings: BasicFinding[],
): void {
  for (const [file, lines] of added) {
    for (const l of lines) if (timesTheMachine(file, l.text)) {
      findings.push({
        check: 'tests', severity: 'error', rule: 'tests/short-time-limit', file, line: l.line,
        message: 'a short limit on elapsed time fails on a busy machine, whatever the code does',
        fix: 'Check what happened, or count processor time or operations. To catch a hang, allow 20 seconds or more.',
      });
    }
  }
  const rep = inspectTests({ repo, manifests: [], runs: [], strict: false, today: new Date().toISOString().slice(0, 10) });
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

const isTsRepo = (repo: string): boolean => git(repo, ['ls-files', '--', '*.ts', '*.tsx', '*.mts', '*.cts']).stdout !== '';

function workflowReadable(absPath: string): { ok: true; text: string } | { ok: false; error: string } {
  const buf = readFileSync(absPath);
  if (buf.includes(0)) return { ok: false, error: 'binary content (contains NUL byte)' };
  let text: string;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(buf); } catch { return { ok: false, error: 'invalid UTF-8 encoding' }; }
  if (text.trim() === '') return { ok: false, error: 'empty workflow file' };
  if (/^\t+/m.test(text)) return { ok: false, error: 'leading tab indentation (invalid YAML)' };
  if (!/^(?:on|jobs):/m.test(text) && !/^["']on["']:/m.test(text)) return { ok: false, error: 'missing top-level on: or jobs: section' };
  return { ok: true, text };
}

interface Job { readonly name: string; readonly line: number; onPr: boolean; timeout: boolean; touched: boolean; readonly writes: number[] }

/** What the physics rules leave out, read line by line: `key` is the block a line is in (top level, or four deep in a job). */
function checkExtraWorkflowRules(
  file: string, text: string, touched: (line: number) => boolean, findings: BasicFinding[], covered: ReadonlySet<number>,
): void {
  const say = (line: number, rule: string, message: string, fix: string, severity: Severity = 'error'): void => {
    findings.push({ check: 'workflows', severity, rule: `workflows/${rule}`, file, line, message, fix });
  };
  const jobs: Job[] = [];
  const topWrites: number[] = [];
  let onPr = false;
  let job: Job | undefined;
  let key = '';
  for (const [i, commented] of text.split('\n').entries()) {
    const l = commented.replace(/(?:^|\s+)#.*$/, '');
    const line = i + 1;
    const top = /^["']?([\w-]+)["']?:/.exec(l)?.[1];
    const head = job || key === 'jobs' ? /^ {2}([\w-]+):\s*$/.exec(l)?.[1] : undefined;
    if (top) { key = top; job = undefined; }
    else if (head) { job = { name: head, line, onPr: true, timeout: false, touched: false, writes: [] }; jobs.push(job); key = ''; }
    else if (job) key = /^ {4}([\w-]+):/.exec(l)?.[1] ?? key;
    if (job && (key === 'timeout-minutes' || key === 'uses')) job.timeout = true; // GitHub allows none on a job that calls a workflow
    if (job && key === 'if' && NOT_PR_IF_RE.test(l)) job.onPr = false;
    if (key === 'on' && !job && /\bpull_request(?:_target)?\b/.test(l)) onPr = true;
    if (!touched(line)) continue;
    if (job) job.touched = true;
    if (key === 'on' && !job && /\bpull_request_target\b/.test(l)) {
      say(line, 'pull-request-target', 'pull_request_target runs with write access and repository secrets near pull request code',
        'Use pull_request with permissions: contents: read instead.');
    }
    if (key === 'permissions' && /:.*\bwrite(?:-all)?\b/.test(l)) (job?.writes ?? topWrites).push(line);
    const ref = /^\s*(?:-\s+)?uses:\s*['"]?([^'"\s]+)/.exec(l)?.[1];
    if (ref && !/^\.\/|@(?:[0-9a-f]{40}|sha256:[0-9a-f]{64})$/.test(ref) && !covered.has(line)) {
      say(line, 'unpinned-action', `action "${ref}" is not pinned to a full 40-character commit SHA`, 'Pin to owner/action@<40-hex-sha> # vX.Y.Z.');
    }
  }
  for (const line of onPr ? topWrites : []) {
    say(line, 'pr-write-permission', 'workflow triggered by pull request grants write permission',
      'Set top-level permissions: contents: read and grant write only on trusted push jobs.');
  }
  for (const j of jobs) {
    if (!j.timeout && j.touched && !covered.has(j.line)) {
      say(j.line, 'missing-timeout', `job "${j.name}" omits timeout-minutes (defaults to 360 min)`,
        'Add `timeout-minutes: 15` (or <= 30) to the job.', touched(j.line) ? 'error' : 'warning');
    }
    for (const line of onPr && j.onPr ? j.writes : []) {
      say(line, 'pr-write-permission', `pull_request job "${j.name}" grants write permission`, 'Use permissions: contents: read for pull request jobs.');
    }
  }
}

function checkWorkflows(
  repo: string, base: string, addedFiles: ReadonlySet<string>, added: ReadonlyMap<string, readonly AddedLine[]>,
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
    const lines = new Set(added.get(rel)?.map((l) => l.line));
    const touched = (line: number): boolean => addedFiles.has(rel) || lines.has(line);
    const coveredLines = new Set<number>();
    for (const f of checkWorkflowPhysics(rel, read.text)) {
      if (!tsRepo && f.rule === 'ci-physics/missing-compile-cache') continue;
      if (!touched(f.line)) continue;
      if (f.rule === 'ci-physics/floating-action-ref' || f.rule === 'ci-physics/pr-slow-tier') coveredLines.add(f.line);
      // How slow a repo's own checks are is its owner's call: say it, do not block on it.
      const severity = f.rule === 'ci-physics/pr-slow-tier' ? 'warning' : 'error';
      findings.push({ check: 'workflows', severity, rule: f.rule, file: f.file, line: f.line, message: f.message, fix: f.fix });
    }
    checkExtraWorkflowRules(rel, read.text, touched, findings, coveredLines);
  }
}

function checkHygiene(
  repo: string, base: string, blobCap: number,
  added: ReadonlyMap<string, readonly AddedLine[]>, findings: BasicFinding[], errors: string[],
): void {
  for (const [file, entries] of added) {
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
    const size = statSync(join(repo, file), { throwIfNoEntry: false })?.size ?? 0; // a link to nowhere has no size
    if (size <= blobCap || LOCKFILES.has(basename(file))) continue;
    const oldSize = Number(git(repo, ['cat-file', '-s', `${base}:${file}`]).stdout); // nothing on stdout, so 0, for a new file
    const grew = size - oldSize > blobCap;
    findings.push({
      check: 'hygiene', severity: grew ? 'error' : 'warning', rule: grew ? 'hygiene/blob-size' : 'hygiene/existing-blob-size',
      file, line: 1,
      message: `${size} bytes, ${size - oldSize} of them added here; the cap is ${blobCap}`,
      fix: 'Store large assets/data outside git or raise the caller blob-cap input with a reason.',
    });
  }
}

const MAY_HOLD_ONE = /\.(?:sql|[cm]?[jt]s|[jt]sx)$/;
/** Only where this change touched the call or the statement. A rule that was right every time refuses, one that is mostly wrong stays silent. */
function checkMistakes(repo: string, added: ReadonlyMap<string, readonly AddedLine[]>, findings: BasicFinding[]): void {
  for (const [file, lines] of added) {
    if (!MAY_HOLD_ONE.test(file)) continue;
    const { status, stdout } = git(repo, ['show', `HEAD:${file}`]); // from git: a large repository checks out only what it needs
    if (status !== 0) throw new Error(`cannot read ${file} at HEAD`);
    for (const m of knownMistakes(file, stdout)) {
      const mode = enforcementOf(m.rule);
      if (mode === 'lead' || !lines.some((l) => l.line >= m.line && l.line <= m.end)) continue;
      const severity = mode === 'stop' ? 'error' : 'warning';
      findings.push({ check: 'mistakes', severity, rule: `mistakes/${m.rule}`, file, line: m.line, message: m.message, fix: m.fix });
    }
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
  const diffU0 = git(repo, ['-c', 'core.quotePath=false', 'diff', '-U0', '--no-color', '--no-ext-diff', '--no-renames',
    '--src-prefix=a/', '--dst-prefix=b/', '--diff-filter=AM', base, head]);
  if (diffU0.status !== 0) return fail(`git diff -U0 failed: ${diffU0.stderr.trim()}`);
  const added = parseAddedLines(diffU0.stdout);
  const checks: Readonly<Record<CheckId, () => void>> = {
    secrets: () => { checkSecrets(repo, base, head, opts.gitleaksConfig ?? DEFAULT_GITLEAKS_CONFIG, opts.gitleaksBin ?? 'gitleaks', findings, errors); },
    tests: () => { checkTests(repo, addedFiles, added, findings); },
    workflows: () => { checkWorkflows(repo, base, addedFiles, added, findings, errors); },
    hygiene: () => { checkHygiene(repo, base, blobCap, added, findings, errors); },
    mistakes: () => { checkMistakes(repo, added, findings); },
  };
  // A check that crashes has not passed, and it must not read as "problems found" either.
  for (const name of opts.only === undefined ? CHECKS : [opts.only]) try { checks[name](); } catch (e) { errors.push(`${name}: crashed: ${lineStr(e)}`); }
  const blocking = findings.some((f) => f.severity === 'error');
  const exit: 0 | 1 | 2 = errors.length > 0 ? 2 : blocking && mode === 'block' ? 1 : 0;
  return { schema: 'siso.basics/1', repo, base, head, mode, blobCap, exit, errors, findings, durationMs: Date.now() - start };
}

const TAG = { error: 'FAIL', warning: 'WARN', info: 'INFO' } as const;
const count = (r: BasicReport, severity: Severity): number => r.findings.filter((f) => f.severity === severity).length;
const verdict = (r: BasicReport): string => {
  if (r.exit === 2) return 'COULD-NOT-CHECK';
  if (count(r, 'error') === 0) return 'PASS';
  return r.mode === 'report' ? 'REPORT-FINDINGS' : 'FAIL';
};

export function formatReport(r: BasicReport): string {
  return [
    ...r.errors.map((e) => `ERROR [could-not-check]: ${e}`),
    ...r.findings.map((f) => `${TAG[f.severity]} [${f.rule}] ${f.file}:${f.line}: ${f.message}\n  fix: ${f.fix}`),
    `siso-basics: ${verdict(r)} (${count(r, 'error')} error, ${count(r, 'warning')} warning, ${count(r, 'info')} cannot-tell, `
      + `${r.errors.length} checker error, ${r.durationMs} ms)`, '',
  ].join('\n');
}

/** For the page GitHub shows on the run; the log has the full list. */
function formatSummary(r: BasicReport): string {
  const table = r.findings.slice(0, 50).map((f) => `| ${f.severity} | \`${f.rule}\` | \`${f.file}:${f.line}\` | ${f.message} | ${f.fix} |`);
  return [
    `## siso-basics: ${verdict(r)}`, '',
    `Errors: **${count(r, 'error')}** · Warnings: **${count(r, 'warning')}** · Cannot tell: **${count(r, 'info')}** · `
      + `Could not check: **${r.errors.length}**`, '',
    ...r.errors.map((e) => `- **ERROR:** ${e}`),
    ...(table.length > 0 ? ['| Level | Rule | Location | Problem | Fix |', '|---|---|---|---|---|', ...table] : []),
    ...(r.findings.length > 50 ? ['', `...and ${r.findings.length - 50} more in the job log.`] : []), '',
  ].join('\n');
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
        only: { type: 'string' },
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
  const only = CHECKS.find((name) => name === values.only);
  if (values.only !== undefined && !only) { process.stderr.write(`siso-basics: --only must be one of ${CHECKS.join(', ')}\n`); process.exit(2); }
  let blobCap: number | undefined;
  if (values['blob-cap'] !== undefined) {
    blobCap = Number(values['blob-cap']);
    if (!Number.isSafeInteger(blobCap) || blobCap < 1) { process.stderr.write('siso-basics: --blob-cap must be a positive integer\n'); process.exit(2); }
  }
  const rep = runBasics({
    repo: values.repo, base: values.base, mode: values.mode, ...(only ? { only } : {}),
    ...(blobCap === undefined ? {} : { blobCap }),
    ...(values['gitleaks-config'] === undefined ? {} : { gitleaksConfig: values['gitleaks-config'] }),
  });
  if (values.summary) writeFileSync(values.summary, formatSummary(rep));
  process.stdout.write(values.json ? `${JSON.stringify(rep, null, 2)}\n` : formatReport(rep));
  process.exitCode = rep.exit;
}

if (process.argv[1] && realpathSync(resolve(process.argv[1])) === fileURLToPath(import.meta.url)) main();
