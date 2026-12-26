// SPDX-License-Identifier: MIT
import { readFileSync } from 'node:fs';
import { parseJson } from '../contract/contract.api.ts';
import { actionsTiming, groups } from './actions-timing.ts';
import { contention } from './actions-timing/contention.ts';
import { expect, fetchActions, positive, utc } from './actions-timing/snapshot.ts';
import { commandCandidates, launches } from './ci-detectors/commands.ts';
import { finding, parseEvents, proofFindings, type Finding } from './proof-events.ts';
import { scanSuite } from './scan-suite.ts';

const CI_AUDIT_SCHEMA = 'siso.ci-audit/1';
export const ciFlags = {
  'actions-repo': { type: 'string' }, 'actions-json': { type: 'string' }, 'actions-limit': { type: 'string' },
  'as-of': { type: 'string' }, 'runner-slots': { type: 'string' }, 'proof-events': { type: 'string' },
} as const;
type Flags = { [K in keyof typeof ciFlags]?: string };

function integer(value: string): number {
  expect(/^\d+$/.test(value), 'expected positive integer');
  return positive(Number(value));
}

function timings(v: Flags) {
  const file = v['actions-json'], name = v['actions-repo'], cutoff = v['as-of'];
  expect(file !== '' && name !== '' && cutoff !== '' && v['proof-events'] !== '', 'empty CI flag');
  expect(!(file && name), 'choose either --actions-repo or --actions-json');
  if (cutoff) utc(cutoff);
  if (!file && !name) {
    expect(v['proof-events'] && !v['actions-limit'] && !v['runner-slots'], 'missing --actions-repo or --actions-json');
    return { repository: null, revision: null, window: { from: null, as_of: cutoff ?? null }, runs: [], complete: false };
  }
  const limit = integer(v['actions-limit'] ?? '30');
  const raw = file ? parseJson(readFileSync(file, 'utf8')) : fetchActions(String(name), cutoff ?? new Date().toISOString(), limit);
  return actionsTiming(raw, limit, cutoff);
}

export function detectWaits(grouped: ReturnType<typeof groups>, busy: ReturnType<typeof contention>): Finding[] {
  const findings: Finding[] = [];
  for (const g of grouped) {
    if (g.n >= 3 && ((g.job_wait.p50 ?? 0) > (g.job_compute.p50 ?? 0) || (g.job_wait.p95 ?? 0) >= 60)) {
      findings.push(finding('ACTIONS_WAIT_COMPUTE', g.evidence, g.wait_seconds));
    }
  }
  if (busy.capacity !== null && busy.over_30 >= 3 && busy.covered >= 0.8 * busy.waiting) {
    findings.push(finding('SINGLE_BOX_CONTENTION', busy.evidence, busy.covered));
  }
  return findings;
}

export function ciAudit(repo: string, v: Flags, scan: boolean) {
  const slots = integer(v['runner-slots'] ?? '1');
  const timing = timings(v);
  const jobs = timing.runs.flatMap((r) => r.jobs);
  const grouped = groups(jobs), busy = contention(jobs, slots);
  const file = v['proof-events'];
  const events = file ? parseEvents(readFileSync(file, 'utf8')) : [];
  const steps = launches(repo);
  const suite = scan ? scanSuite(repo, steps) : null;
  const strip = suite?.findings.some((f) => f.id === 'TYPES_STRIPPED_EVERY_PROCESS') ?? false;
  const candidates = commandCandidates(steps, strip).filter((f) => {
    const kind = f.id === 'MISSING_TEST_CAS' ? 'test' : f.id === 'DUPLICATE_STATIC_SCAN' ? 'scan' : 'worker';
    return !events.some((e) => e['kind'] === kind);
  });
  return {
    schema: CI_AUDIT_SCHEMA, ...timing, units: { timestamps: 'unix_ms', durations: 'seconds' },
    runner_slots: slots, groups: grouped, contention: busy, proof_events: events.length,
    suite: suite && { defaultTestFiles: suite.defaultTestFiles, buckets: suite.buckets, isolation: suite.isolation,
      findings: suite.findings.map(({ id, count, severity }) => ({ id, count, severity })) },
    findings: [...detectWaits(grouped, busy), ...proofFindings(events), ...candidates],
  };
}
