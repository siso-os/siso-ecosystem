// SPDX-License-Identifier: MIT
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { FAKE_PROGRAM_FIX } from '../scan-suite.ts';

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
export interface RawTiming { readonly id: string; readonly kind: 'test' | 'check' | 'cmd'; readonly ms: number; readonly exit: number;
  readonly cmdText?: string }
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
