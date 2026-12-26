// SPDX-License-Identifier: MIT
// siso speed-audit: 1-command build/test/check speed X-ray & version ratchet for any repo.
// Flags anything >100ms (slow) / >1000ms (hot), diagnoses WHY from source/command physics, and tracks Nx cuts across versions.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { isRecord, nativeTsc, parseJson } from '../contract/contract.api.ts';
import { FAKE_PROGRAM_FIX, formatSuiteScan, scanSuite } from './scan-suite.ts';
export const SPEED_AUDIT_SCHEMA = 'siso.speed-audit/1';
export const CI_BUDGET_SCHEMA = 'siso.ci-budget/1';
export interface CiBudgetSpec {
  readonly schema: typeof CI_BUDGET_SCHEMA; readonly maxPrMinutes: number; readonly maxCheckSeconds: number;
  readonly maxJobTimeoutMinutes: number; readonly maxStepSeconds?: Readonly<Record<string, number>>;
}
export interface BudgetBreach { readonly target: string; readonly actualMs: number; readonly limitMs: number }
export interface RatchetViolation { readonly field: string; readonly prev: number; readonly curr: number | null }
export type CauseId = 'NESTED_META_RUNNER' | 'SPAWN_STORM' | 'EXTERNAL_INFRA_BOOT' | 'RECURSIVE_TREE_COPY'
  | 'FULL_REPO_WALK' | 'COLD_COMPILER_OR_NPM' | 'UNSIGNED_REPROOF' | 'SLEEP_OR_SERIAL_WAIT'
  | 'BARREL_TAINT_ISOLATION' | 'UNPOOLED_DB_OR_DISK_TMP' | 'IMMUTABLE_REHASH_LOOP'
  | 'SELF_RATE_LIMIT_OR_RETRY_SLEEP' | 'HEAVY_IN_FAST_CLOCK'
  | 'TYPES_STRIPPED_EVERY_PROCESS' | 'FAKE_PROGRAM_BOOTS_NODE' | 'PROMISES_TRACKED_BY_TEST_RUNNER';
