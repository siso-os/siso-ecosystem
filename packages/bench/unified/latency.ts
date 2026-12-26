// SPDX-License-Identifier: MIT
// Latency dimension: wraps static scan-suite physics X-ray (--fast) and timed probes (--full) with skip/coverage guards.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import type { Facts } from '../../code-grader/index.ts';
import { nativeTsc } from '../../contract/contract.api.ts';
import { scanSuite } from '../scan-suite.ts';
import type { SuiteScanReport } from '../scan-suite.ts';
import { diagnoseText } from '../speed-audit.ts';
import { ANY_TEST_RE, clamp100, JS_TEST_RE, lineAtOffset } from './types.ts';
import type { BenchHit, BenchMode, DimensionFinding, DimensionScore } from './types.ts';

const SKIP_CALL_RE = /\b(?:it|test|describe|suite)\.(?:skip|todo)\s*\(|\b(?:xit|xdescribe|xtest)\s*\(/g;
const SKIP_OPTION_RE = new RegExp(
  String.raw`\b(?:it|test|describe|suite)(?:\.only)?\s*\(\s*(?:'[^'\n]*'|"[^"\n]*"|\x60[^\x60]*\x60|[\w$.]+)\s*,`
    + String.raw`\s*\{[^{}]*?\b(?:skip|todo)\s*:\s*(?!false\b|undefined\b|null\b|0\b|!)[^,}\s]`,
  'g',
);

export function scanJsSkippedTests(facts: Facts): BenchHit[] {
  const hits: BenchHit[] = [];
  for (const f of facts.files) {
    if (f.kind === 'fixture' || f.ts || !JS_TEST_RE.test(f.rel)) continue;
    for (const re of [SKIP_CALL_RE, SKIP_OPTION_RE]) {
      re.lastIndex = 0;
      for (const m of f.text.matchAll(re)) {
        hits.push({ file: f.rel, line: lineAtOffset(f.text, m.index), detail: m[0].trim().slice(0, 60) });
      }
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

function executeProbe(
  root: string,
  id: string,
  bin: string,
  args: readonly string[],
  warnMs: number,
): { readonly ms: number; readonly penalty: number; readonly finding: DimensionFinding | null } {
  const t0 = performance.now();
  const res = spawnSync(bin, args, {
    cwd: root,
    encoding: 'utf8',
    timeout: 30_000,
    env: { ...process.env, TZ: 'UTC' },
  });
  const ms = Math.round(performance.now() - t0);
  const exit = res.status ?? 1;
  if (exit !== 0) {
    return {
      ms,
      penalty: 12,
      finding: {
        id: `latency:probe-fail:${id}`,
        severity: 'high',
        message: `Full-mode probe ${id} exited ${exit} (${ms}ms).`,
        fix: `Fix errors reported by ${id} so timed checks pass cleanly.`,
        count: 1,
        penalty: 12,
        samples: [{ file: 'package.json', line: 1, detail: `${id} exit=${exit} (${ms}ms)` }],
      },
    };
  }
  if (ms > warnMs) {
    const causes = diagnoseText(`${bin} ${args.join(' ')}`, ms);
    const fix = causes[0]?.fix ?? `Profile ${id} (${ms}ms > ${warnMs}ms) and enable incremental caching.`;
    return {
      ms,
      penalty: 8,
      finding: {
        id: `latency:probe-slow:${id}`,
        severity: 'medium',
        message: `Full-mode probe ${id} took ${ms}ms (budget <= ${warnMs}ms).`,
        fix,
        count: 1,
        penalty: 8,
        samples: [{ file: 'package.json', line: 1, detail: `${id}=${ms}ms` }],
      },
    };
  }
  return { ms, penalty: 0, finding: null };
}

function runFullProbes(root: string): ProbeSummary {
  const findings: DimensionFinding[] = [];
  let probeCount = 0;
  let probeTotalMs = 0;
  let probePenalty = 0;
  const record = (id: string, bin: string, args: readonly string[], warnMs: number): void => {
    const r = executeProbe(root, id, bin, args, warnMs);
    probeCount += 1;
    probeTotalMs += r.ms;
    probePenalty += r.penalty;
    if (r.finding !== null) findings.push(r.finding);
  };
  if (existsSync(join(root, 'tsconfig.json'))) {
    const tsgo = nativeTsc(root);
    const localTsc = join(root, 'node_modules/.bin/tsc');
    if (tsgo !== null) {
      record('tsgo-warm', tsgo, ['-p', 'tsconfig.json', '--noEmit', '--incremental', '--tsBuildInfoFile', '.out/bench-tsgo.tsbuildinfo'], 2500);
    } else if (existsSync(localTsc)) {
      record('tsc', localTsc, ['-p', 'tsconfig.json', '--noEmit'], 5000);
    }
  }
  const localOxlint = join(root, 'node_modules/.bin/oxlint');
  if (existsSync(localOxlint)) {
    const cfg = join(root, 'packages/lint/oxlint.json');
    const oxArgs = existsSync(cfg) ? ['-c', cfg, '--ignore-pattern', '**/fixtures/**', '.'] : ['--ignore-pattern', '**/fixtures/**', '.'];
    record('oxlint', localOxlint, oxArgs, 2000);
  }
  return { findings, probeCount, probeTotalMs, probePenalty };
}

function collectSuiteFindings(root: string): {
  readonly suite: SuiteScanReport | null;
  readonly findings: DimensionFinding[];
  readonly penalty: number;
} {
  const findings: DimensionFinding[] = [];
  let suite: SuiteScanReport | null = null;
  let penalty = 0;
  try {
    suite = scanSuite(root);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    findings.push({
      id: 'latency:scan-error',
      severity: 'high',
      message: `Static suite X-ray failed: ${msg.slice(0, 120)}`,
      fix: 'Fix malformed package.json or unreadable test paths so static latency scanning succeeds.',
      count: 1,
      penalty: 20,
      samples: [{ file: 'package.json', line: 1, detail: msg.slice(0, 100) }],
    });
    return { suite: null, findings, penalty: 20 };
  }
  for (const f of suite.findings) {
    const p = f.severity === 'high' ? 18 : 9;
    penalty += p;
    findings.push({
      id: `latency:${f.id}`,
      severity: f.severity,
      message: f.summary,
      fix: f.fix,
      count: f.count,
      penalty: p,
      samples: f.samples.slice(0, 3).map((file) => ({ file, line: 1, detail: f.id })),
    });
  }
  return { suite, findings, penalty };
}

function collectPartnerPenalties(
  facts: Facts,
  totalTestFiles: number,
  hasProdCode: boolean,
  skipCount: number,
): { readonly findings: DimensionFinding[]; readonly penalty: number } {
  const findings: DimensionFinding[] = [];
  let penalty = 0;
  if (hasProdCode && totalTestFiles === 0) {
    penalty += 35;
    findings.push({
      id: 'latency:no-tests',
      severity: 'high',
      message: `0 test files found for ${facts.prod.length} production file(s); cannot score fast by omitting tests.`,
      fix: 'Add fast deterministic unit tests alongside production modules.',
      count: 1,
      penalty: 35,
      samples: [{ file: facts.prod[0]?.rel ?? 'package.json', line: 1, detail: '0 test files' }],
    });
  }
  if (skipCount > 0) {
    const p = Math.min(25, skipCount * 10);
    penalty += p;
    findings.push({
      id: 'latency:skipped-tests',
      severity: 'high',
      message: `${skipCount} skipped/todo test(s) invalidate latency claims.`,
      fix: 'Remove .skip/.todo so every test runs honestly in the latency budget.',
      count: skipCount,
      penalty: p,
      samples: [],
    });
  }
  return { findings, penalty };
}

export function scoreLatency(root: string, facts: Facts, skipCount: number, mode: BenchMode): DimensionScore {
  const base = collectSuiteFindings(root);
  const detectedTests = facts.files.filter((f) => f.kind !== 'fixture' && ANY_TEST_RE.test(f.rel)).length;
  const totalTestFiles = Math.max(base.suite?.defaultTestFiles ?? 0, facts.tests.length, detectedTests);
  const hasProdCode = facts.prod.length > 0
    || facts.files.some((f) => f.kind === 'other' && /\.[cm]?jsx?$/.test(f.rel) && !JS_TEST_RE.test(f.rel));
  const partnerPen = collectPartnerPenalties(facts, totalTestFiles, hasProdCode, skipCount);
  const probes = mode === 'full' ? runFullProbes(root) : { findings: [], probeCount: 0, probeTotalMs: 0, probePenalty: 0 };
  const findings = [...base.findings, ...partnerPen.findings, ...probes.findings];
  let score = clamp100(100 - (base.penalty + partnerPen.penalty + probes.probePenalty));
  if (hasProdCode && totalTestFiles === 0) score = Math.min(score, 65);
  const partnerOk = skipCount === 0 && (!hasProdCode || totalTestFiles > 0);
  const killerCount = base.suite?.findings.length ?? 0;

  return {
    id: 'latency',
    label: 'Build & Test Latency',
    status: 'MEASURED',
    score,
    summary: `${killerCount} static physics killer(s), ${totalTestFiles} test file(s)`
      + (mode === 'full' ? `, ${probes.probeCount} timed probe(s)` : ''),
    partner: {
      name: 'test-coverage-guard',
      value: `${totalTestFiles} test file(s), ${skipCount} skipped/todo`,
      ok: partnerOk,
      detail: partnerOk ? 'Tests present with zero skipped/todo calls.' : 'Refuses skipped tests or zero-test latency gaming.',
    },
    findings,
    metrics: {
      defaultTestFiles: base.suite?.defaultTestFiles ?? 0,
      detectedTestFiles: totalTestFiles,
      physicsKillers: killerCount,
      isolationNone: base.suite?.isolation.none ?? 0,
      isolationProcess: base.suite?.isolation.process ?? 0,
      barrelRescued: base.suite?.isolation.barrelRescued ?? 0,
      skippedTests: skipCount,
      timedProbes: probes.probeCount,
      probeTotalMs: probes.probeTotalMs,
    },
  };
}
