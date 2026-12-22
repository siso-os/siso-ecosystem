// SPDX-License-Identifier: MIT
// Pure-static (<1s, zero execution, zero RAM spike) test/build suite X-ray for any repo.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isRecord, parseJson } from '../contract/contract.api.ts';
import { classify, DEFAULT_GLOBS, discover, makeGraph, testGlobs } from '../testloop/index.ts';
import type { CauseId } from './speed-audit.ts';
export const SUITE_SCAN_SCHEMA = 'siso.suite-scan/1';
export type SuiteBucket = 'pureFastUnit' | 'dbPooled' | 'dbUnpooled' | 'browserE2e' | 'compilerSpawn' | 'heavySim' | 'immutableHash' | 'otherIo';
export interface SuiteFinding {
  readonly id: CauseId; readonly severity: 'high' | 'medium'; readonly count: number;
  readonly summary: string; readonly fix: string; readonly samples: readonly string[];
}
export interface SuiteScanReport {
  readonly schema: typeof SUITE_SCAN_SCHEMA; readonly repo: string; readonly defaultTestFiles: number;
  readonly buckets: Readonly<Record<SuiteBucket, number>>;
  readonly isolation: { readonly none: number; readonly process: number; readonly barrelRescued: number };
  readonly samples: Readonly<Record<SuiteBucket, readonly string[]>>;
  readonly findings: readonly SuiteFinding[];
}
/** Measured 22 Dec 2026 on 22 tests of one deploy script, 167 -> 47 CPU-s with the same assertions. */
export const FAKE_PROGRAM_FIX = 'Answer from a shell `case` or a prepared reply file: a stand-in for git or ssh that starts Node pays its start on every call.';
const PROC_TAINT = /\b(?:process\.(?:chdir|exit|umask)|mock\.module|child_process)\b|\b(?:spawn|spawnSync|execFile|execFileSync|execSync)\s*\(/;
const RX = {
  browser: /\b(?:chromium|playwright|puppeteer|launchBrowser|chrome-e2e)\b/i,
  compiler: /\b(?:tsc|tsgo)\b/i, spawn: /\b(?:spawn|spawnSync|execFile|execFileSync|execSync|child_process)\b/,
  sim: /\b(?:crucible|dtu-bridge|chaos|fuzz|monte.?carlo)\b/i, hash: /\b(?:verifyAssets|verifyTree|hashTree|git\s+archive)\b/,
  dbUnpooled: /\b(?:Cluster\.start|startPostgres|initdb\b|pg_ctl\b)\b/,
  dbPooled: /\b(?:leaseDb|withDb|createTestDb|pg\.Pool|CREATE\s+DATABASE|postgres|pgPool)\b/i,
  rateSleep: new RegExp('\\b(?:429|retry-after|rate[_-]?limit(?:er|ed)?)\\b[\\s\\S]{0,160}\\b(?:sleep|setTimeout|wait|delay)\\b'
    + '|\\b(?:sleep|setTimeout)\\s*\\(\\s*(?:[1-9]\\d{3,}|60_?000)\\b', 'i'),
  fakeNode: /#!\/usr\/bin\/env node\b|#!\$\{\s*process\.execPath\s*\}/,
  promiseSim: /\b(?:simulat\w*|fuzz\w*|chaos|scenarios?|every(?:Ordered)?Pair\w*)\b/i, awaitLoop: /\bfor\s*(?:await\s*)?\([^)]*\)\s*\{?[^}]*\bawait\b/,
} as const;
/** The oldest Node major a repository says it runs on: its version file, its workflows, then package.json engines. */
export function nodeMajor(repo: string, workflows: string, pkg: unknown): number | null {
  const pins = ['.nvmrc', '.node-version'].map((f) => join(repo, f)).filter((f) => existsSync(f)).map((f) => readFileSync(f, 'utf8'));
  const engines = isRecord(pkg) && isRecord(pkg['engines']) ? pkg['engines']['node'] : null;
  const said = [...pins, ...[...workflows.matchAll(/node-version:\s*['"]?([\w.]+)/g)].map((m) => m[1] ?? '')];
  const majors = (said.length > 0 ? said : [typeof engines === 'string' ? engines : '']).flatMap((v) => /\d+/.exec(v)?.[0] ?? []).map(Number);
  return majors.length > 0 ? Math.min(...majors) : null;
}
function readPkg(repo: string): { pkg: unknown; scripts: Record<string, string> } {
  const p = join(repo, 'package.json');
  if (!existsSync(p)) return { pkg: null, scripts: {} };
  const pkg = parseJson(readFileSync(p, 'utf8'));
  const raw = isRecord(pkg) && isRecord(pkg['scripts']) ? pkg['scripts'] : {};
  const scripts: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) if (typeof v === 'string') scripts[k] = v;
  return { pkg, scripts };
}
const wfText = (repo: string): string => {
  const dir = join(repo, '.github', 'workflows');
  return existsSync(dir) ? readdirSync(dir).filter((f) => /\.ya?ml$/.test(f)).map((f) => readFileSync(join(dir, f), 'utf8')).join('\n') : '';
};
const bucketOf = (src: string, pure: boolean): SuiteBucket =>
  RX.browser.test(src) ? 'browserE2e' : (RX.compiler.test(src) && RX.spawn.test(src)) ? 'compilerSpawn'
    : RX.sim.test(src) ? 'heavySim' : RX.hash.test(src) ? 'immutableHash'
      : RX.dbUnpooled.test(src) ? 'dbUnpooled' : RX.dbPooled.test(src) ? 'dbPooled' : pure ? 'pureFastUnit' : 'otherIo';
export function scanSuite(repo: string): SuiteScanReport {
  const { pkg, scripts } = readPkg(repo);
  const globs = testGlobs(pkg);
  const files = discover(repo, globs.length > 0 ? globs : DEFAULT_GLOBS);
  const graph = makeGraph(repo);
  const buckets: Record<SuiteBucket, number> = {
    pureFastUnit: 0, dbPooled: 0, dbUnpooled: 0, browserE2e: 0, compilerSpawn: 0, heavySim: 0, immutableHash: 0, otherIo: 0,
  };
  const samples: Record<SuiteBucket, string[]> = {
    pureFastUnit: [], dbPooled: [], dbUnpooled: [], browserE2e: [], compilerSpawn: [], heavySim: [], immutableHash: [], otherIo: [],
  };
  let isoNone = 0, isoProc = 0, barrelRescued = 0;
  const barrelSamples: string[] = [], rateSleepSamples: string[] = [], fakeNode: string[] = [], promiseSims: string[] = [];
  for (const f of files) {
    const src = graph.text(f), cls = classify(graph, f);
    if (cls.isolation === 'none') {
      isoNone++;
      const cl = graph.closure(f), reach = new Set(cl.reachable);
      if (cl.files.some((d) => !reach.has(d) && PROC_TAINT.test(graph.text(d)))) { barrelRescued++; if (barrelSamples.length < 5) barrelSamples.push(f); }
    } else isoProc++;
    const b = bucketOf(src, cls.isolation === 'none');
    buckets[b]++;
    if (samples[b].length < 5) samples[b].push(f);
    if (RX.fakeNode.test(src)) fakeNode.push(f);
    if (RX.promiseSim.test(src) && RX.awaitLoop.test(src) && !/\bWorker\s*\(|\bworker_threads\b/.test(src)) promiseSims.push(f);
    if (RX.rateSleep.test(src) && rateSleepSamples.length < 5) rateSleepSamples.push(f);
  }
  const findings: SuiteFinding[] = [];
  const push = (id: CauseId, severity: 'high' | 'medium', count: number, summary: string, fix: string, s: readonly string[]): void => {
    findings.push({ id, severity, count, summary, fix, samples: s.slice(0, 5) });
  };
  const tc = scripts['typecheck'] ?? '';
  if (/\btsc\b/.test(tc) && !/\btsgo\b|--incremental/.test(tc)) {
    push('COLD_COMPILER_OR_NPM', 'high', 1, `scripts.typecheck invokes cold JS tsc (${tc.slice(0, 72)}).`,
      'Switch to tsgo --noEmit --incremental --tsBuildInfoFile .out/tsgo.tsbuildinfo (10x-35x).', ['package.json']);
  }
  const heavy = buckets.browserE2e + buckets.heavySim + buckets.compilerSpawn + buckets.immutableHash;
  if (heavy > 0 && !scripts['test:fast']) {
    push('HEAVY_IN_FAST_CLOCK', 'high', heavy,
      `${heavy} heavy file(s) (browser=${buckets.browserE2e}, sim=${buckets.heavySim}, `
        + `compiler=${buckets.compilerSpawn}, hash=${buckets.immutableHash}) in npm test.`,
      'Split into test:fast (pure + pooled) and test:heavy (browser/sim/tsc/hash) on trunk.',
      [...samples.browserE2e, ...samples.heavySim, ...samples.compilerSpawn, ...samples.immutableHash]);
  }
  const dbNeedsTmpfs = buckets.dbPooled > 0 && !/\/dev\/shm|SISO_PG_TMP|tmpfs/i.test(`${wfText(repo)}\n${scripts['test'] ?? ''}`);
  if (buckets.dbUnpooled > 0 || dbNeedsTmpfs) {
    push('UNPOOLED_DB_OR_DISK_TMP', 'high', buckets.dbUnpooled || buckets.dbPooled,
      `${buckets.dbUnpooled} unpooled DB and ${buckets.dbPooled} pooled DB test(s)${dbNeedsTmpfs ? ' without /dev/shm tmpfs configured.' : '.'}`,
      'Boot one warm pool via siso-test --service-daemon and set SISO_PG_TMP=/dev/shm on Linux CI.',
      samples.dbUnpooled.length ? samples.dbUnpooled : samples.dbPooled);
  }
  if (barrelRescued > 0) {
    push('BARREL_TAINT_ISOLATION', 'medium', barrelRescued,
      `${barrelRescued} pure test(s) import mixed barrels and would be forced into isolation=process without barrel pruning.`,
      'Run via siso-test (barrel-pruned isolation=none) or split pure helpers out of I/O barrels.', barrelSamples);
  }
  if (files.length >= 50 && !/siso-test/.test(scripts['test'] ?? '')) {
    push('SPAWN_STORM', 'high', files.length, `scripts.test runs ${files.length} files without siso-test verdict caching or isolation=none batching.`,
      'Route fast unit + pooled suites through bin/siso-test.ts (--service-daemon for warm DB pool).', ['package.json']);
  }
  if (rateSleepSamples.length > 0) {
    push('SELF_RATE_LIMIT_OR_RETRY_SLEEP', 'medium', rateSleepSamples.length,
      `${rateSleepSamples.length}+ file(s) contain 429/rate-limit or multi-second wall sleeps.`,
      'Inject fake clocks or disable local rate-limiter sleeps under test mode.', rateSleepSamples);
  }
  const typed = files.filter((f) => /\.[mc]?tsx?$/.test(f)), flow = wfText(repo), major = nodeMajor(repo, flow, pkg);
  const called = new Set([...flow.matchAll(/(?<![\w./-])(?:\.\/)?([\w-][\w./-]*\.sh)\b/g)].map((m) => join(repo, m[1] ?? '')));
  const setup = [flow, scripts['test'] ?? '', ...[...called].filter((f) => existsSync(f)).map((f) => readFileSync(f, 'utf8'))].join('\n');
  const preloads = setup.includes('strip-cache') || /\bsiso-test\b|\btsx\b|\bvitest\b|\bbun\b/.test(scripts['test'] ?? '');
  if (typed.length >= 20 && major !== null && major < 24 && !preloads) {
    push('TYPES_STRIPPED_EVERY_PROCESS', 'high', typed.length, `Node ${major} strips every .ts file again in each of ${typed.length} test processes.`,
      'Preload packages/testloop/strip-cache.cjs with a NODE_COMPILE_CACHE that outlives the job (siso-test does both), or move to Node 24.', typed);
  }
  if (fakeNode.length > 0) {
    push('FAKE_PROGRAM_BOOTS_NODE', 'medium', fakeNode.length, `${fakeNode.length} test file(s) write a stand-in program that starts Node.`,
      FAKE_PROGRAM_FIX, fakeNode);
  }
  if (promiseSims.length > 0) {
    push('PROMISES_TRACKED_BY_TEST_RUNNER', 'medium', promiseSims.length,
      `${promiseSims.length} simulation test file(s) await in a loop on the test thread, where node:test follows every promise.`,
      'Profile one; if async_hooks is high, run the scenarios in a worker_thread and assert on what it returns.', promiseSims);
  }
  return { schema: SUITE_SCAN_SCHEMA, repo, defaultTestFiles: files.length, buckets,
    isolation: { none: isoNone, process: isoProc, barrelRescued }, samples, findings };
}
export function formatSuiteScan(r: SuiteScanReport): string {
  const b = r.buckets, n = Math.max(1, r.defaultTestFiles), pct = (k: number): string => `${Math.round((k / n) * 100)}%`;
  const lines = [
    `SUITE X-RAY (static, 0 tests executed) | defaultTestFiles=${r.defaultTestFiles}`
      + ` | isolation: none=${r.isolation.none} (barrelRescued=${r.isolation.barrelRescued}), process=${r.isolation.process}`,
    `  buckets: pureFast=${b.pureFastUnit} (${pct(b.pureFastUnit)}), dbPooled=${b.dbPooled} (${pct(b.dbPooled)}), `
      + `dbUnpooled=${b.dbUnpooled}, browserE2e=${b.browserE2e}, compilerSpawn=${b.compilerSpawn}, `
      + `heavySim=${b.heavySim}, immutableHash=${b.immutableHash}, otherIo=${b.otherIo}`,
  ];
  for (const f of r.findings) {
    lines.push(`  [${f.severity.toUpperCase()}] ${f.id} (${f.count}): ${f.summary}`,
      `         fix: ${f.fix}${f.samples.length ? ` | e.g. ${f.samples.slice(0, 3).join(', ')}` : ''}`);
  }
  if (r.findings.length === 0) lines.push('  clean: no structural suite speed killers detected.');
  return `${lines.join('\n')}\n`;
}
