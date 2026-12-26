// SPDX-License-Identifier: MIT
// Latency dimension: wraps static scan-suite physics X-ray (--fast) and timed probes (--full) with skip/coverage guards.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import type { Facts } from '../../code-grader/index.ts';
import { nativeTsc } from '../../contract/contract.api.ts';
import { scanSuite, type SuiteScanReport } from '../scan-suite.ts';
import { diagnoseText } from '../speed-audit.ts';
import { ANY_TEST_RE, clamp100, JS_TEST_RE, lineAtOffset, mkDim, mkFinding, mkHit, mkPartner } from './types.ts';
import type { BenchHit, BenchMode, DimensionFinding, DimensionScore } from './types.ts';

const SKIP_CALL_RE = /\b(?:it|test|describe|suite)\.(?:skip|todo)\s*\(|\b(?:xit|xdescribe|xtest)\s*\(/g;
const SKIP_OPT_SRC = String.raw`\b(?:it|test|describe|suite)(?:\.only)?\s*\(\s*(?:'[^'\n]*'|"[^"\n]*"|` + '`[^`]*`|'
  + String.raw`[\w$.]+)\s*,\s*\{[^{}]*?\b(?:skip|todo)\s*:\s*(?!false\b|undefined\b|null\b|0\b|!)[^,}\s]`;
const SKIP_OPTION_RE = new RegExp(SKIP_OPT_SRC, 'g');
const FIX_SCAN_ERR = 'Fix malformed package.json or unreadable test paths so static latency scanning succeeds.';
const FIX_NO_TESTS = 'Add fast deterministic unit tests alongside production modules.';
const FIX_SKIP_TESTS = 'Remove .skip/.todo so every test runs honestly in the latency budget.';
const PARTNER_OK_LAT = 'Tests present with zero skipped/todo calls.';
const PARTNER_BAD_LAT = 'Refuses skipped tests or zero-test latency gaming.';

export function scanJsSkippedTests(facts: Facts): BenchHit[] {
  const hits: BenchHit[] = [];
  for (const f of facts.files) {
    if (f.kind === 'fixture' || f.ts || !JS_TEST_RE.test(f.rel)) continue;
    for (const re of [SKIP_CALL_RE, SKIP_OPTION_RE]) {
      for (const m of f.text.matchAll(re)) hits.push(mkHit(f.rel, lineAtOffset(f.text, m.index), m[0].trim().slice(0, 60)));
    }
  }
  return hits;
}

interface ProbeSummary {
  readonly findings: DimensionFinding[];
  readonly probeCount: number;
  readonly probeTotalMs: number;
  readonly probePenalty: number;
}
interface ProbeRun { readonly ms: number; readonly penalty: number; readonly finding: DimensionFinding | null }
interface SuiteBase { readonly suite: SuiteScanReport | null; readonly findings: DimensionFinding[]; readonly penalty: number }
interface PartnerPen { readonly findings: DimensionFinding[]; readonly penalty: number }

function executeProbe(root: string, id: string, bin: string, args: readonly string[], warnMs: number): ProbeRun {
  const t0 = performance.now();
  const res = spawnSync(bin, args, { cwd: root, encoding: 'utf8', timeout: 30_000, env: { ...process.env, TZ: 'UTC' } });
  const ms = Math.round(performance.now() - t0);
  const exit = res.status ?? 1;
  if (exit !== 0) {
    const msg = `Full-mode probe ${id} exited ${exit} (${ms}ms).`;
    const fix = `Fix errors reported by ${id} so timed checks pass cleanly.`;
    const hits = [mkHit('package.json', 1, `${id} exit=${exit} (${ms}ms)`)];
    return { ms, penalty: 12, finding: mkFinding(`latency:probe-fail:${id}`, 'high', msg, fix, 1, 12, hits) };
  }
  if (ms > warnMs) {
    const msg = `Full-mode probe ${id} took ${ms}ms (budget <= ${warnMs}ms).`;
    const fix = diagnoseText(`${bin} ${args.join(' ')}`, ms)[0]?.fix ?? `Profile ${id} (${ms}ms > ${warnMs}ms) and enable incremental caching.`;
    return { ms, penalty: 8, finding: mkFinding(`latency:probe-slow:${id}`, 'medium', msg, fix, 1, 8, [mkHit('package.json', 1, `${id}=${ms}ms`)]) };
  }
  return { ms, penalty: 0, finding: null };
}

export function runFullProbes(root: string, warnBudgetMs?: number): ProbeSummary {
  const findings: DimensionFinding[] = [];
  let probeCount = 0;
  let probeTotalMs = 0;
  let probePenalty = 0;
  const record = (id: string, bin: string, args: readonly string[], warnMs: number): void => {
    const r = executeProbe(root, id, bin, args, warnBudgetMs ?? warnMs);
    probeCount += 1;
    probeTotalMs += r.ms;
    probePenalty += r.penalty;
    if (r.finding !== null) findings.push(r.finding);
  };
  if (existsSync(join(root, 'tsconfig.json'))) {
    const tsgo = nativeTsc(root);
    const localTsc = join(root, 'node_modules/.bin/tsc');
    const tsgoArgs = ['-p', 'tsconfig.json', '--noEmit', '--incremental', '--tsBuildInfoFile', '.out/bench-tsgo.tsbuildinfo'];
    if (tsgo !== null) record('tsgo-warm', tsgo, tsgoArgs, 2500);
    else if (existsSync(localTsc)) record('tsc', localTsc, ['-p', 'tsconfig.json', '--noEmit'], 5000);
  }
  const localOxlint = join(root, 'node_modules/.bin/oxlint');
  if (existsSync(localOxlint)) {
    const cfg = join(root, 'packages/lint/oxlint.json');
    const oxArgs = existsSync(cfg) ? ['-c', cfg, '--ignore-pattern', '**/fixtures/**', '.'] : ['--ignore-pattern', '**/fixtures/**', '.'];
    record('oxlint', localOxlint, oxArgs, 2000);
  }
  return { findings, probeCount, probeTotalMs, probePenalty };
}

function collectSuiteFindings(root: string): SuiteBase {
  const findings: DimensionFinding[] = [];
  let suite: SuiteScanReport;
  try {
    suite = scanSuite(root);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    const hits = [mkHit('package.json', 1, msg.slice(0, 100))];
    findings.push(mkFinding('latency:scan-error', 'high', `Static suite X-ray failed: ${msg.slice(0, 120)}`, FIX_SCAN_ERR, 1, 20, hits));
    return { suite: null, findings, penalty: 20 };
  }
  let penalty = 0;
  for (const f of suite.findings) {
    const p = f.severity === 'high' ? 18 : 9;
    penalty += p;
    findings.push(mkFinding(`latency:${f.id}`, f.severity, f.summary, f.fix, f.count, p, f.samples.slice(0, 3).map((file) => mkHit(file, 1, f.id))));
  }
  return { suite, findings, penalty };
}

function collectPartnerPenalties(facts: Facts, totalTestFiles: number, hasProdCode: boolean, skipCount: number): PartnerPen {
  const findings: DimensionFinding[] = [];
  let penalty = 0;
  if (hasProdCode && totalTestFiles === 0) {
    penalty += 35;
    const msg = `0 test files found for ${facts.prod.length} production file(s); cannot score fast by omitting tests.`;
    findings.push(mkFinding('latency:no-tests', 'high', msg, FIX_NO_TESTS, 1, 35, [mkHit(facts.prod[0]?.rel ?? 'package.json', 1, '0 test files')]));
  }
  if (skipCount > 0) {
    const p = Math.min(25, skipCount * 10);
    penalty += p;
    findings.push(mkFinding('latency:skipped-tests', 'high', `${skipCount} skipped/todo test(s) invalidate latency claims.`, FIX_SKIP_TESTS, skipCount, p));
  }
  return { findings, penalty };
}

export function scoreLatency(root: string, facts: Facts, skipCount: number, mode: BenchMode): DimensionScore {
  const base = collectSuiteFindings(root);
  const detectedTests = facts.files.filter((f) => f.kind !== 'fixture' && ANY_TEST_RE.test(f.rel)).length;
  const totalTestFiles = Math.max(base.suite?.defaultTestFiles ?? 0, facts.tests.length, detectedTests);
  const hasProdCode = facts.prod.length > 0 || facts.files.some((f) => f.kind === 'other' && /\.[cm]?jsx?$/.test(f.rel) && !JS_TEST_RE.test(f.rel));
  const partnerPen = collectPartnerPenalties(facts, totalTestFiles, hasProdCode, skipCount);
  const probes = mode === 'full' ? runFullProbes(root) : { findings: [], probeCount: 0, probeTotalMs: 0, probePenalty: 0 };
  const findings = [...base.findings, ...partnerPen.findings, ...probes.findings];
  let score = clamp100(100 - (base.penalty + partnerPen.penalty + probes.probePenalty));
  if (hasProdCode && totalTestFiles === 0) score = Math.min(score, 65);
  const partnerOk = skipCount === 0 && (!hasProdCode || totalTestFiles > 0);
  const killerCount = base.suite?.findings.length ?? 0;
  const summary = `${killerCount} static physics killer(s), ${totalTestFiles} test file(s)${mode === 'full' ? `, ${probes.probeCount} timed probe(s)` : ''}`;
  const pVal = `${totalTestFiles} test file(s), ${skipCount} skipped/todo`;
  const partner = mkPartner('test-coverage-guard', pVal, partnerOk, partnerOk ? PARTNER_OK_LAT : PARTNER_BAD_LAT);
  const defaultTestFiles = base.suite?.defaultTestFiles ?? 0;
  const metrics = {
    defaultTestFiles, detectedTestFiles: totalTestFiles, physicsKillers: killerCount,
    skippedTests: skipCount, timedProbes: probes.probeCount, probeTotalMs: probes.probeTotalMs,
  };
  return mkDim('latency', 'Build & Test Latency', 'MEASURED', score, summary, partner, findings, metrics);
}
