// siso-ci-preflight: compile .github/workflows/*.yml fast PR gates into a local preflight plan, runner, or standalone script.
// Strict siso.cast-abi/1 contract: exit 0 pass, 1 gate failure, 2 invalid args, 75 deopt (unreadable/unsupported workflow).
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { parseArgs } from 'node:util';
import { isRecord, parseJson } from '../contract/contract.api.ts';

export const CAST_ABI_SCHEMA = 'siso.cast-abi/1';
export const PREFLIGHT_TOOL = 'siso-ci-preflight';
export const EXIT_OK = 0;
export const EXIT_FAIL = 1;
export const EXIT_USAGE = 2;
export const EXIT_DEOPT = 75;
export const DEFAULT_STEP_TIMEOUT_MS = 120_000;

export type PreflightExitCode = 0 | 1 | 2 | 75;
export type PreflightMode = 'plan' | 'run';
export type GateCategory = 'typecheck' | 'lint' | 'ast-grep' | 'doc-links' | 'bullshit-detector' | 'agents-congruence' | 'changed-tests';

export const CATEGORY_ORDER: readonly GateCategory[] = ['typecheck', 'lint', 'ast-grep', 'doc-links', 'bullshit-detector', 'agents-congruence',
  'changed-tests'];

export interface PreflightStep {
  readonly id: string;
  readonly category: GateCategory;
  readonly workflow: string;
  readonly line: number;
  readonly command: string;
  readonly localCommand: string;
  readonly available: boolean;
  readonly status: 'planned' | 'pass' | 'fail' | 'skipped';
  readonly exitCode: number | null;
  readonly wallMs: number;
  readonly outputTail: string;
}

export interface PreflightReport {
  readonly schema: typeof CAST_ABI_SCHEMA;
  readonly tool: typeof PREFLIGHT_TOOL;
  readonly mode: PreflightMode;
  readonly repo: string;
  readonly ok: boolean;
  readonly exitCode: PreflightExitCode;
  readonly deopt: boolean;
  readonly deoptReason: string | null;
  readonly workflows: readonly string[];
  readonly steps: readonly PreflightStep[];
  readonly failedSteps: readonly string[];
  readonly emittedScript: string | null;
  readonly wallMs: number;
  readonly tokens: 0;
  readonly costUsd: 0;
}

export interface PreflightOptions {
  readonly repo: string;
  readonly mode?: PreflightMode;
  readonly emitScript?: string;
  readonly timeoutMs?: number;
  readonly envPath?: string;
}

export interface SelfTestCheck {
  readonly name: string;
  readonly ok: boolean;
  readonly detail: string;
}

export interface PreflightSelfTestReport {
  readonly schema: typeof CAST_ABI_SCHEMA;
  readonly tool: typeof PREFLIGHT_TOOL;
  readonly selfTest: true;
  readonly ok: boolean;
  readonly exitCode: 0 | 1;
  readonly checks: readonly SelfTestCheck[];
  readonly wallMs: number;
  readonly tokens: 0;
  readonly costUsd: 0;
}

export class PreflightUsageError extends Error {}

interface RawGate {
  readonly category: GateCategory;
  readonly workflow: string;
  readonly line: number;
  readonly command: string;
  readonly localCommand: string;
}

type ParseOutcome = { readonly ok: true; readonly gates: readonly RawGate[] } | { readonly ok: false; readonly reason: string };

const CATEGORY_MATCHERS: readonly (readonly [GateCategory, RegExp])[] = [
  ['typecheck', /\b(?:npm\s+run\s+typecheck|pnpm\s+typecheck|yarn\s+typecheck|tsgo|tsc\s+--noEmit|@typescript\/native\/bin\/tsc)\b/],
  ['lint', /\b(?:npm\s+run\s+lint|pnpm\s+lint|yarn\s+lint|oxlint|eslint|biome\s+check|ruff\s+check)\b/],
  ['ast-grep', /\b(?:npm\s+run\s+sg|ast-grep)\b/],
  ['doc-links', /\b(?:doc-links|siso-doc-gc|npm\s+run\s+gates|siso-gates\.ts)\b/],
  ['bullshit-detector', /\b(?:bullshit-detector|siso-unsourced-numbers|npm\s+run\s+unsourced)\b/],
  ['agents-congruence', /\b(?:siso-agents-md-congruence-lint|congruence-lint)\b/],
  ['changed-tests', /\b(?:check:fast|siso-test\.ts|node\s+--test|npm\s+test|vitest\s+run|pytest)\b/],
];

