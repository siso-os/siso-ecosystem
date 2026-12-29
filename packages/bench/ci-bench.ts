// SPDX-License-Identifier: MIT
import { basename, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { telemetry, type ActionsOptions } from './ci-bench/actions.ts';
import { cutPlan } from './ci-bench/cuts.ts';
import { powerInputs, type PowerFiles } from './ci-bench/power-inputs.ts';
import { computePowerScore } from './ci-bench/power-score.ts';
import { detect, execute, type Clock, type Probe } from './ci-bench/probes.ts';
import { history, smells, sources, testValue } from './ci-bench/static.ts';
import { auditTestValue } from './test-value.ts';
import { pct } from './ci-bench/stats.ts';

export interface CiBenchOptions extends ActionsOptions, PowerFiles {
  repoLabel?: string;
  mode?: 'fast' | 'full';
  runs?: number;
  commits?: number;
  commands?: Probe[];
  auditTestValue?: boolean;
  faults?: number;
  testCmd?: string;
}
function median(values: number[]) {
  if (!values.length) return null;
  const sorted = values.toSorted((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  const right = sorted[middle] ?? 0;
  return sorted.length % 2 ? right : ((sorted[middle - 1] ?? right) + right) / 2;
}

async function collect(repo: string, opts: CiBenchOptions, clock: Clock, start: (id: string) => () => void) {
  const ec1 = clock('ec1', () => smells(repo));
  const finish = start('ec2');
  const ec2 = await telemetry(repo, opts);
  finish();
  const files = sources(repo);
  const probes = opts.mode === 'full' ? (opts.commands ?? detect(repo, files, ec1.pureFastUnit)) : [];
  const { ec3, ec4 } = execute(repo, probes, opts.runs ?? 5, clock);
  const ec5 = clock('ec5', () => history(repo, opts.commits ?? 15));
  const ec6 = clock('ec6', () => testValue(repo, files));
  const audit = opts.auditTestValue ? clock('test-value', () => auditTestValue({
    repo, faults: opts.faults ?? 10, testCmd: opts.testCmd ?? 'node --test',
  })) : undefined;
  return { ec1, ec2, ec3, ec4, ec5, ec6, ...(audit && { testValue: audit }) };
}

function plan({ ec1, ec2, ec3, ec4, ec5, ec6 }: Awaited<ReturnType<typeof collect>>) {
  const paired = ec3.probes.filter((p) => !p.exitCode);
  const warm = median(paired.map((p) => p.warmWallMs)),
    cold = median(paired.map((p) => p.coldWallMs));
  const cache = cold && warm ? pct(Math.max(0, cold - warm), cold) : 0;
  const wait = ec2.waitSharePct ?? 0;
  const uncertain = ec4.noisy || ec4.failCount;
  const topLevers = [
    {
      category: 'queue',
      id: 'wait',
      evidence: ec2.waitSharePct === null ? 'Actions ' + ec2.status : wait + '% of job time waiting',
      estimatedCutPct: wait,
      risk: 'medium',
      action: 'Cancel superseded runs and schedule short checks ahead of batch work.',
    },
    {
      category: 'cache',
      id: 'reuse',
      evidence: paired.length + ' successful cold/warm pairs',
      estimatedCutPct: cache,
      risk: 'medium',
      action: 'Key caches by toolchain and inputs. Check warm results against clean builds.',
    },
    {
      category: 'purge-and-partition',
      id: 'selector',
      evidence: ec5.estimatedSkipCeilingPct + '% isolated changes, ' + ec6.protectedGoodTests.length + ' protected',
      estimatedCutPct: 0,
      risk: 'high',
      action: 'Replay selectors against full runs. Protect regression tests and require mutation or fault parity before removal.',
    },
    {
      category: 'native-rust-go',
      id: 'toolchain',
      evidence: ec1.workflows.filter((w) => /LEGACY|NATIVE/.test(w.id)).length + ' toolchain flags',
      estimatedCutPct: 0,
      risk: 'medium',
      action: 'Profile compiler, lint and graph time before benchmarking native replacements.',
    },
    {
      category: 'proof-vs-experimental',
      id: 'parity',
      evidence: uncertain ? 'Unstable or failing probe' : 'No paired replacement proof',
      estimatedCutPct: 0,
      risk: 'high',
      action: 'Keep experimental compilers off the required path until paired evidence passes.',
    },
  ].toSorted((a, b) => b.estimatedCutPct - a.estimatedCutPct);
  return {
    unactivatedNative: ec1.workflows.filter(w => w.id === 'GHA_UNACTIVATED_NATIVE_CRATES').map(w => w.file),
    observedWarmFloorMs: warm,
    conservativeCutPct: 0,
    reachableCutPct: Math.max(wait, uncertain ? 0 : cache),
    topLevers,
    model:
      'Unproven savings have a zero lower bound. Upper scenario uses the larger of job wait share and stable local cache savings, never their sum.',
    languageTruth:
      'Rust/Go drop-ins have proven speedups for compiler, lint and graph bottlenecks. Rattle verifies correctness, not wall speed. ' +
      'Experimental compilers require 100% parity and paired A/B proof before promotion.',
  };
}

export async function ciBench(path: string, opts: CiBenchOptions = {}) {
  for (const n of [opts.runs, opts.commits, opts.runnerSlots, opts.actionsLimit]) {
    if (n !== undefined && (!Number.isSafeInteger(n) || n < 1)) throw new Error('Expected a positive integer');
  }
  const root = resolve(path),
    repo = opts.repoLabel ?? basename(root);
  const traceId = randomBytes(16).toString('hex'),
    spans: Record<string, unknown>[] = [];
  const epoch = BigInt(Date.now()) * 1000000n - process.hrtime.bigint();
  const now = () => String(epoch + process.hrtime.bigint());
  const start = (id: string) => {
    const startTimeUnixNano = now();
    return () => spans.push({
      traceId,
      spanId: randomBytes(8).toString('hex'),
      name: (/^ec\d$/.test(id) ? 'cicd.pipeline.' : 'ci_bench.') + id,
      kind: 1,
      startTimeUnixNano,
      endTimeUnixNano: now(),
      attributes: [{ key: 'ci_bench.repo', value: { stringValue: repo } }],
    });
  };
  const clock: Clock = (id, fn) => {
    const finish = start(id);
    const result = fn();
    finish();
    return result;
  };
  const data = await collect(root, opts, clock, start);
  const ec7 = clock('ec7', () => plan(data));
  const { ec1, ec2, ec3, ec4, ec6 } = data;
  const measured = powerInputs(root, opts), wall = 'totalWallP50Sec' in ec2 ? ec2.totalWallP50Sec : null;
  const powerScore = computePowerScore({
    coveragePct: measured.coveragePct,
    mutationKillRate: measured.mutationKillRate ?? (data.testValue?.injected ? data.testValue.killRatePct : null),
    leadTimeMin: wall === null ? null : wall / 60,
    smellCount: ec1.smellCount, zeroAssertions: ec6.zeroAssertions.length, flakeRatePct: ec4.flakeRatePct ?? null,
  });
  const thresholds = {
    smellCount: ec1.smellCount,
    computeP50Sec: ec2.computeP50Sec ?? null,
    queueWaitP50Sec: ec2.queueWaitP50Sec ?? null,
    coldP50Ms: median(ec3.probes.filter((p) => !p.coldExit && !p.warmExit).map((p) => p.coldWallMs)),
    warmP50Ms: median(ec3.probes.filter((p) => !p.coldExit && !p.warmExit).map((p) => p.warmWallMs)),
    flakeRatePct: ec4.flakeRatePct ?? null,
    powerScore: powerScore.value,
  };
  return { schema: 'siso.ci-bench/1', repo, ...data, ec7, cutPlan: cutPlan(data, root), powerScore, thresholds, spans };
}
export type CiBenchReport = Awaited<ReturnType<typeof ciBench>>;
