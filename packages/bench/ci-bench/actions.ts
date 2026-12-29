// SPDX-License-Identifier: MIT
import { readFileSync } from 'node:fs';
import { parseJson } from '../../contract/contract.api.ts';
import { actionsTiming, groups } from '../actions-timing.ts';
import { contention } from '../actions-timing/contention.ts';
import { actionsFailure, fetchActionsAsync, record, rows } from '../actions-timing/snapshot.ts';
import { detectWaits } from '../ci-detectors.ts';
import { git, pct, quantile } from './stats.ts';

export interface ActionsOptions {
  actionsJson?: string;
  actionsRepo?: string;
  withActions?: boolean;
  actionsLimit?: number;
  runnerSlots?: number;
}
function summarize(input: unknown, limit: number, slots: number) {
  const { runs, complete } = actionsTiming(input, limit);
  const results = new Map<string, unknown>();
  for (const run of rows(record(input)['runs'])) {
    for (const job of rows(run['jobs'])) results.set([run['id'], run['run_attempt'], job['id']].join('/'), job['conclusion']);
  }
  const jobs = runs.flatMap((run) => run.jobs);
  const grouped = groups(jobs),
    busy = contention(jobs, slots);
  const waits = jobs.flatMap((j) => j.job_wait ?? []),
    compute = jobs.flatMap((j) => j.job_compute ?? []);
  const wall = runs.flatMap((r) => r.workflow_span ?? []);
  const total = (values: number[]) => values.reduce((a, b) => a + b, 0);
  const first = runs.filter((r) => r.attempt === 1 && r.workflow_span !== null);
  const green = first.filter((r) => r.jobs.every((j) => results.get(j.key.join('/')) === 'success'));
  const seconds = total(compute);
  const topJobs = grouped
    .toSorted((a, b) => b.wait_seconds - a.wait_seconds)
    .slice(0, 10)
    .map((g) => ({
      name: g.job,
      n: g.n,
      waitP50: g.job_wait.p50,
      computeP50: g.job_compute.p50,
      failRatePct: pct(g.evidence.filter((key) => results.get(key.join('/')) === 'failure').length, g.n),
    }));
  return {
    status: 'measured',
    complete,
    runCount: new Set(runs.map((r) => r.id)).size,
    attempts: runs.length,
    queueWaitP50Sec: quantile(waits),
    queueWaitP95Sec: quantile(waits, 0.95),
    computeP50Sec: quantile(compute),
    computeP95Sec: quantile(compute, 0.95),
    totalWallP50Sec: quantile(wall),
    totalWallP95Sec: quantile(wall, 0.95),
    firstPassGreenPct: first.length ? pct(green.length, first.length) : null,
    rerunWastePct: pct(total(runs.filter((r) => r.attempt > 1).map((r) => r.assigned_runner_seconds)), seconds),
    cancelledWastePct: pct(total(jobs.filter((j) => j.cancelled).map((j) => j.job_compute ?? 0)), seconds),
    waitSharePct: pct(total(waits), total(waits) + seconds),
    topJobs,
    contention: busy,
    findings: detectWaits(grouped, busy),
  };
}
export async function telemetry(repo: string, opts: ActionsOptions) {
  const limit = opts.actionsLimit ?? 30,
    slots = opts.runnerSlots ?? 1;
  const empty = { computeP50Sec: null, queueWaitP50Sec: null, waitSharePct: null };
  if (opts.actionsJson) return summarize(parseJson(readFileSync(opts.actionsJson, 'utf8')), limit, slots);
  if (!opts.withActions && !opts.actionsRepo) return { ...empty, status: 'skipped' };
  const name =
    opts.actionsRepo ?? /github\.com[:/]([\w.-]+\/[\w.-]+?)(?:\.git)?$/.exec(git(repo, 'remote', 'get-url', 'origin').trim())?.[1];
  if (!name) return { ...empty, status: 'unavailable', reason: 'No GitHub origin. Supply --actions-repo or --actions-json.' };
  try {
    const snapshot = await fetchActionsAsync(name, new Date().toISOString(), limit);
    const { failures, runs } = snapshot;
    if (!failures.length) return summarize(snapshot, limit, slots);
    const reason = failures.length + ' job requests failed. ' + [...new Set(failures)].toSorted().join(', ');
    if (failures.length === runs.length) return { ...empty, status: 'unavailable', reason };
    return { ...summarize(snapshot, limit, slots), complete: false, reason };
  } catch (error) {
    return { ...empty, status: 'unavailable', reason: actionsFailure(error) };
  }
}