const SKIP_CMD_RE = new RegExp(String.raw`^(?:curl|tar|sudo|apt-get|npm\s+(?:ci|install|rebuild)|go\s+install|docker|mkdir|cd|ln|echo|printf`
  + String.raw`|install|set\s+-|if\s+|elif\s+|else|fi|for\s+|done|wait\b|pids=|fail=|exit\s+|export\s+|git\s+diff|opts=)`);
/** What an earlier step of the job built or fetched: no other machine has it. */
const JOB_FILE_RE = /\$\{?RUNNER_TEMP\b/;
const CALLED_RE = /^ {2}workflow_call:/m, STARTED_RE = /^ {2}(?:pull_request|merge_group|push):/m;
const PR_COND_RE = /github\.event_name\s*==\s*['"]pull_request['"](?!\s*&&\s*startsWith\()/;
const NON_PR_COND_RE = /github\.event_name\s*(?:!=\s*['"]pull_request['"]|==\s*['"](?:schedule|workflow_dispatch|push)['"])/;

const elapsedMs = (start: number): number => Math.round((performance.now() - start) * 100) / 100;

/** Returns the strict siso.cast-abi/1 schema descriptor for siso-ci-preflight. */
export function getPreflightSchema(): Record<string, unknown> {
  return {
    schema: CAST_ABI_SCHEMA, tool: PREFLIGHT_TOOL,
    description: 'Extracts fast PR gates from .github/workflows/*.yml into an ordered local preflight plan, runner, or standalone script.',
    flags: { repo: 'string', mode: ['plan', 'run'], 'emit-script': 'string', 'timeout-ms': 'number', json: 'boolean', schema: 'boolean',
      'self-test': 'boolean' },
    exitCodes: { 0: 'ok', 1: 'preflight gate failed', 2: 'invalid arguments or unreadable repo', 75: 'deopt: unreadable or unsupported workflow YAML' },
    outputFields: ['schema', 'tool', 'mode', 'repo', 'ok', 'exitCode', 'deopt', 'deoptReason', 'workflows', 'steps', 'failedSteps',
      'emittedScript', 'wallMs', 'tokens', 'costUsd'],
    tokens: 0, costUsd: 0,
  };
}

/** Normalizes a CI shell command into a clean, runnable local command. */
export function normalizeLocalCommand(raw: string): string {
  const cleaned = raw.replace(/\s*&\s*pids\+=\(\$!\)\s*$/, '').replace(/\s*&\s*$/, '').trim();
  const xargsFast = /^xargs\s+.*?\b(npm\s+run\s+check:fast)\b(.*)$/.exec(cleaned);
  if (!xargsFast?.[1]) return cleaned;
  return /\s--only-tests\b/.test(xargsFast[2] ?? '') ? `${xargsFast[1]} -- --only-tests` : xargsFast[1];
}

/** Classifies a single shell command into one of the canonical fast PR gate categories. */
export function classifyFastGate(command: string): GateCategory | null {
  if (SKIP_CMD_RE.test(command) || JOB_FILE_RE.test(command)) return null;
  return CATEGORY_MATCHERS.find(([, re]) => re.test(command))?.[0] ?? null;
}

function hasUnclosedScalarQuote(val: string): boolean {
  const first = val[0];
  return (first === '"' || first === "'") && (val.length < 2 || val.at(-1) !== first);
}

function pushCommand(gates: RawGate[], workflow: string, line: number, rawCmd: string): void {
  const localCommand = normalizeLocalCommand(rawCmd);
  const category = classifyFastGate(localCommand);
  if (category !== null) gates.push({ category, workflow, line, command: rawCmd.trim(), localCommand });
}

/** Parses one GitHub Actions workflow YAML file and extracts fast PR gates, or returns a deopt reason. */
export function parseWorkflowFastGates(workflowFile: string, content: string): ParseOutcome {
  if (content.trim() === '') return { ok: false, reason: `${workflowFile}: empty workflow file` };
  let hasJobs = false, inJobs = false, jobIndent = -1, currentJobSkipped = false, sawReusableJob = false, sawSteps = false, blockIndent = -1;
  const gates: RawGate[] = [];

  for (const [idx, raw] of content.split(/\r?\n/).entries()) {
    const lineNo = idx + 1;
    if (/^[ \t]*\t/.test(raw)) return { ok: false, reason: `${workflowFile}:${lineNo}: tab indentation is unsupported in workflow YAML` };
    const trimmed = raw.trim();
    if (trimmed === '' || trimmed.startsWith('#')) continue;
    const indent = raw.length - raw.trimStart().length;

    if (blockIndent >= 0) {
      if (indent > blockIndent) { pushCommand(gates, workflowFile, lineNo, trimmed); continue; }
      blockIndent = -1;
    }
    if (/^jobs\s*:\s*(?:#.*)?$/.test(raw)) { hasJobs = true; inJobs = true; jobIndent = -1; continue; }
    if (!inJobs) continue;
    if (indent === 0) { inJobs = false; continue; }
    if (jobIndent < 0) jobIndent = indent;
    if (indent === jobIndent && /^[A-Za-z0-9_-]+\s*:\s*(?:#.*)?$/.test(trimmed)) { currentJobSkipped = false; continue; }
    if (/^if\s*:\s*(.+)$/.test(trimmed)) {
      if (indent <= jobIndent + 2 && !PR_COND_RE.test(trimmed) && NON_PR_COND_RE.test(trimmed)) currentJobSkipped = true;
      continue;
    }
    if (/^uses\s*:\s*.*\/\.github\/workflows\//.test(trimmed)) { sawReusableJob = true; continue; }
    if (/^steps\s*:\s*(?:#.*)?$/.test(trimmed)) { sawSteps = true; continue; }
    if (currentJobSkipped) continue;

    const blockMatch = /^(\s*)(?:-\s+)?run:\s*[|>][+-]?\s*(?:#.*)?$/.exec(raw);
    if (blockMatch) { blockIndent = (blockMatch[1] ?? '').length + (raw.includes('- run:') ? 2 : 0); continue; }
    const inlineMatch = /^\s*(?:-\s+)?run:\s*(.+)$/.exec(raw);
    if (!inlineMatch?.[1]) continue;
    const scalar = inlineMatch[1].trim();
    if (hasUnclosedScalarQuote(scalar)) return { ok: false, reason: `${workflowFile}:${lineNo}: unclosed quote in run command` };
    for (const piece of scalar.replace(/^['"]|['"]$/g, '').trim().split(/\s*&&\s*/)) pushCommand(gates, workflowFile, lineNo, piece);
  }

  if (!hasJobs) return { ok: false, reason: `${workflowFile}: missing top-level jobs section` };
  if (sawReusableJob && !sawSteps) return { ok: false, reason: `${workflowFile}: unsupported reusable workflow call without local steps` };
  return { ok: true, gates };
}

function readPackageScripts(repoRoot: string): ReadonlySet<string> {
  const pkgPath = join(repoRoot, 'package.json');
  if (!existsSync(pkgPath)) return new Set();
  try {
    const parsed = parseJson(readFileSync(pkgPath, 'utf8'));
    return isRecord(parsed) && isRecord(parsed['scripts']) ? new Set(Object.keys(parsed['scripts'])) : new Set();
  } catch { return new Set(); }
}

/** Checks whether a normalized local preflight command can run in the target repository. */
export function isLocalCommandAvailable(localCommand: string, repoRoot: string, pkgScripts: ReadonlySet<string>, envPath: string): boolean {
  const npmRun = /^npm\s+run\s+([A-Za-z0-9:_-]+)/.exec(localCommand);
  if (npmRun?.[1]) return pkgScripts.has(npmRun[1]);
  if (/^npm\s+test\b/.test(localCommand)) return pkgScripts.has('test');
  const nodeScript = /^node\s+([^\s-][^\s]*)/.exec(localCommand);
  if (nodeScript?.[1]) return existsSync(join(repoRoot, nodeScript[1]));
  if (/^node\s+--test\b/.test(localCommand)) return true;
  const bin = localCommand.split(/\s+/)[0] ?? '';
  if (bin === '') return false;
  const dirs = [join(repoRoot, 'node_modules', '.bin'), ...envPath.split(delimiter).filter(Boolean)];
  return dirs.some((dir) => existsSync(join(dir, bin)));
}

function deoptReport(mode: PreflightMode, repo: string, workflows: readonly string[], reason: string, started: number): PreflightReport {
  return {
    schema: CAST_ABI_SCHEMA, tool: PREFLIGHT_TOOL, mode, repo, ok: false, exitCode: EXIT_DEOPT, deopt: true, deoptReason: reason,
    workflows, steps: [], failedSteps: [], emittedScript: null, wallMs: elapsedMs(started), tokens: 0, costUsd: 0,
  };
}

/** Compiles a standalone executable bash preflight script from a planned report. */
export function emitPreflightScript(plan: PreflightReport, outPath: string): string {
  const abs = resolve(outPath);
  mkdirSync(dirname(abs), { recursive: true });
  const body = plan.steps.flatMap((s) => [`echo "[preflight] ${s.id}: ${s.localCommand.replace(/"/g, '\\"')}"`, `${s.localCommand} || FAILED=1`]);
  const text = ['#!/usr/bin/env bash', '# Generated by siso-ci-preflight (tokens: 0, costUsd: 0).', 'set -euo pipefail', 'export TZ=UTC',
    'cd "${1:-.}"', 'FAILED=0', ...body, 'exit "$FAILED"'].join('\n');
  writeFileSync(abs, `${text}\n`, 'utf8');
  chmodSync(abs, 0o755);
  return abs;
}

/** Plans or runs local fast PR preflight checks extracted from .github/workflows/*.yml. */
export function runPreflight(options: PreflightOptions): PreflightReport {
  const started = performance.now();
  const mode: PreflightMode = options.mode ?? 'plan';
  const repoRoot = resolve(options.repo);
  if (!existsSync(repoRoot) || !statSync(repoRoot).isDirectory()) throw new PreflightUsageError(`Repository path is not a readable directory: ${repoRoot}`);
  const wfDir = join(repoRoot, '.github', 'workflows');
  if (!existsSync(wfDir) || !statSync(wfDir).isDirectory()) return deoptReport(mode, repoRoot, [], 'missing .github/workflows directory', started);
  const wfFiles = readdirSync(wfDir).filter((f) => /\.(?:yml|yaml)$/.test(f)).toSorted();
  if (wfFiles.length === 0) return deoptReport(mode, repoRoot, [], 'no .yml/.yaml workflow files found in .github/workflows', started);

  const rawGates: RawGate[] = [], planned: string[] = [];
  for (const name of wfFiles) {
    const rel = `.github/workflows/${name}`;
    let content = '';
    try { content = readFileSync(join(wfDir, name), 'utf8'); } catch (e: unknown) {
      return deoptReport(mode, repoRoot, wfFiles, `${rel}: unreadable (${e instanceof Error ? e.message : String(e)})`, started);
    }
    if (CALLED_RE.test(content) && !STARTED_RE.test(content)) continue; // only another workflow starts it: no gate of this repo's own
    planned.push(name);
    const parsed = parseWorkflowFastGates(rel, content);
    if (!parsed.ok) return deoptReport(mode, repoRoot, wfFiles, parsed.reason, started);
    rawGates.push(...parsed.gates);
  }
  if (rawGates.length === 0) return deoptReport(mode, repoRoot, wfFiles, 'no fast PR gates found in workflows', started);

  const pkgScripts = readPackageScripts(repoRoot);
  const envPath = options.envPath ?? process.env['PATH'] ?? '';
  const seen = new Set<string>();
  const ordered = rawGates
    .filter((g) => { const k = `${g.category}::${g.localCommand}`; if (seen.has(k)) return false; seen.add(k); return true; })
    .toSorted((a, b) => CATEGORY_ORDER.indexOf(a.category) - CATEGORY_ORDER.indexOf(b.category) || a.line - b.line);

  const counts = new Map<GateCategory, number>();
  const plannedSteps: PreflightStep[] = ordered.map((g) => {
    const n = (counts.get(g.category) ?? 0) + 1;
    counts.set(g.category, n);
    return {
      id: n === 1 ? g.category : `${g.category}-${n}`, category: g.category, workflow: g.workflow, line: g.line,
      command: g.command, localCommand: g.localCommand, available: isLocalCommandAvailable(g.localCommand, repoRoot, pkgScripts, envPath),
      status: 'planned', exitCode: null, wallMs: 0, outputTail: '',
    };
  });

  const planReport: PreflightReport = {
    schema: CAST_ABI_SCHEMA, tool: PREFLIGHT_TOOL, mode, repo: repoRoot, ok: true, exitCode: EXIT_OK, deopt: false, deoptReason: null,
    workflows: planned, steps: plannedSteps, failedSteps: [], emittedScript: null, wallMs: elapsedMs(started), tokens: 0, costUsd: 0,
  };
  const emittedScript = options.emitScript ? emitPreflightScript(planReport, options.emitScript) : null;
  if (mode === 'plan') return { ...planReport, emittedScript, wallMs: elapsedMs(started) };

  const timeoutMs = options.timeoutMs ?? DEFAULT_STEP_TIMEOUT_MS;
  const runSteps: PreflightStep[] = [];
  const failedSteps: string[] = [];
  for (const step of plannedSteps) {
    if (!step.available) { runSteps.push({ ...step, status: 'skipped' }); continue; }
    const stepStart = performance.now();
    const res = spawnSync('bash', ['-c', step.localCommand], {
      cwd: repoRoot, env: { ...process.env, PATH: `${join(repoRoot, 'node_modules', '.bin')}${delimiter}${envPath}`, TZ: 'UTC' },
      encoding: 'utf8', timeout: timeoutMs,
    });
    const code = res.status ?? 1;
    const passed = code === 0 && res.error === undefined;
    if (!passed) failedSteps.push(step.id);
    runSteps.push({ ...step, status: passed ? 'pass' : 'fail', exitCode: code, wallMs: elapsedMs(stepStart),
      outputTail: `${res.stdout ?? ''}${res.stderr ?? ''}`.trim().slice(-400) });
  }
  const ok = failedSteps.length === 0;
  return { ...planReport, ok, exitCode: ok ? EXIT_OK : EXIT_FAIL, steps: runSteps, failedSteps, emittedScript, wallMs: elapsedMs(started) };
}

/** Runs built-in planted-defect negative controls verifying plan, run, emit-script, and deopt (75). */
export function runPreflightSelfTest(): PreflightSelfTestReport {
  const started = performance.now();
  const root = mkdtempSync(join(tmpdir(), 'siso-ci-preflight-selftest-'));
  const checks: SelfTestCheck[] = [];
  try {
    const repoOk = join(root, 'repo-ok');
    mkdirSync(join(repoOk, '.github', 'workflows'), { recursive: true });
    const add = (name: string, ok: boolean, detail: string): void => { checks.push({ name, ok, detail }); };
    const passScript = 'node -e "process.exit(0)"';
    writeFileSync(join(repoOk, 'package.json'), JSON.stringify({ name: 'fx', scripts: { typecheck: passScript, lint: passScript, sg: passScript } }));
    writeFileSync(join(repoOk, '.github', 'workflows', 'ci.yml'),
      'name: ci\non: [pull_request]\njobs:\n  fast:\n    steps:\n'
      + '      - run: npm run lint\n      - run: npm run typecheck\n      - run: npm run sg\n');
    const scriptOut = join(root, 'preflight.sh');
    const planned = runPreflight({ repo: repoOk, mode: 'plan', emitScript: scriptOut });
    const cats = planned.steps.map((s) => s.category).join(',');
    add('plan-ordering', planned.ok && planned.exitCode === 0 && cats === 'typecheck,lint,ast-grep', cats);
    const execOk = planned.emittedScript === resolve(scriptOut) && existsSync(scriptOut) && (statSync(scriptOut).mode & 0o111) !== 0;
    add('emit-script-executable', execOk, planned.emittedScript ?? 'missing');
    const ranOk = runPreflight({ repo: repoOk, mode: 'run' });
    add('run-pass', ranOk.ok && ranOk.exitCode === 0 && ranOk.failedSteps.length === 0, `exit=${ranOk.exitCode}`);

    const repoFail = join(root, 'repo-fail');
    mkdirSync(join(repoFail, '.github', 'workflows'), { recursive: true });
    writeFileSync(join(repoFail, 'package.json'), JSON.stringify({ name: 'fail', scripts: { lint: 'node -e "process.exit(1)"' } }));
    writeFileSync(join(repoFail, '.github', 'workflows', 'ci.yml'), 'name: ci\njobs:\n  fast:\n    steps:\n      - run: npm run lint\n');
    const ranFail = runPreflight({ repo: repoFail, mode: 'run' });
    add('planted-fail-gate', !ranFail.ok && ranFail.exitCode === 1 && ranFail.failedSteps.includes('lint'), `exit=${ranFail.exitCode}`);

    const repoDeopt = join(root, 'repo-deopt');
    mkdirSync(join(repoDeopt, '.github', 'workflows'), { recursive: true });
    writeFileSync(join(repoDeopt, '.github', 'workflows', 'bad.yml'), 'name: bad\njobs:\n\tfast:\n\t\tsteps:\n');
    const deopted = runPreflight({ repo: repoDeopt, mode: 'plan' });
    add('planted-yaml-deopt-75', !deopted.ok && deopted.exitCode === EXIT_DEOPT && deopted.deopt, `exit=${deopted.exitCode}`);
  } finally { rmSync(root, { recursive: true, force: true }); }
  const ok = checks.every((c) => c.ok), wallMs = elapsedMs(started);
  return { schema: CAST_ABI_SCHEMA, tool: PREFLIGHT_TOOL, selfTest: true, ok, exitCode: ok ? EXIT_OK : EXIT_FAIL, checks, wallMs, tokens: 0, costUsd: 0 };
}

/** CLI entry point for bin/siso-ci-preflight.ts. */
export function main(argv: readonly string[]): PreflightExitCode {
  try {
    const parsed = parseArgs({
      args: [...argv], strict: true, allowPositionals: false,
      options: { repo: { type: 'string', default: '.' }, mode: { type: 'string', default: 'plan' }, 'emit-script': { type: 'string' },
        'timeout-ms': { type: 'string' }, json: { type: 'boolean', default: false }, schema: { type: 'boolean', default: false },
        'self-test': { type: 'boolean', default: false } },
    });
    if (parsed.values.schema) { process.stdout.write(`${JSON.stringify(getPreflightSchema(), null, 2)}\n`); return EXIT_OK; }
    if (parsed.values['self-test']) { const r = runPreflightSelfTest(); process.stdout.write(`${JSON.stringify(r, null, 2)}\n`); return r.exitCode; }
    const modeRaw = parsed.values.mode;
    if (modeRaw !== 'plan' && modeRaw !== 'run') throw new PreflightUsageError(`Invalid --mode "${modeRaw}" (expected "plan" or "run")`);
    let timeoutMs: number | undefined;
    if (parsed.values['timeout-ms'] !== undefined) {
      const n = Number(parsed.values['timeout-ms']);
      if (!Number.isInteger(n) || n <= 0) throw new PreflightUsageError(`Invalid --timeout-ms "${parsed.values['timeout-ms']}"`);
      timeoutMs = n;
    }
    const report = runPreflight({ repo: parsed.values.repo, mode: modeRaw,
      ...(parsed.values['emit-script'] !== undefined ? { emitScript: parsed.values['emit-script'] } : {}), ...(timeoutMs !== undefined ? { timeoutMs } : {}) });
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return report.exitCode;
  } catch (e: unknown) {
    const error = e instanceof Error ? e.message : String(e);
    const errBody = { schema: CAST_ABI_SCHEMA, tool: PREFLIGHT_TOOL, ok: false, exitCode: EXIT_USAGE, error, tokens: 0, costUsd: 0 };
    process.stderr.write(`${JSON.stringify(errBody)}\n`);
    return EXIT_USAGE;
  }
}
