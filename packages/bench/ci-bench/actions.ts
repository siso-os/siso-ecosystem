// SPDX-License-Identifier: MIT
import { readFileSync } from 'node:fs';
import { parseJson } from '../../contract/contract.api.ts';
import { actionsTiming, groups } from '../actions-timing.ts';
import { contention } from '../actions-timing/contention.ts';
import { actionsFailure, fetchActionsAsync, identity, record, rows, utc } from '../actions-timing/snapshot.ts';
import { detectWaits } from '../ci-detectors.ts';
import { git, pct, quantile } from './stats.ts';

export interface ActionsOptions {
  actionsJson?: string;
  actionsRepo?: string;
  withActions?: boolean;
  actionsLimit?: number;
  runnerSlots?: number;
}
function clamp(value: unknown, floor: unknown) {
  const skew = utc(floor) - utc(value);
  return skew > 0 && skew <= 5000 ? floor : value;
}

function normalize(input: unknown) {
  const snapshot = record(input);
  let partial = false;
  const runs = rows(snapshot['runs']).map(run => {
    const jobs = rows(run['jobs']).flatMap(job => {
      if (job['conclusion'] === 'skipped') return [];
      const start = job['started_at'], end = job['completed_at'], created = job['created_at'];
      const unstarted = start === null || start === undefined;
      const finished = end !== null && end !== undefined;
      if (job['conclusion'] === 'cancelled' && unstarted && finished) return [job];
      if (unstarted || !finished) {
        partial = true;
        return [];
      }
      // Failed-only reruns can re-stamp creation long after the original execution.
      const started_at = clamp(start, run['created_at']);
      const carried = created !== undefined && created !== null && utc(created) > utc(start);
      const created_at = carried ? started_at : created;
      return [{ ...job, created_at, started_at, completed_at: clamp(end, started_at) }];
    });
    return { ...run, jobs };
  });
  return { snapshot: { ...snapshot, runs }, partial };
}

function summarize(input: unknown, limit: number, slots: number) {
  const { snapshot, partial } = normalize(input);
  const { runs, complete } = actionsTiming(snapshot, limit);
  const results = new Map<string, unknown>();
  const names = new Map<string, string>();
  for (const run of rows(record(input)['runs'])) {
    for (const job of rows(run['jobs'])) {
      const name = job['name'];
      if (typeof name === 'string' && name) {
        const label = name.replace(/[^a-zA-Z0-9_. /()+-]+/g, ' ').replace(/ +/g, ' ').trim().slice(0, 100);
        if (label) names.set(identity(name), label);
      }
    }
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
  const durations = new Map(jobs.map(j => [j.key.join('/'), j.job_compute ?? 0]));
  const ranked = grouped.map((g) => ({
    name: names.get(g.job) ?? g.job,
    n: g.n,
    waitSeconds: g.wait_seconds,
    computeSeconds: total(g.evidence.map(key => durations.get(key.join('/')) ?? 0)),
    waitP50: g.job_wait.p50,
    computeP50: g.job_compute.p50,
    failRatePct: pct(g.evidence.filter((key) => results.get(key.join('/')) === 'failure').length, g.n),
  }));
  const topJobs = ranked.toSorted((a, b) => b.waitSeconds - a.waitSeconds).slice(0, 10);
  const slowestJob = ranked.toSorted((a, b) => (b.computeP50 ?? 0) - (a.computeP50 ?? 0))[0];
  return {
    status: 'measured',
    complete: complete && !partial,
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
    sampledJobSeconds: total(waits) + seconds,
    slowestJob,
    topJobs,
    contention: busy,
    findings: detectWaits(grouped, busy),
  };
}
function evidenceError(error: unknown) {
  return error instanceof Error && error.message.startsWith('invalid CI evidence:')
    ? error.message : 'Invalid or unreadable Actions snapshot';
}

export async function telemetry(repo: string, opts: ActionsOptions) {
  const limit = opts.actionsLimit ?? 30,
    slots = opts.runnerSlots ?? 1;
  const empty = { computeP50Sec: null, queueWaitP50Sec: null, waitSharePct: null };
  if (opts.actionsJson) {
    try {
      return summarize(parseJson(readFileSync(opts.actionsJson, 'utf8')), limit, slots);
    } catch (error) {
      return { ...empty, status: 'unavailable', reason: evidenceError(error) };
    }
  }
  if (!opts.withActions && !opts.actionsRepo) return { ...empty, status: 'skipped' };
  const name =
    opts.actionsRepo ?? /github\.com[:/]([\w.-]+\/[\w.-]+?)(?:\.git)?$/.exec(git(repo, 'remote', 'get-url', 'origin').trim())?.[1];
  if (!name) return { ...empty, status: 'unavailable', reason: 'No GitHub origin. Supply --actions-repo or --actions-json.' };
  let snapshot;
  try {
    snapshot = await fetchActionsAsync(name, new Date().toISOString(), limit);
  } catch (error) {
    const invalid = error instanceof SyntaxError || (error instanceof Error && error.message.startsWith('invalid CI evidence:'));
    return { ...empty, status: 'unavailable', reason: invalid ? evidenceError(error) : actionsFailure(error) };
  }
  try {
    const { failures, runs } = snapshot;
    if (!failures.length) return summarize(snapshot, limit, slots);
    const reason = failures.length + ' job requests failed. ' + [...new Set(failures)].toSorted().join(', ');
    if (failures.length === runs.length) return { ...empty, status: 'unavailable', reason };
    return { ...summarize(snapshot, limit, slots), complete: false, reason };
  } catch (error) {
    return { ...empty, status: 'unavailable', reason: evidenceError(error) };
  }
}
