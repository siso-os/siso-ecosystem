// SPDX-License-Identifier: MIT
// siso speed-audit: 1-command build/test/check speed X-ray & version ratchet for any repo.
// Flags anything >100ms (slow) / >1000ms (hot), diagnoses WHY from source/command physics, and tracks Nx cuts across versions.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { isRecord, nativeTsc, parseJson } from '../contract/contract.api.ts';
import { formatSuiteScan, scanSuite } from './scan-suite.ts';
import { ciAudit, ciFlags } from './ci-detectors.ts';
import { CI_BUDGET_SCHEMA, SPEED_AUDIT_SCHEMA, diagnoseItem as baseItem, diagnoseText as baseText, formatAudit, parseTimingLog,
  type CauseFinding, type AuditedItem, type BudgetBreach, type CiBudgetSpec, type RatchetViolation, type RawTiming, type SpeedAuditReport, type SpeedDiffRow,
} from './ci-detectors/timing-rules.ts';
export * from './ci-detectors/timing-rules.ts';
function repoMeta(repo: string): { version: string; sha: string } {
  let version = '0.0.0';
  const pkgPath = join(repo, 'package.json');
  if (existsSync(pkgPath)) {
    const pkg = parseJson(readFileSync(pkgPath, 'utf8'));
    if (isRecord(pkg) && typeof pkg['version'] === 'string') version = pkg['version'];
  }
  const r = spawnSync('git', ['-C', repo, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8', timeout: 5_000 });
  return { version, sha: r.status === 0 ? r.stdout.trim() : 'untracked' };
}
function timeCmd(repo: string, id: string, kind: RawTiming['kind'], bin: string, args: readonly string[], timeoutMs: number): RawTiming {
  const t0 = performance.now();
  const r = spawnSync(bin, args, { cwd: repo, encoding: 'utf8', timeout: timeoutMs, env: { ...process.env, TZ: 'UTC' } });
  return { id, kind, ms: Math.round(performance.now() - t0), exit: r.status ?? 1, cmdText: `${bin} ${args.join(' ')}` };
}
function probeRepo(repo: string, kitRoot: string, timeoutMs: number): RawTiming[] {
  const out: RawTiming[] = [];
  const binOf = (name: string): string | null =>
    [join(repo, 'node_modules/.bin', name), join(kitRoot, 'node_modules/.bin', name)].find((p) => existsSync(p)) ?? null;
  const tsgo = nativeTsc(repo, kitRoot), tsc = binOf('tsc');
  if (existsSync(join(repo, 'tsconfig.json'))) {
    const a = ['-p', 'tsconfig.json', '--noEmit', '--incremental', '--tsBuildInfoFile', '.out/speed-audit.tsbuildinfo'];
    if (tsgo) out.push(timeCmd(repo, 'probe:tsgo-warm', 'check', tsgo, a, timeoutMs));
    else if (tsc) out.push(timeCmd(repo, 'probe:tsc', 'check', tsc, ['-p', 'tsconfig.json', '--noEmit'], timeoutMs));
  }
  const ox = binOf('oxlint');
  const oxArgs = ['-c', join(kitRoot, 'packages/lint/oxlint.json'), '--ignore-pattern', '**/fixtures/**', '.'];
  if (ox) out.push(timeCmd(repo, 'probe:oxlint', 'check', ox, oxArgs, timeoutMs));
  return out;
}
export function compareAudits(curr: readonly AuditedItem[], prev: SpeedAuditReport): NonNullable<SpeedAuditReport['diff']> {
  const prevById = new Map(prev.items.map((x) => [x.id, x.ms]));
  const regressions: SpeedDiffRow[] = [], speedups: SpeedDiffRow[] = [];
  for (const c of curr) {
    const p = prevById.get(c.id);
    if (p === undefined || p <= 0) continue;
    const ratio = Math.round((c.ms / p) * 100) / 100, deltaMs = c.ms - p;
    if (deltaMs >= 50 && ratio >= 1.25) regressions.push({ id: c.id, prevMs: p, currMs: c.ms, ratio, deltaMs });
    else if (deltaMs <= -50 && p / Math.max(1, c.ms) >= 1.25) {
      speedups.push({ id: c.id, prevMs: p, currMs: c.ms, ratio: Math.round((p / Math.max(1, c.ms)) * 100) / 100, deltaMs });
    }
  }
  const currTotal = curr.reduce((s, x) => s + x.ms, 0);
  const prevMatchedTotal = curr.reduce((s, x) => s + (prevById.get(x.id) ?? 0), 0);
  const baseTotal = prevMatchedTotal > 0 ? prevMatchedTotal : prev.totalMs;
  return {
    prevVersion: prev.version, totalDeltaMs: currTotal - baseTotal,
    totalSpeedupX: currTotal > 0 ? Math.round((baseTotal / currTotal) * 100) / 100 : 1,
    regressions: regressions.toSorted((a, b) => b.deltaMs - a.deltaMs), speedups: speedups.toSorted((a, b) => a.deltaMs - b.deltaMs),
  };
}
export function buildAudit(repo: string, raw: readonly RawTiming[], opts: { warnMs: number; hotMs: number; prev?: SpeedAuditReport }): SpeedAuditReport {
  const sorted = [...raw].toSorted((a, b) => b.ms - a.ms);
  const totalMs = sorted.reduce((s, x) => s + x.ms, 0);
  let cum = 0;
  const items: AuditedItem[] = sorted.map((x) => {
    cum += x.ms;
    const causes = diagnoseItem(repo, x, opts.warnMs);
    const targetFloorMs = causes.length > 0 ? Math.min(...causes.map((c) => c.estFloorMs)) : x.ms;
    const bucket = x.ms >= opts.hotMs ? 'hot' : x.ms >= opts.warnMs ? 'slow' : 'fast';
    return {
      id: x.id, kind: x.kind, ms: x.ms, exit: x.exit, bucket,
      pct: totalMs > 0 ? Math.round((x.ms / totalMs) * 1000) / 10 : 0, cumPct: totalMs > 0 ? Math.round((cum / totalMs) * 1000) / 10 : 0,
      causes, targetFloorMs, potentialX: targetFloorMs > 0 ? Math.round((x.ms / targetFloorMs) * 10) / 10 : 1,
    };
  });
  const meta = repoMeta(repo);
  const count = (b: AuditedItem['bucket']): number => items.filter((i) => i.bucket === b).length;
  return {
    schema: SPEED_AUDIT_SCHEMA, repo, version: meta.version, sha: meta.sha, warnMs: opts.warnMs, hotMs: opts.hotMs, totalMs,
    counts: { total: items.length, fast: count('fast'), slow: count('slow'), hot: count('hot') }, items,
    ...(opts.prev ? { diff: compareAudits(items, opts.prev) } : {}),
  };
}
const isPosNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0;
function loadCiBudget(filePath: string): CiBudgetSpec {
  const raw = parseJson(readFileSync(filePath, 'utf8'));
  if (!isRecord(raw) || raw['schema'] !== CI_BUDGET_SCHEMA) throw new Error(`expected ${CI_BUDGET_SCHEMA} object in ${filePath}`);
  const maxPr = raw['maxPrMinutes'], maxCheck = raw['maxCheckSeconds'], maxJob = raw['maxJobTimeoutMinutes'];
  if (!isPosNum(maxPr) || !isPosNum(maxCheck) || !isPosNum(maxJob) || maxPr > 30 || maxJob > 30) {
    throw new Error(`invalid budget bounds in ${filePath}`);
  }
  let maxStepSeconds: Record<string, number> | undefined;
  if (raw['maxStepSeconds'] !== undefined) {
    if (!isRecord(raw['maxStepSeconds'])) throw new Error(`invalid maxStepSeconds in ${filePath}`);
    maxStepSeconds = {};
    for (const [k, v] of Object.entries(raw['maxStepSeconds'])) {
      if (!isPosNum(v)) throw new Error(`invalid maxStepSeconds["${k}"] in ${filePath}`);
      maxStepSeconds[k] = v;
    }
  }
  return {
    schema: CI_BUDGET_SCHEMA, maxPrMinutes: maxPr, maxCheckSeconds: maxCheck, maxJobTimeoutMinutes: maxJob,
    ...(maxStepSeconds ? { maxStepSeconds } : {}),
  };
}
export function checkAuditBudget(report: SpeedAuditReport, budget: CiBudgetSpec): BudgetBreach[] {
  const breaches: BudgetBreach[] = [];
  const totalCap = Math.round(budget.maxCheckSeconds * 1000);
  if (report.totalMs > totalCap) breaches.push({ target: 'total', actualMs: report.totalMs, limitMs: totalCap });
  for (const [stepId, sec] of Object.entries(budget.maxStepSeconds ?? {})) {
    const cap = Math.round(sec * 1000);
    const hit = report.items.find((i) => i.id === stepId || i.id === `probe:${stepId}`);
    if (hit && hit.ms > cap) breaches.push({ target: stepId, actualMs: hit.ms, limitMs: cap });
  }
  return breaches;
}
export function checkBudgetRatchet(curr: CiBudgetSpec, prev: CiBudgetSpec): RatchetViolation[] {
  const out: RatchetViolation[] = [];
  if (curr.maxPrMinutes > prev.maxPrMinutes) out.push({ field: 'maxPrMinutes', prev: prev.maxPrMinutes, curr: curr.maxPrMinutes });
  if (curr.maxCheckSeconds > prev.maxCheckSeconds) out.push({ field: 'maxCheckSeconds', prev: prev.maxCheckSeconds, curr: curr.maxCheckSeconds });
  if (curr.maxJobTimeoutMinutes > prev.maxJobTimeoutMinutes) {
    out.push({ field: 'maxJobTimeoutMinutes', prev: prev.maxJobTimeoutMinutes, curr: curr.maxJobTimeoutMinutes });
  }
  for (const [k, prevVal] of Object.entries(prev.maxStepSeconds ?? {})) {
    const currVal = curr.maxStepSeconds?.[k];
    if (currVal === undefined) out.push({ field: `maxStepSeconds.${k}`, prev: prevVal, curr: null });
    else if (currVal > prevVal) out.push({ field: `maxStepSeconds.${k}`, prev: prevVal, curr: currVal });
  }
  return out;
}
const AUDIT_USAGE = 'usage: siso speed-audit [--repo DIR] [--scan-suite] [--probe] [--measure-tests f1,f2] [--cmd label=cmd]'
  + ' [--ci-log FILE] [--save FILE] [--compare FILE] [--budget FILE] [--ratchet-from FILE] [--fail-over-ms N] [--fail-on-regression] [--json]\n'
  + '       [--actions-repo OWNER/REPO | --actions-json FILE] [--actions-limit N] [--as-of UTC] [--runner-slots N] [--proof-events FILE]\n';
function options(argv: readonly string[]) {
  return parseArgs({ args: [...argv], options: {
    ...ciFlags,
    repo: { type: 'string', default: '.' }, 'warn-ms': { type: 'string', default: '100' }, 'hot-ms': { type: 'string', default: '1000' },
    'timeout-ms': { type: 'string', default: '60000' }, top: { type: 'string', default: '15' }, 'measure-tests': { type: 'string' },
    'ci-log': { type: 'string' }, cmd: { type: 'string', multiple: true }, probe: { type: 'boolean', default: false },
    'scan-suite': { type: 'boolean', default: false },
    save: { type: 'string' }, compare: { type: 'string' }, budget: { type: 'string' }, 'ratchet-from': { type: 'string' },
    'fail-over-ms': { type: 'string' }, 'fail-on-regression': { type: 'boolean', default: false },
    json: { type: 'boolean', default: false }, help: { type: 'boolean', default: false },
  } }).values;
}
type Options = ReturnType<typeof options>;

function emit(v: Options, data: unknown, formatted?: string): number {
  const json = `${JSON.stringify(data, null, 2)}\n`;
  if (v.save) {
    mkdirSync(dirname(resolve(v.save)), { recursive: true });
    writeFileSync(resolve(v.save), json);
  }
  process.stdout.write(v.json ? json : formatted ?? json);
  return 0;
}
function runCi(repo: string, v: Options): number {
  if (v.cmd || v.probe || v['measure-tests'] || v['ci-log'] || v.compare || v.budget || v['fail-over-ms'] || v['fail-on-regression']) {
    process.stderr.write('speed-audit: CI evidence cannot be combined with timing, comparison or budget flags\n');
    return 2;
  }
  try {
    return emit(v, ciAudit(repo, v, v['scan-suite']));
  } catch (e) {
    const msg = e instanceof Error && e.message.startsWith('invalid CI evidence:') ? e.message : 'invalid or unreadable CI snapshot or events';
    process.stderr.write(`speed-audit: ${msg}\n`);
    return 2;
  }
}
export function speedAuditMain(argv: readonly string[], kitRoot = resolve(import.meta.dirname, '../..')): number {
  let v;
  try { v = options(argv); } catch (e) { process.stderr.write(`speed-audit: ${e instanceof Error ? e.message : String(e)}\n`); return 2; }
  if (v.help) { process.stdout.write(AUDIT_USAGE); return 0; }
  if (v['ratchet-from'] && !v.budget) { process.stderr.write('speed-audit: --ratchet-from requires --budget\n'); return 2; }
  const repo = resolve(v.repo), warnMs = Number(v['warn-ms']), hotMs = Number(v['hot-ms']), timeoutMs = Number(v['timeout-ms']);
  if (Object.keys(ciFlags).some((k) => Object.hasOwn(v, k))) return runCi(repo, v);
  if (v['scan-suite']) {
    const scan = scanSuite(repo);
    return emit(v, scan, formatSuiteScan(scan));
  }
  return measure(v, repo, kitRoot, warnMs, hotMs, timeoutMs);
}

function measure(v: Options, repo: string, kitRoot: string, warnMs: number, hotMs: number, timeoutMs: number): number {
  let budgetSpec: CiBudgetSpec | undefined;
  let prevBudget: CiBudgetSpec | undefined;
  try {
    if (v.budget) budgetSpec = loadCiBudget(resolve(v.budget));
    if (v['ratchet-from']) prevBudget = loadCiBudget(resolve(v['ratchet-from']));
  } catch (e) { process.stderr.write(`speed-audit: ${e instanceof Error ? e.message : String(e)}\n`); return 1; }
  const raw: RawTiming[] = [];
  if (v['ci-log']) raw.push(...parseTimingLog(readFileSync(resolve(v['ci-log']), 'utf8')));
  if (v['measure-tests']) {
    for (const f of v['measure-tests'].split(',').map((s) => s.trim()).filter(Boolean)) {
      raw.push(timeCmd(repo, f, 'test', process.execPath, ['--test', f], timeoutMs));
    }
  }
  for (const spec of v.cmd ?? []) {
    const eq = spec.indexOf('=');
    if (eq <= 0) { process.stderr.write(`speed-audit: --cmd expects label=command, got ${spec}\n`); return 2; }
    const parts = spec.slice(eq + 1).trim().split(/\s+/);
    const [bin = '', ...args] = parts;
    if (bin) raw.push(timeCmd(repo, spec.slice(0, eq), 'cmd', bin, args, timeoutMs));
  }
  if (v.probe) raw.push(...probeRepo(repo, kitRoot, timeoutMs));
  if (raw.length === 0) {
    const mem = join(repo, '.out/test-cache/memory.json');
    if (existsSync(mem)) {
      const parsed = parseJson(readFileSync(mem, 'utf8'));
      const timings = isRecord(parsed) && isRecord(parsed['timings']) ? parsed['timings'] : {};
      for (const [f, ms] of Object.entries(timings)) if (typeof ms === 'number') raw.push({ id: f, kind: 'test', ms: Math.round(ms), exit: 0 });
    }
    raw.push(...probeRepo(repo, kitRoot, timeoutMs));
  }
  const prev = v.compare && existsSync(resolve(v.compare)) ? (parseJson(readFileSync(resolve(v.compare), 'utf8')) as SpeedAuditReport) : undefined;
  const base = buildAudit(repo, raw, { warnMs, hotMs, ...(prev ? { prev } : {}) });
  const budgetBreaches = budgetSpec ? checkAuditBudget(base, budgetSpec) : undefined;
  const ratchetViolations = budgetSpec && prevBudget ? checkBudgetRatchet(budgetSpec, prevBudget) : undefined;
  const report: SpeedAuditReport = {
    ...base,
    ...(budgetBreaches ? { budgetBreaches } : {}),
    ...(ratchetViolations ? { ratchetViolations } : {}),
  };
  emit(v, report, formatAudit(report, Number(v.top)));
  const failedTest = Boolean(v['measure-tests']) && report.items.some((i) => i.kind === 'test' && i.exit !== 0);
  const overCap = v['fail-over-ms'] !== undefined && report.items.some((i) => i.ms > Number(v['fail-over-ms']));
  const regressed = v['fail-on-regression'] && (report.diff?.regressions.length ?? 0) > 0;
  const overBudget = (budgetBreaches?.length ?? 0) > 0;
  const loosened = (ratchetViolations?.length ?? 0) > 0;
  return failedTest || overCap || regressed || overBudget || loosened ? 1 : 0;
}

const RULES = [
  { id: 'TYPES_STRIPPED_EVERY_PROCESS', rx: /\bnode\s+(?:--[\w=-]+\s+)*(?:[^\n;]*?\.[cm]?ts\b|--experimental-strip-types\b)/,
    fix: 'Precompile typed entry points once and reuse the emitted modules across test processes.' },
  { id: 'PROMISES_TRACKED_BY_TEST_RUNNER', rx: /\bfor\s*(?:await\s*)?\([^)]*\)\s*\{?[^}]*\bawait\b/,
    fix: 'Profile async_hooks and isolate promise-heavy simulations in a worker with assertions on the result.' },
] as const;
function extraRules(text: string, ms: number): CauseFinding[] {
  return RULES.flatMap(({ id, rx, fix }) => {
    if (id === 'PROMISES_TRACKED_BY_TEST_RUNNER' && (!/node:test|\btest\s*\(/.test(text) || /worker_threads|new Worker/.test(text))) return [];
    const hit = rx.exec(text);
    return hit ? [{ id, evidence: hit[0].slice(0, 48), fix, estFloorMs: Math.min(ms, 80) }] : [];
  });
}
export function diagnoseText(text: string, ms: number): CauseFinding[] {
  return [...baseText(text, ms), ...extraRules(text, ms)];
}
export function diagnoseItem(repo: string, item: RawTiming, warnMs: number): CauseFinding[] {
  if (item.ms < warnMs) return [];
  const path = join(repo, item.id);
  const found = diagnoseText([item.id, item.cmdText, existsSync(path) ? readFileSync(path, 'utf8') : ''].join('\n'), item.ms);
  return found.length ? found : baseItem(repo, item, warnMs);
}
