// Unexemptible structural CI physics gate: scans every .github/workflows/*.{yml,yaml} unconditionally.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { field, isRecord, readJsonOrNull } from '../../contract/contract.api.ts';
import { lexJs } from '../../scan/scan.api.ts';
import { listSources } from './source.ts';
import type { Finding } from './types.ts';

const SEE = 'packages/gates/v2/ci-physics.ts';
const WF_DIR = '.github/workflows';
const WF_RE = /^\.github\/workflows\/[^/]+\.ya?ml$/;
const PIN_SHA = /^[0-9a-f]{40}$/;
const PIN_EXACT_SEMVER = /^v\d+\.\d+\.\d+$/;
const NODE_TOOL_RE = /(?:^|[\s;&|()])(?:node|npm|npx|tsgo|tsc|oxlint)(?=$|[\s;&|()])/m;
const HIT_GUARD_RE = /(?:outputs\.[A-Za-z0-9_-]*hit|cache-hit)\s*!=\s*['"]true['"]/i;
const NOT_PR_IF_RE = /github\.event_name\s*!=\s*['"]pull_request['"]/;
const FAST_TIER_RE = /^\s*#\s*siso-tier:\s*fast\b/m;
const PR_WRITE_CRED_RE = /\b(?:SISO_R2_SECRET_ACCESS_KEY|SISO_CI_SIGNING_KEY_FILE|SISO_PROOF_SIGNING_KEY_FILE|SISO_PROOF_KEY)\b/;
const PERSISTENT_RUNNER_RE = /\bself-hosted\b|\bvars\.[A-Z0-9_]+\b|\b[a-z0-9_-]+-ci-[a-z0-9_-]+\b|\b[a-z0-9_-]+-trunk\b/i;
const CHECK_FAST_FULL_RE = /(?:\bnpm\s+run\s+check:fast\b|\bsiso-check\.ts\b[^\n;&|]*--fast\b)(?![^\n;&|]*--only-tests\b)/;
const STANDALONE_STATIC_RE = /\bnpm\s+run\s+(?:typecheck|lint|sg)\b/;
const DOCTOR_ONLY_SCRIPT_RE = /\bsiso-kit\.ts\b[^\n]*\bdoctor\b/;
const FAST_MAX_TIMEOUT_MIN = 5;
const PR_MAX_TIMEOUT_MIN = 30;
export const CI_BUDGET_SCHEMA = 'siso.ci-budget/1';
export const CI_BUDGET_FILE = '.siso/ci-budget.json';

export interface CiBudget {
  readonly schema: typeof CI_BUDGET_SCHEMA;
  readonly maxPrMinutes: number;
  readonly maxCheckSeconds: number;
  readonly maxJobTimeoutMinutes: number;
  readonly maxStepSeconds?: Readonly<Record<string, number>>;
}

const BUDGET_KEYS = new Set(['schema', 'maxPrMinutes', 'maxCheckSeconds', 'maxJobTimeoutMinutes', 'maxStepSeconds', '$comment']);
const isPosNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0;

interface ParsedStep {
  readonly ifExpr: string;
  readonly uses: string;
  readonly usesLine: number;
  readonly workingDir: string;
  readonly withMap: ReadonlyMap<string, string>;
  readonly runLine: number;
  readonly runText: string;
}

interface ParsedJob {
  readonly name: string;
  readonly line: number;
  readonly jobIf: string;
  readonly runsOn: string;
  readonly runsOnLine: number;
  readonly timeoutRaw: string;
  readonly timeoutLine: number;
  readonly hasCompileCache: boolean;
  readonly compileCacheVal: string;
  readonly compileCacheLine: number;
  readonly hasIsolatedCompileCacheStep: boolean;
  readonly writeCredLine: number;
  readonly steps: readonly ParsedStep[];
}

const makeFinding = (rule: string, file: string, line: number, message: string, fix: string): Finding => ({
  gate: 'v2/ci-physics',
  rule,
  file,
  line,
  message,
  fix,
  see: SEE,
  severity: 'error',
  kind: 'safety',
});

const stripInlineComment = (line: string): string => line.replace(/\s+#.*$/, '');
const unquote = (raw: string): string => raw.trim().replace(/^(['"])(.*)\1$/, '$2');
const uncommentRun = (text: string): string => text.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');

function lineAt(lines: readonly string[], idx: number): string {
  const s = lines[idx];
  if (s === undefined) throw new RangeError(`workflow line index ${idx} out of bounds`);
  return s;
}

function indentOf(line: string): number {
  let n = 0;
  while (n < line.length && line[n] === ' ') n++;
  return n;
}

function parseTopLevelCompileCache(lines: readonly string[]): { has: boolean; val: string; line: number } {
  for (let i = 0; i < lines.length; i++) {
    if (!/^env:\s*$/.test(lineAt(lines, i))) continue;
    for (let j = i + 1; j < lines.length; j++) {
      const l = lineAt(lines, j);
      if (l.trim() === '' || /^\s*#/.test(l)) continue;
      if (indentOf(l) === 0) break;
      const m = /^\s+NODE_COMPILE_CACHE\s*:\s*(.*)$/.exec(stripInlineComment(l));
      if (m) return { has: true, val: unquote(m[1] ?? ''), line: j + 1 };
    }
  }
  return { has: false, val: '', line: 0 };
}

function checkTopConcurrency(file: string, lines: readonly string[], isPrWorkflow: boolean, out: Finding[]): void {
  const isVerifyFile = /(?:^|\/)verify\.ya?ml$/.test(file);
  if (!isPrWorkflow && !isVerifyFile) return;
  for (let i = 0; i < lines.length; i++) {
    if (!/^concurrency:\s*$/.test(stripInlineComment(lineAt(lines, i)))) continue;
    let groupLine = 0, groupVal = '', cancelLine = 0, cancelVal = '';
    for (let j = i + 1; j < lines.length; j++) {
      const l = lineAt(lines, j);
      if (l.trim() === '' || /^\s*#/.test(l)) continue;
      if (indentOf(l) === 0) break;
      const gm = /^\s+group\s*:\s*(.*)$/.exec(stripInlineComment(l));
      if (gm) { groupLine = j + 1; groupVal = unquote(gm[1] ?? ''); }
      const cm = /^\s+cancel-in-progress\s*:\s*(.*)$/.exec(stripInlineComment(l));
      if (cm) { cancelLine = j + 1; cancelVal = unquote(cm[1] ?? ''); }
    }
    const bareSha = /\bgithub\.sha\b/.test(groupVal) && !/\bgithub\.event\.pull_request\.number\b/.test(groupVal);
    const prNeverCancels = isPrWorkflow && cancelVal === 'false';
    if (bareSha || prNeverCancels) {
      const line = bareSha ? groupLine : cancelLine;
      const msg = bareSha
        ? 'workflow concurrency.group keys on bare github.sha without PR/ref collapse, starving runners in zombie queues.'
        : 'pull_request workflow sets cancel-in-progress: false, letting superseded PR commits pile up on runners.';
      const fix = 'group by pull_request.number || github.ref (or github.sha on trunk with PR cancel-in-progress).';
      out.push(makeFinding('ci-physics/uncollapsed-push-concurrency', file, line, msg, fix));
    }
  }
}

function hasPullRequestTrigger(lines: readonly string[]): boolean {
  for (let i = 0; i < lines.length; i++) {
    const raw = stripInlineComment(lineAt(lines, i));
    const inline = /^on:\s*(.+)$/.exec(raw);
    if (inline?.[1]) return /\bpull_request\b/.test(inline[1]);
    if (!/^on:\s*$/.test(raw)) continue;
    for (let j = i + 1; j < lines.length; j++) {
      const l = stripInlineComment(lineAt(lines, j));
      if (l.trim() === '') continue;
      if (indentOf(l) === 0) break;
      if (/^\s{2}pull_request(?:\s*:|\s*$)/.test(l) || /^\s*-\s*pull_request\b/.test(l)) return true;
    }
  }
  return false;
}

function readBlockScalar(lines: readonly string[], startIdx: number, baseIndent: number): { text: string; nextIdx: number } {
  const out: string[] = [];
  let i = startIdx + 1;
  while (i < lines.length) {
    const l = lineAt(lines, i);
    if (l.trim() !== '') {
      if (indentOf(l) <= baseIndent) break;
      out.push(l.trim());
    }
    i++;
  }
  return { text: out.join('\n'), nextIdx: i - 1 };
}

function parseStep(lines: readonly string[], startIdx: number, endIdx: number): ParsedStep {
  let ifExpr = '';
  let uses = '';
  let usesLine = 0;
  let workingDir = '';
  let runLine = 0;
  let runText = '';
  const withMap = new Map<string, string>();
  for (let i = startIdx; i < endIdx; i++) {
    const raw = lineAt(lines, i);
    if (raw.trim() === '' || /^\s*#/.test(raw)) continue;
    const stripped = stripInlineComment(raw);
    const kv = /^(\s*)(?:-\s+)?([A-Za-z0-9_-]+):\s*(.*)$/.exec(stripped);
    if (!kv) continue;
    const key = kv[2] ?? '';
    const val = (kv[3] ?? '').trim();
    const keyIndent = (kv[1] ?? '').length + (raw.slice((kv[1] ?? '').length).startsWith('-') ? 2 : 0);
    if (key === 'if' && ifExpr === '') {
      ifExpr = unquote(val);
    } else if (key === 'uses' && uses === '') {
      uses = unquote(val);
      usesLine = i + 1;
    } else if (key === 'working-directory' && workingDir === '') {
      workingDir = unquote(val);
    } else if (key === 'run') {
      runLine = i + 1;
      if (/^[|>][-+]?$/.test(val)) {
        const block = readBlockScalar(lines, i, keyIndent);
        runText = block.text;
        i = block.nextIdx;
      } else {
        runText = unquote(val);
      }
    } else if (key === 'with' && val === '') {
      for (let j = i + 1; j < endIdx; j++) {
        const wl = lineAt(lines, j);
        if (wl.trim() === '' || /^\s*#/.test(wl)) continue;
        if (indentOf(wl) <= keyIndent) break;
        const wm = /^\s+([A-Za-z0-9_-]+):\s*(.*)$/.exec(stripInlineComment(wl));
        if (wm?.[1]) withMap.set(wm[1], unquote(wm[2] ?? ''));
        i = j;
      }
    }
  }
  return { ifExpr, uses, usesLine, workingDir, withMap, runLine, runText };
}

function parseStepsInRange(lines: readonly string[], startIdx: number, endIdx: number): ParsedStep[] {
  const stepsIdx = lines.slice(startIdx, endIdx).findIndex((l) => /^ {4}steps:\s*$/.test(stripInlineComment(l)));
  if (stepsIdx < 0) return [];
  const absStart = startIdx + stepsIdx + 1;
  const starts: number[] = [];
  let stepIndent: number | undefined;
  let stepsEnd = endIdx;
  for (let i = absStart; i < endIdx; i++) {
    const l = lineAt(lines, i);
    if (l.trim() === '' || /^\s*#/.test(l)) continue;
    const ind = indentOf(l);
    if (ind <= 4) { stepsEnd = i; break; }
    if (!/^\s*-\s/.test(l)) continue;
    if (stepIndent === undefined) stepIndent = ind;
    if (ind === stepIndent) starts.push(i);
  }
  return starts.map((s, idx) => parseStep(lines, s, starts[idx + 1] ?? stepsEnd));
}

function parseJobs(lines: readonly string[]): ParsedJob[] {
  const jobsLine = lines.findIndex((l) => /^jobs:\s*$/.test(stripInlineComment(l)));
  if (jobsLine < 0) return [];
  const heads: { name: string; idx: number }[] = [];
  for (let i = jobsLine + 1; i < lines.length; i++) {
    const l = lineAt(lines, i);
    if (l.trim() === '' || /^\s*#/.test(l)) continue;
    if (indentOf(l) === 0) break;
    const m = /^ {2}([A-Za-z0-9_-]+):\s*$/.exec(stripInlineComment(l));
    if (m?.[1]) heads.push({ name: m[1], idx: i });
  }
  return heads.map((h, idx) => {
    const endIdx = heads[idx + 1]?.idx ?? lines.length;
    let jobIf = '';
    let runsOn = '';
    let runsOnLine = 0;
    let timeoutRaw = '';
    let timeoutLine = h.idx + 1;
    let hasCompileCache = false;
    let compileCacheVal = '';
    let compileCacheLine = 0;
    let writeCredLine = 0;
    for (let i = h.idx + 1; i < endIdx; i++) {
      const raw = lineAt(lines, i);
      if (raw.trim() === '' || /^\s*#/.test(raw)) continue;
      if (writeCredLine === 0 && PR_WRITE_CRED_RE.test(stripInlineComment(raw))) writeCredLine = i + 1;
      if (indentOf(raw) !== 4) continue;
      const stripped = stripInlineComment(raw);
      const ifM = /^ {4}if:\s*(.*)$/.exec(stripped);
      if (ifM) jobIf = unquote(ifM[1] ?? '');
      const runOnM = /^ {4}runs-on:\s*(.*)$/.exec(stripped);
      if (runOnM) {
        runsOnLine = i + 1;
        runsOn = (runOnM[1] ?? '').trim();
        if (runsOn === '') {
          const items: string[] = [];
          for (let j = i + 1; j < endIdx && indentOf(lineAt(lines, j)) > 4; j++) items.push(lineAt(lines, j).trim());
          runsOn = items.join(' ');
        }
      }
      const toM = /^ {4}timeout-minutes:\s*(.*)$/.exec(stripped);
      if (toM) {
        timeoutLine = i + 1;
        timeoutRaw = unquote(toM[1] ?? '');
      }
      if (/^ {4}env:\s*$/.test(stripped)) {
        for (let j = i + 1; j < endIdx; j++) {
          const el = lineAt(lines, j);
          if (el.trim() === '' || /^\s*#/.test(el)) continue;
          if (indentOf(el) <= 4) break;
          const cm = /^\s+NODE_COMPILE_CACHE\s*:\s*(.*)$/.exec(stripInlineComment(el));
          if (cm) {
            hasCompileCache = true;
            compileCacheVal = unquote(cm[1] ?? '');
            compileCacheLine = j + 1;
          }
        }
      }
    }
    const steps = parseStepsInRange(lines, h.idx + 1, endIdx);
    const firstNodeIdx = steps.findIndex((s) => s.runText !== '' && NODE_TOOL_RE.test(uncommentRun(s.runText)));
    const prefixEnd = firstNodeIdx < 0 ? steps.length : firstNodeIdx;
    const jobText = lines.slice(h.idx + 1, endIdx).join('\n');
    const firstNodeLine = firstNodeIdx >= 0 ? steps[firstNodeIdx]?.runLine ?? Infinity : Infinity;
    const anchorLine = lines.slice(h.idx + 1, endIdx).findIndex((l) => /\*trusted-compile-cache\b/.test(l));
    const hasIsolatedBeforeNode = (anchorLine >= 0 && (h.idx + 2 + anchorLine) < firstNodeLine)
      || steps.slice(0, prefixEnd).some((s) => {
        const r = uncommentRun(s.runText);
        return /NODE_COMPILE_CACHE\s*=.*>>\s*["']?\$GITHUB_ENV/.test(r) && !/NODE_COMPILE_CACHE\s*=\s*["']?\/tmp\//.test(r);
      });
    const hasIsolatedCompileCacheStep = hasIsolatedBeforeNode && !/NODE_COMPILE_CACHE:\s*\/tmp\//.test(jobText);
    return {
      name: h.name, line: h.idx + 1, jobIf, runsOn, runsOnLine, timeoutRaw, timeoutLine,
      hasCompileCache, compileCacheVal, compileCacheLine, hasIsolatedCompileCacheStep, writeCredLine, steps,
    };
  });
}

function checkStepPhysics(file: string, job: ParsedJob, step: ParsedStep, fastTier: boolean, out: Finding[]): void {
  if (step.uses !== '') {
    const local = step.uses.startsWith('./') || /^docker:\/\/[^@]+@sha256:[0-9a-f]{64}$/.test(step.uses);
    const ref = /^.+@([^@]+)$/.exec(step.uses)?.[1] ?? '';
    if (!local && !PIN_SHA.test(ref) && !PIN_EXACT_SEMVER.test(ref)) {
      const msg = `action "${step.uses}" uses a floating ref instead of a 40-hex SHA or exact vN.N.N tag.`;
      const fix = 'pin every uses: entry to a 40-hex commit SHA (e.g. actions/checkout@<40-hex> # v4.2.2) or exact vN.N.N release.';
      out.push(makeFinding('ci-physics/floating-action-ref', file, step.usesLine, msg, fix));
    }
    if (step.uses.startsWith('actions/checkout@') && step.withMap.has('repository')) {
      const guarded = HIT_GUARD_RE.test(step.ifExpr);
      const depth = step.withMap.get('fetch-depth') ?? '';
      const bounded = /^[1-9]\d*$/.test(depth) && step.withMap.get('fetch-tags') === 'false';
      if (!guarded && !bounded) {
        const repoName = step.withMap.get('repository') ?? '';
        const msg = `secondary checkout of "${repoName}" is neither local-mirror guarded nor bounded (fetch-depth > 0 + fetch-tags: false).`;
        const fix = 'guard secondary checkouts with a local runner-store hit check or pin fetch-depth: 1 and fetch-tags: false.';
        out.push(makeFinding('ci-physics/unbounded-secondary-checkout', file, step.usesLine, msg, fix));
      }
    }
  }
  if (step.runText === '') return;
  const run = uncommentRun(step.runText);
  const targetsBedrock = ((step.workingDir === '.bedrock' || step.workingDir === './.bedrock') && /\bnpm\s+ci\b/.test(run))
    || /(?:cd\s+(?:\.\/)?\.bedrock\b[^\n]*\bnpm\s+ci\b|\bnpm\s+--prefix\s+(?:\.\/)?\.bedrock\s+ci\b)/.test(run);
  if (targetsBedrock) {
    const hasIgnoreScripts = /\bnpm\b[^\n;&|]*\bci\b[^\n;&|]*--ignore-scripts\b/.test(run);
    const guarded = HIT_GUARD_RE.test(step.ifExpr) || /(?:test\s+-f|\[\s*-f)\s+["']?\.bedrock\/\.ready/.test(run);
    if (!hasIgnoreScripts || !guarded) {
      const msg = `job "${job.name}" runs .bedrock npm ci without both --ignore-scripts and a runner-store/cache hit guard.`;
      const fix = 'link .bedrock from the runner store or actions/cache and guard `npm ci --ignore-scripts` behind `hit != \'true\'`.';
      out.push(makeFinding('ci-physics/unguarded-bedrock-npm-ci', file, step.runLine, msg, fix));
    }
  }
  if (fastTier) {
    if (/(?:^|[\s=])--verify-live\b|\bprove:verify-live\b/.test(run)) {
      const msg = `fast-tier workflow job "${job.name}" invokes --verify-live (belongs in trunk/heavy tier, never fast PR gate).`;
      const fix = 'move --verify-live to a push/trunk job or guard it with `if: github.event_name != \'pull_request\'`.';
      out.push(makeFinding('ci-physics/pr-slow-tier', file, step.runLine, msg, fix));
    }
    if (/(?<![\w-])tsc\s+[^\n]*--noEmit\b/.test(run)) {
      const msg = `fast-tier workflow job "${job.name}" invokes cold tsc --noEmit instead of an incremental TypeScript 7 check.`;
      const fix = 'use TypeScript 7 tsc --incremental (or npm run typecheck) in fast-tier workflows.';
      out.push(makeFinding('ci-physics/pr-slow-tier', file, step.runLine, msg, fix));
    }
    if (/\bapt-get\b/.test(run) && !/\bcommand\s+-v\b/.test(run)) {
      const msg = `fast-tier workflow job "${job.name}" runs apt-get without a pre-installed binary guard (command -v).`;
      const fix = 'pre-bake the binary onto the runner image and guard any apt-get fallback with `command -v`.';
      out.push(makeFinding('ci-physics/pr-slow-tier', file, step.runLine, msg, fix));
    }
  }
}

function checkJobPhysics(
  file: string,
  job: ParsedJob,
  topCompile: { has: boolean; val: string; line: number },
  isPrWorkflow: boolean,
  isPushWorkflow: boolean,
  fastTier: boolean,
  checkFastScript: string,
  maxPrJobTimeoutMin: number | undefined,
  seenSharedCacheLines: Set<number>,
  out: Finding[],
): void {
  const runsNode = job.steps.some((s) => s.runText !== '' && NODE_TOOL_RE.test(uncommentRun(s.runText)));
  if (runsNode && !topCompile.has && !job.hasCompileCache) {
    const msg = `job "${job.name}" runs Node/TypeScript tooling without declaring NODE_COMPILE_CACHE in workflow or job env.`;
    const fix = 'set `NODE_COMPILE_CACHE: ${{ github.workspace }}/../.siso-node-compile-cache` in workflow or job env.';
    out.push(makeFinding('ci-physics/missing-compile-cache', file, job.line, msg, fix));
  }
  const prEligible = isPrWorkflow && !NOT_PR_IF_RE.test(job.jobIf);
  const trustedPath = !prEligible || (isPushWorkflow && isPrWorkflow && !/github\.event_name\s*==\s*['"]pull_request['"]/.test(job.jobIf));
  if (trustedPath && !job.hasIsolatedCompileCacheStep && PERSISTENT_RUNNER_RE.test(job.runsOn)) {
    const cacheVal = job.hasCompileCache ? job.compileCacheVal : topCompile.val;
    const cacheLine = job.hasCompileCache ? job.compileCacheLine : topCompile.line;
    const reportLine = cacheLine || job.line;
    if (cacheVal.startsWith('/tmp/') && !seenSharedCacheLines.has(reportLine)) {
      seenSharedCacheLines.add(reportLine);
      const msg = `trusted/non-PR job "${job.name}" uses world-shared /tmp NODE_COMPILE_CACHE ("${cacheVal}") on persistent runner.`;
      const fix = 'isolate non-PR NODE_COMPILE_CACHE under ${{ runner.temp }}/siso-node-compile-cache so PRs cannot poison trunk V8 cache.';
      out.push(makeFinding('ci-physics/shared-trunk-compile-cache', file, reportLine, msg, fix));
    }
  }
  const doctorOnlyFast = checkFastScript !== '' && DOCTOR_ONLY_SCRIPT_RE.test(checkFastScript)
    && !/\b(?:siso-check|typecheck|oxlint|ast-grep)\b/.test(checkFastScript);
  const hasStandaloneStatic = job.steps.some((s) => s.runText !== '' && STANDALONE_STATIC_RE.test(uncommentRun(s.runText)));
  if (hasStandaloneStatic && !doctorOnlyFast) {
    for (const s of job.steps) {
      if (s.runText !== '' && CHECK_FAST_FULL_RE.test(uncommentRun(s.runText))) {
        const msg = `job "${job.name}" runs check:fast without --only-tests alongside standalone typecheck/lint/sg (2x duplicate static checks).`;
        const fix = 'pass --only-tests to check:fast when typecheck/lint/sg already run in the same job.';
        out.push(makeFinding('ci-physics/duplicate-fast-checks', file, s.runLine, msg, fix));
      }
    }
  }
  const numericTimeout = /^\d+$/.test(job.timeoutRaw) ? Number(job.timeoutRaw) : null;
  if (fastTier) {
    if (numericTimeout === null || numericTimeout < 1 || numericTimeout > FAST_MAX_TIMEOUT_MIN) {
      const msg = `fast-tier job "${job.name}" has timeout-minutes=${job.timeoutRaw || 'unset'} (max ${FAST_MAX_TIMEOUT_MIN}).`;
      const fix = `set explicit timeout-minutes <= ${FAST_MAX_TIMEOUT_MIN} on fast-tier jobs.`;
      out.push(makeFinding('ci-physics/pr-slow-tier', file, job.timeoutLine, msg, fix));
    }
  } else if (prEligible && job.runsOnLine > 0) { // a job that calls a shared workflow has no runs-on and may not set a timeout
    if (job.timeoutRaw === '') {
      const msg = `pull_request job "${job.name}" omits timeout-minutes (defaults to 360 min).`;
      const fix = `set explicit timeout-minutes <= ${PR_MAX_TIMEOUT_MIN} on pull_request jobs.`;
      out.push(makeFinding('ci-physics/pr-slow-tier', file, job.line, msg, fix));
    } else if (numericTimeout !== null && numericTimeout > PR_MAX_TIMEOUT_MIN) {
      const msg = `pull_request job "${job.name}" has timeout-minutes=${numericTimeout} (max ${PR_MAX_TIMEOUT_MIN}).`;
      const fix = `keep pull_request job timeout-minutes <= ${PR_MAX_TIMEOUT_MIN} and move heavy proofs to push/trunk workflows.`;
      out.push(makeFinding('ci-physics/pr-slow-tier', file, job.timeoutLine, msg, fix));
    }
    if (maxPrJobTimeoutMin !== undefined && numericTimeout !== null && numericTimeout > maxPrJobTimeoutMin) {
      const msg = `CI-17 pull_request job "${job.name}" timeout-minutes=${numericTimeout} exceeds ${CI_BUDGET_FILE} cap ${maxPrJobTimeoutMin}.`;
      const fix = `keep pull_request job timeout-minutes <= ${maxPrJobTimeoutMin} or move heavy proofs to push/trunk workflows.`;
      out.push(makeFinding('ci-physics/budget-ratchet', file, job.timeoutLine, msg, fix));
    }
  }
  const mixesLightAndTrunk = /\b[a-z0-9_-]+-ci-light\b/.test(job.runsOn) && /\b[a-z0-9_-]+-ci-trunk\b/.test(job.runsOn);
  if (mixesLightAndTrunk) {
    const msg = `job "${job.name}" mixes light and trunk runner labels in runs-on ("${job.runsOn}").`;
    const fix = 'route each job to a single trust/speed tier runner label.';
    out.push(makeFinding('ci-physics/cross-tier-runner', file, job.runsOnLine, msg, fix));
  }
  if (prEligible && /\b(?:[A-Z0-9_]+_RUNNER_TRUNK|[a-z0-9_-]+-ci-trunk|SISO_CI_TRUNK_RUNS_ON)\b/.test(job.runsOn)) {
    const msg = `pull_request job "${job.name}" targets a trunk-only runner ("${job.runsOn}").`;
    const fix = 'route pull_request jobs to PR/light/verify runners; keep trunk runners isolated for push to main.';
    out.push(makeFinding('ci-physics/cross-tier-runner', file, job.runsOnLine, msg, fix));
  }
  if (prEligible && job.writeCredLine > 0) {
    const msg = `pull_request job "${job.name}" references CI cache/proof write or signing credentials (F05 trust boundary).`;
    const fix = 'keep pull_request jobs strictly read-only; mount cache write and Ed25519 signing keys only on push/trunk jobs.';
    out.push(makeFinding('ci-physics/pr-write-creds', file, job.writeCredLine, msg, fix));
  }
  for (const step of job.steps) checkStepPhysics(file, job, step, fastTier, out);
}

function hasPushTrigger(lines: readonly string[]): boolean {
  for (let i = 0; i < lines.length; i++) {
    const raw = stripInlineComment(lineAt(lines, i));
    const inline = /^on:\s*(.+)$/.exec(raw);
    if (inline?.[1]) return /\bpush\b/.test(inline[1]);
    if (!/^on:\s*$/.test(raw)) continue;
    for (let j = i + 1; j < lines.length; j++) {
      const l = stripInlineComment(lineAt(lines, j));
      if (l.trim() === '') continue;
      if (indentOf(l) === 0) break;
      if (/^\s{2}push(?:\s*:|\s*$)/.test(l) || /^\s*-\s*push\b/.test(l)) return true;
    }
  }
  return false;
}

function readCheckFastScript(repo: string): string {
  const pkgPath = join(repo, 'package.json');
  if (!existsSync(pkgPath)) return '';
  try {
    const raw = readJsonOrNull(pkgPath);
    if (typeof raw !== 'object' || raw === null) return '';
    const scripts: unknown = Reflect.get(raw, 'scripts');
    if (typeof scripts !== 'object' || scripts === null) return '';
    const fast: unknown = Reflect.get(scripts, 'check:fast');
    return typeof fast === 'string' ? fast : '';
  } catch {
    return '';
  }
}

/** Check one GitHub Actions workflow text against all unexemptible CI physics laws. */
export function checkWorkflowPhysics(
  file: string,
  text: string,
  opts?: { readonly checkFastScript?: string; readonly maxPrJobTimeoutMin?: number },
): Finding[] {
  const lines = text.split('\n');
  const topCompile = parseTopLevelCompileCache(lines);
  const isPrWorkflow = hasPullRequestTrigger(lines);
  const pushTrig = hasPushTrigger(lines);
  const fastTier = FAST_TIER_RE.test(text);
  const checkFastScript = opts?.checkFastScript ?? '';
  const maxPrJobTimeoutMin = opts?.maxPrJobTimeoutMin;
  const seenSharedCacheLines = new Set<number>();
  const out: Finding[] = [];
  checkTopConcurrency(file, lines, isPrWorkflow, out);
  const jobs = parseJobs(lines);
  const header = lines.slice(0, lines.findIndex(l => l.startsWith('jobs:'))).map(stripInlineComment).join("\n");
  out.push(...checkCiSource(file, header, isPrWorkflow));
  for (const [i, job] of jobs.entries()) {
    const block = lines.slice(job.line - 1, (jobs[i + 1]?.line ?? lines.length + 1) - 1).map(stripInlineComment).join('\n');
    const pr = isPrWorkflow && !NOT_PR_IF_RE.test(job.jobIf);
    out.push(...checkCiSource(file, block, pr, job.line));
    checkJobPhysics(file, job, topCompile, isPrWorkflow, pushTrig, fastTier, checkFastScript, maxPrJobTimeoutMin, seenSharedCacheLines, out);
  }
  return out;
}

export function checkCiBudget(repo: string): { readonly findings: Finding[]; readonly budget?: CiBudget } {
  const abs = join(repo, CI_BUDGET_FILE);
  if (!existsSync(abs)) return { findings: [] };
  const raw = readJsonOrNull(abs);
  const fail = (why: string): { readonly findings: Finding[] } => ({
    findings: [makeFinding('ci-physics/budget-ratchet', CI_BUDGET_FILE, 1, `CI-17 invalid ${CI_BUDGET_FILE}: ${why}`,
      `Commit a valid ${CI_BUDGET_SCHEMA} file with positive bounds and maxJobTimeoutMinutes <= ${PR_MAX_TIMEOUT_MIN}.`)],
  });
  if (!isRecord(raw)) return fail('expected a JSON object.');
  const extra = Object.keys(raw).find((k) => !BUDGET_KEYS.has(k));
  if (extra !== undefined) return fail(`unknown field "${extra}".`);
  if (raw['schema'] !== CI_BUDGET_SCHEMA) return fail(`schema must be "${CI_BUDGET_SCHEMA}".`);
  const maxPr = raw['maxPrMinutes'], maxCheck = raw['maxCheckSeconds'], maxJob = raw['maxJobTimeoutMinutes'];
  if (!isPosNum(maxPr) || !isPosNum(maxCheck) || !isPosNum(maxJob)) return fail('maxPrMinutes, maxCheckSeconds and maxJobTimeoutMinutes must be > 0.');
  if (maxPr > PR_MAX_TIMEOUT_MIN) return fail(`maxPrMinutes=${maxPr} exceeds ${PR_MAX_TIMEOUT_MIN}.`);
  if (maxJob > PR_MAX_TIMEOUT_MIN) return fail(`maxJobTimeoutMinutes=${maxJob} exceeds ${PR_MAX_TIMEOUT_MIN}.`);
  const stepsRaw = raw['maxStepSeconds'];
  let maxStepSeconds: Record<string, number> | undefined;
  if (stepsRaw !== undefined) {
    if (!isRecord(stepsRaw)) return fail('maxStepSeconds must be an object of positive numbers.');
    maxStepSeconds = {};
    for (const [k, v] of Object.entries(stepsRaw)) {
      if (!isPosNum(v)) return fail(`maxStepSeconds["${k}"] must be a positive number.`);
      maxStepSeconds[k] = v;
    }
  }
  return {
    findings: [],
    budget: {
      schema: CI_BUDGET_SCHEMA, maxPrMinutes: maxPr, maxCheckSeconds: maxCheck, maxJobTimeoutMinutes: maxJob,
      ...(maxStepSeconds ? { maxStepSeconds } : {}),
    },
  };
}

/** Discover and check every .github/workflows/*.{yml,yaml} file unconditionally (cannot be bypassed by filename). */
export function ciPhysicsFindings(repo: string, paths?: ReadonlySet<string>, visible?: readonly string[]): Finding[] {
  const dir = join(repo, WF_DIR);
  const out = checkDaemonParity(repo);
  const budgetCheck = checkCiBudget(repo);
  const checkFastScript = readCheckFastScript(repo);
  const files = (existsSync(dir) ? readdirSync(dir) : [])
    .filter((name) => /\.ya?ml$/.test(name))
    .map((name) => `${WF_DIR}/${name}`)
    .filter((rel) => WF_RE.test(rel) && (!paths || paths.has(rel)))
    .toSorted();
  if (!paths || paths.has(CI_BUDGET_FILE) || files.length > 0) out.push(...budgetCheck.findings);
  for (const rel of visible ?? listSources(repo, [], paths).allVisible) {
    if (paths && !paths.has(rel)) continue;
    if (!/\.[cm]?[jt]s$|\.sh$/.test(rel) || /\.(?:spec|test)\.[cm]?[jt]s$/.test(rel)) continue;
    if (!/(?:^|[./_-])(?:ci|test|tests|runner|worker|controller|signer|shadow|daemon|pr|testloop)(?:[./_-]|$)/i.test(rel)) continue;
    out.push(...checkCiSource(rel, readFileSync(join(repo, rel), 'utf8')));
  }
  const maxPrJobTimeoutMin = budgetCheck.budget?.maxJobTimeoutMinutes;
  const wfOpts = maxPrJobTimeoutMin === undefined ? { checkFastScript } : { checkFastScript, maxPrJobTimeoutMin };
  for (const rel of files) out.push(...checkWorkflowPhysics(rel, readFileSync(join(repo, rel), 'utf8'), wfOpts));
  return out;
}

// CI-11..15 apply to worker source as well as the individual PR-eligible job that launches it.
export function checkCiSource(file: string, source: string, pr = true, line = 1): Finding[] {
  const out: Finding[] = [];
  const shell = /\.(?:sh|ya?ml)$/.test(file);
  const { code, comments } = shell ? { code: source, comments: [] } : lexJs(source);
  let text = '', from = 0;
  for (let n = 0; n < comments.length; n += 2) {
    const start = comments[n] ?? 0, end = comments[n + 1] ?? start;
    text += source.slice(from, start) + source.slice(start, end).replace(/[^\n]/g, ' ');
    from = end;
  }
  text += source.slice(from);
  if (shell) text = text.split('\n').map(l => l.replace(/(?:^|\s)#.*$/, '')).join('\n');
  const add = (rule: string, at: number, reason: string, fix: string): void => {
    const row = line + text.slice(0, at).split('\n').length - 1;
    out.push(makeFinding('ci-physics/' + rule, file, row, reason, fix));
  };
  const warm = (at: number) => add('stripped-warm-env', at, 'CI-11 worker loses the warm environment.',
    'Forward NODE_COMPILE_CACHE and guard socket deletion with the snapshotKey check.');
  const builder = /\b(?:\w*env|\w*allowlist|\w*env_keys|\w*worker_keys)\s*(?::\s*[\w.]+)?\s*[:=]\s*(?:new Set\()?([[{])/gi;
  if (/\bPATH\b/.test(text)) for (const m of code.matchAll(builder)) { // a list without PATH in it is no worker's environment
    const start = m.index + m[0].length, end = code.indexOf(m[1] === '[' ? ']' : '}', start);
    if (end < 0) continue;
    const fields = text.slice(start, end);
    const git = /(?:spawn|execFile)(?:Sync)?\(\s*['"]git['"][^;]*$/.test(text.slice(Math.max(0, m.index - 500), m.index));
    if (!git && /\bPATH\b/.test(fields) && !/NODE_COMPILE_CACHE|\.\.\./.test(fields)) warm(m.index);
  }
  for (const m of text.matchAll(/\bdelete\s+\w+(?:\.|\[['"])(?:\w+_)?PG_POOL_SOCK/g)) {
    if (!/if\s*\([^)]*\bsnapshotKey\b[^)]*\)\s*\{?\s*$/.test(text.slice(0, m.index))) warm(m.index);
  }
  if (pr && /TSBUILDINFO_DIR|_CACHE/.test(text)) {
    const cache = /\b(\w*(?:TSBUILDINFO_DIR|(?:PROOF|MUTATION|MUTANT)_CACHE(?:_DIR|_PATH)?))['"\]]*\s*[:=]/g;
    for (const m of text.matchAll(cache)) {
      const key = (m[1] ?? '').replace(/_(DIR|PATH)$/, '');
      const protect = new RegExp('\\b' + key + '_WRITE[\'"]?\\s*[:=]\\s*[\'"]?0\\b');
      if (!protect.test(text) && !/\b(?:readOnly\s*:\s*true|readonly\s*[:=]\s*true|--read-only\b)|:ro\b/.test(text)) {
        add('pr-writable-compile-cache', m.index, 'CI-12 PR can write shared state.', 'Mount the cache read-only or set ' + key + '_WRITE=0.');
      }
    }
  }
  const privileged = /controller|signer|privileged|ci[/-](?:engine|local|server|cli|worker|daemon)|(?:^|\/)worker\./i.test(file)
    || /SISO_CI_SIGNING|GITHUB_TOKEN|privileged/i.test(code);
  if (privileged && !shell) {
    const spread = /\.\.\.\s*process\s*\.\s*env\b/.exec(code);
    const dynamic = /\bimport\s*\(\s*(?!\s*['"])/.exec(code);
    const unsafe = spread && /\b(?:spawn|execFile|fork)(?:Sync)?\s*\(/.test(code) ? spread : dynamic;
    if (unsafe && (unsafe === spread || !/\brealpathSync\s*\(/.test(code.slice(0, unsafe.index))
      || !/\brelative\s*\(/.test(code.slice(0, unsafe.index)) || !/\bthrow\b/.test(code.slice(0, unsafe.index)))) {
      add('privileged-repo-import', unsafe.index, 'CI-13 privileged controller crosses the PR trust boundary.',
        'Allowlist the worker environment and resolve trusted adapters outside the checkout before import.');
    }
  }
  const cold = /\bhit\s*[:=]\s*false\b/.exec(text);
  if (cold && /runner[-_]?store|bedrock_store|ln\s+-s|\.ready\b/i.test(text)
    && !/--require-warm|REQUIRE_WARM|health[-_]?check/i.test(text)) {
    add('silent-cache-miss', cold.index, 'CI-14 runner store can silently miss.', 'Check runner health or support --require-warm.');
  }
  const sampler = /shadow(?:Sample|Bucket|Tests|_SAMPLE)|sampleShadow|shadow.*random/i.exec(code);
  if (pr && sampler && (shell || /\bpr\b|pull_request|stage[-_ ]?1/i.test(file) || /pull_request|stage[-_ ]?1/i.test(text))) {
    const media = /\b(?:heavy)?media/i.test(text) && !/exclude\w*media|!\w*media|!.*(?:includes|test)\(.*media/i.test(text);
    const cap = /stage[-_ ]?1\w*(?:cap|timeout|budget|deadline)\w*\s*[:=]\s*['"]?[1-9]/i.test(text);
    if (media || !cap) add('stage1-clock-wall', sampler.index, 'CI-15 unbounded PR shadow sampling.',
      'Exclude heavy media from random sampling and set a positive Stage 1 time budget.');
  }
  return out;
}

export const DAEMON_POLICY = {
  schema: 'siso.ci-daemon/1', os: 'linux', isolation: 'container', privileged: false,
  required: ['R1', 'R2', 'R3', 'R4', 'R5', 'R6', 'R7', 'R8', 'R9', 'missing-test', 'prove-live', 'fail-on-skip'],
} as const;

export function checkDaemonParity(repo: string, mode?: 'local-daemon' | 'any-device'): Finding[] {
  const lock = readJsonOrNull(join(repo, 'kit.lock'));
  const config = readJsonOrNull(join(repo, 'gates.config.json'));
  const selected = mode ?? field(field(lock, 'params'), 'ciMode') ?? field(lock, 'ciMode') ?? field(config, 'ciMode');
  if (selected !== 'local-daemon') return [];
  const file = '.siso/ci-daemon.json', value = readJsonOrNull(join(repo, file));
  const required = field(value, 'required');
  const exact = isRecord(value) && Object.keys(value).every(k => Object.hasOwn(DAEMON_POLICY, k))
    && value['schema'] === DAEMON_POLICY.schema && value['os'] === 'linux' && value['isolation'] === 'container' && value['privileged'] === false
    && Array.isArray(required) && required.length === DAEMON_POLICY.required.length && DAEMON_POLICY.required.every(r => required.includes(r));
  if (exact) return [];
  return [makeFinding('ci-physics/local-daemon-parity', file, 1, 'CI-16 local daemon isolation or required checks are missing.',
    'Restore the kit-managed Linux container policy and all required checks.')];
}