export interface CauseFinding { readonly id: CauseId; readonly evidence: string; readonly fix: string; readonly estFloorMs: number }
export interface AuditedItem {
  readonly id: string; readonly kind: 'test' | 'check' | 'cmd'; readonly ms: number; readonly exit: number;
  readonly bucket: 'fast' | 'slow' | 'hot'; readonly pct: number; readonly cumPct: number;
  readonly causes: readonly CauseFinding[]; readonly targetFloorMs: number; readonly potentialX: number;
}
export interface SpeedDiffRow { readonly id: string; readonly prevMs: number; readonly currMs: number; readonly ratio: number; readonly deltaMs: number }
export interface SpeedAuditReport {
  readonly schema: typeof SPEED_AUDIT_SCHEMA; readonly repo: string; readonly version: string; readonly sha: string;
  readonly warnMs: number; readonly hotMs: number; readonly totalMs: number;
  readonly counts: { readonly total: number; readonly fast: number; readonly slow: number; readonly hot: number };
  readonly items: readonly AuditedItem[];
  readonly diff?: { readonly prevVersion: string; readonly totalDeltaMs: number; readonly totalSpeedupX: number;
    readonly regressions: readonly SpeedDiffRow[]; readonly speedups: readonly SpeedDiffRow[] };
  readonly budgetBreaches?: readonly BudgetBreach[];
  readonly ratchetViolations?: readonly RatchetViolation[];
}
interface RawTiming { readonly id: string; readonly kind: 'test' | 'check' | 'cmd'; readonly ms: number; readonly exit: number; readonly cmdText?: string }
interface RuleSpec { readonly id: CauseId; readonly rx: RegExp; readonly minHits?: number; readonly floorMs: number; readonly fix: string }
const RULES: readonly RuleSpec[] = [
  { id: 'NESTED_META_RUNNER', rx: /\b(?:siso-ach-mutate|prove-anti-forge|siso-check\.ts|survivors-and-locks)\b|['"]--test['"]/g, floorMs: 300,
    fix: 'Decouple meta-runner from unit test; test engine on 3 synthetic fixtures and run full sweep once in trunk/ledger (20x-200x).' },
  { id: 'SPAWN_STORM', rx: /\b(?:spawnSync|execFileSync|execSync|runTs|runNode)\s*\(/g, minHits: 2, floorMs: 120,
    fix: 'Import library function/main() in-process + keep 1 CLI smoke test; share 1 pristine git fixture via fastCloneSync (10x-50x).' },
  { id: 'EXTERNAL_INFRA_BOOT', rx: /\b(?:docker|postgres|initdb|psql|quint|apalache|caddy|kamal-proxy|playwright|chromium)\b/gi, floorMs: 500,
    fix: 'Move infra boot to async heavy/rehearsal clock, or use template-DB + savepoint rollback (20x-100x).' },
  { id: 'RECURSIVE_TREE_COPY', rx: /\bcpSync\s*\([^)]*recursive\s*:\s*true/g, floorMs: 80,
    fix: 'Replace recursive cpSync with CoW/hardlink fastCloneSync or pristine base + overlay restore (50x-100x).' },
  { id: 'FULL_REPO_WALK', rx: /\b(?:git\s+(?:log|rev-list)|siso-gates\.ts|siso-oss-check|readdirSync)\b/g, minHits: 2, floorMs: 150,
    fix: 'Scope inner loop to --changed / git index and memoize by commit or tree SHA (10x-100x).' },
  { id: 'COLD_COMPILER_OR_NPM', rx: /\b(?:tsc\b(?!.*--incremental)|npm\s+run\b)/g, floorMs: 250,
    fix: 'Switch to TypeScript 7 tsc --incremental (10x-32x) and invoke binaries directly without npm wrapper (-180ms/call).' },
  { id: 'UNSIGNED_REPROOF', rx: /--live-unsigned|--verify-live/g, floorMs: 160,
    fix: 'Sign witness receipts in CI or move live reproof to async trunk clock (100x-274x).' },
  { id: 'SLEEP_OR_SERIAL_WAIT', rx: /\b(?:setTimeout|Atomics\.wait|sleep\s*\()|for\s*\([^)]*\)\s*\{[^}]*\bawait\b/g, floorMs: 100,
    fix: 'Replace wall sleeps with fake clocks and bound-parallelize independent async work (5x-20x).' },
  { id: 'BARREL_TAINT_ISOLATION', rx: /--test-isolation=process|isolation:\s*['"]process['"]|barrel-taint/g, floorMs: 80,
    fix: 'Run via barrel-pruned siso-test (isolation=none) or split pure helpers from I/O barrels (3x-10x).' },
  { id: 'UNPOOLED_DB_OR_DISK_TMP', rx: /\b(?:Cluster\.start|startPostgres|initdb|pg_ctl)\b|TMPDIR=\/tmp\b/gi, floorMs: 150,
    fix: 'Lease DBs from one warm template pool via siso-test --service-daemon on tmpfs (/dev/shm) (10x-100x).' },
  { id: 'IMMUTABLE_REHASH_LOOP',
    rx: /\b(?:verifyAssets|verifyTree|hashTree|git\s+archive)\b|(?:createHash\s*\(\s*['"]sha(?:256|512)['"]\s*\)[\s\S]*?){2}/g,
    floorMs: 120,
    fix: 'Memoize immutable commit/tree hashes once per SHA instead of re-reading unchanged blobs (10x-50x).' },
  { id: 'SELF_RATE_LIMIT_OR_RETRY_SLEEP',
    rx: new RegExp('\\b(?:429|retry-after|rate[_-]?limit(?:er|ed)?)\\b[\\s\\S]{0,160}\\b(?:sleep|setTimeout|wait|delay)\\b'
      + '|\\b(?:sleep|setTimeout)\\s*\\(\\s*(?:[1-9]\\d{3,}|60_?000)\\b', 'gi'), floorMs: 100,
    fix: 'Inject test-mode clocks or bypass local rate-limiter sleeps in test sweeps (20x-100x).' },
  { id: 'HEAVY_IN_FAST_CLOCK', rx: /\b(?:chromium|playwright|puppeteer|launchBrowser|crucible|chaos|fuzz|negative-compile|must-fail)\b/gi, floorMs: 200,
    fix: 'Move browser E2E, large sims, and compiler negative-tests into test:heavy on trunk (10x-100x).' },
  { id: 'FAKE_PROGRAM_BOOTS_NODE', rx: /#!\/usr\/bin\/env node\b|#!\$\{\s*process\.execPath\s*\}/g, floorMs: 60, fix: FAKE_PROGRAM_FIX },
];
export function diagnoseText(text: string, ms: number): CauseFinding[] {
  const out: CauseFinding[] = [];
  for (const r of RULES) {
    const hits = [...text.matchAll(r.rx)];
    if (hits.length < (r.minHits ?? 1)) continue;
    const sample = [...new Set(hits.slice(0, 4).map((m) => m[0].replace(/\s+/g, ' ').trim().slice(0, 48)))].join(', ');
    out.push({ id: r.id, evidence: `${hits.length}x (${sample})`, fix: r.fix, estFloorMs: Math.min(r.floorMs, ms) });
  }
  return out;
}
export function diagnoseItem(repo: string, item: RawTiming, warnMs: number): CauseFinding[] {
  if (item.ms < warnMs) return [];
  const abs = join(repo, item.id);
  const src = existsSync(abs) ? readFileSync(abs, 'utf8') : '';
  const corpus = `${item.id}\n${item.cmdText ?? ''}\n${src}`;
  const found = diagnoseText(corpus, item.ms);
  if (found.length > 0) return found;
  return [{ id: 'FULL_REPO_WALK', evidence: `${item.ms}ms with no obvious subprocess/infra marker`,
    fix: 'Profile with node --cpu-prof on this target to isolate hot CPU/I/O loop and cut to <100ms.', estFloorMs: Math.min(100, item.ms) }];
}
export function parseTimingLog(text: string): RawTiming[] {
  const out: RawTiming[] = [];
  for (const line of text.split('\n')) {
    const mStep = /^(PASS|FAIL)\s+(\S+)\s+(\d+)\s*ms\b/.exec(line.trim());
    if (mStep) { out.push({ id: mStep[2] ?? '', kind: 'check', ms: Number(mStep[3]), exit: mStep[1] === 'PASS' ? 0 : 1 }); continue; }
    const mRow = /^\s*(\d+)\s*ms\s+(?:\(rc=(\d+)\)\s+)?(\S+)/.exec(line);
    if (mRow) out.push({ id: mRow[3] ?? '', kind: 'test', ms: Number(mRow[1]), exit: Number(mRow[2] ?? 0) });
  }
  return out;
}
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
export function formatAudit(r: SpeedAuditReport, topN = 15): string {
  const head = `SPEED AUDIT ${r.version}@${r.sha} | total=${r.totalMs}ms | items=${r.counts.total}`
    + ` (fast<${r.warnMs}ms: ${r.counts.fast}, slow: ${r.counts.slow}, hot>=${r.hotMs}ms: ${r.counts.hot})`;
  const out = [head];
  for (const x of r.items.slice(0, topN)) {
    const tag = x.exit !== 0 ? 'FAIL' : x.bucket === 'hot' ? 'HOT ' : x.bucket === 'slow' ? 'SLOW' : 'FAST';
    const why = x.causes.map((c) => `${c.id}[${c.evidence}]`).join(' + ') || 'within budget';
    out.push(`  [${tag}] ${String(x.ms).padStart(7)}ms (${String(x.pct).padStart(4)}%, cum ${String(x.cumPct).padStart(5)}%)  ${x.id}  -> ${why}`);
    if (x.bucket !== 'fast' && x.causes[0]) out.push(`         cut ~${x.potentialX}x (floor ~${x.targetFloorMs}ms): ${x.causes[0].fix}`);
  }
  if (r.diff) {
    out.push(`DIFF vs ${r.diff.prevVersion}: delta=${r.diff.totalDeltaMs}ms (${r.diff.totalSpeedupX}x)`
      + ` | regressions=${r.diff.regressions.length} speedups=${r.diff.speedups.length}`);
    for (const g of r.diff.regressions.slice(0, 5)) out.push(`  REGRESS ${g.id}: ${g.prevMs}ms -> ${g.currMs}ms (${g.ratio}x)`);
    for (const s of r.diff.speedups.slice(0, 5)) out.push(`  SPEEDUP ${s.id}: ${s.prevMs}ms -> ${s.currMs}ms (${s.ratio}x faster, ${s.deltaMs}ms)`);
  }
  if (r.budgetBreaches) {
    out.push(`BUDGET: ${r.budgetBreaches.length === 0 ? 'PASS' : `FAIL (${r.budgetBreaches.length} breach(es))`}`);
    for (const b of r.budgetBreaches) out.push(`  BUDGET BREACH ${b.target}: ${b.actualMs}ms > ${b.limitMs}ms`);
  }
  if (r.ratchetViolations) {
    out.push(`RATCHET: ${r.ratchetViolations.length === 0 ? 'PASS' : `FAIL (${r.ratchetViolations.length} loosened)`}`);
    for (const v of r.ratchetViolations) out.push(`  RATCHET FAIL ${v.field}: ${v.prev} -> ${v.curr ?? 'removed'}`);
  }
  return `${out.join('\n')}\n`;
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
  + ' [--ci-log FILE] [--save FILE] [--compare FILE] [--budget FILE] [--ratchet-from FILE] [--fail-over-ms N] [--fail-on-regression] [--json]\n';
export function speedAuditMain(argv: readonly string[], kitRoot = resolve(import.meta.dirname, '../..')): number {
  let v;
  try {
    ({ values: v } = parseArgs({ args: [...argv], options: {
      repo: { type: 'string', default: '.' }, 'warn-ms': { type: 'string', default: '100' }, 'hot-ms': { type: 'string', default: '1000' },
      'timeout-ms': { type: 'string', default: '60000' }, top: { type: 'string', default: '15' }, 'measure-tests': { type: 'string' },
      'ci-log': { type: 'string' }, cmd: { type: 'string', multiple: true }, probe: { type: 'boolean', default: false },
      'scan-suite': { type: 'boolean', default: false },
      save: { type: 'string' }, compare: { type: 'string' }, budget: { type: 'string' }, 'ratchet-from': { type: 'string' },
      'fail-over-ms': { type: 'string' }, 'fail-on-regression': { type: 'boolean', default: false },
      json: { type: 'boolean', default: false }, help: { type: 'boolean', default: false },
    } }));
  } catch (e) { process.stderr.write(`speed-audit: ${e instanceof Error ? e.message : String(e)}\n`); return 2; }
  if (v.help) { process.stdout.write(AUDIT_USAGE); return 0; }
  if (v['ratchet-from'] && !v.budget) { process.stderr.write('speed-audit: --ratchet-from requires --budget\n'); return 2; }
  const repo = resolve(v.repo), warnMs = Number(v['warn-ms']), hotMs = Number(v['hot-ms']), timeoutMs = Number(v['timeout-ms']);
  if (v['scan-suite']) {
    const scan = scanSuite(repo);
    if (v.save) { mkdirSync(dirname(resolve(v.save)), { recursive: true }); writeFileSync(resolve(v.save), `${JSON.stringify(scan, null, 2)}\n`); }
    process.stdout.write(v.json ? `${JSON.stringify(scan, null, 2)}\n` : formatSuiteScan(scan));
    return 0;
  }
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
  if (v.save) { mkdirSync(dirname(resolve(v.save)), { recursive: true }); writeFileSync(resolve(v.save), `${JSON.stringify(report, null, 2)}\n`); }
  process.stdout.write(v.json ? `${JSON.stringify(report, null, 2)}\n` : formatAudit(report, Number(v.top)));
  const failedTest = Boolean(v['measure-tests']) && report.items.some((i) => i.kind === 'test' && i.exit !== 0);
  const overCap = v['fail-over-ms'] !== undefined && report.items.some((i) => i.ms > Number(v['fail-over-ms']));
  const regressed = v['fail-on-regression'] && (report.diff?.regressions.length ?? 0) > 0;
  const overBudget = (budgetBreaches?.length ?? 0) > 0;
  const loosened = (ratchetViolations?.length ?? 0) > 0;
  return failedTest || overCap || regressed || overBudget || loosened ? 1 : 0;
}
