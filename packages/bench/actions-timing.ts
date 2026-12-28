// SPDX-License-Identifier: MIT
import { strings } from '../contract/contract.api.ts';
import { percentile } from './runner.ts';
import { expect, identity, positive, record, repository, revision, rows, utc } from './actions-timing/snapshot.ts';

type Row = Record<string, unknown>;
const missing = (v: unknown): boolean => v === undefined || v === null;
const stamp = (value: unknown): number | null => missing(value) ? null : utc(value);
const seconds = (end: number, start: number): number => (end - start) / 1000;

function dimensions(run: Row, job: Row) {
  const labels = strings(job['labels']).map((s) => s.toLowerCase());
  const os = labels.some((l) => /^(ubuntu|linux)/.test(l)) ? 'linux'
    : labels.some((l) => l.startsWith('windows')) ? 'windows' : labels.some((l) => l.startsWith('macos')) ? 'macos' : 'unknown';
  const runner_class = labels.includes('self-hosted') ? 'self-hosted'
    : labels.some((l) => /^(ubuntu|windows|macos)-/.test(l)) ? 'hosted' : 'unknown';
  const event = run['event'];
  expect(typeof event === 'string' && event.length, 'missing event');
  return {
    workflow: missing(run['workflow_id']) ? identity(run['name']) : positive(run['workflow_id']),
    event: /^(push|pull_request|pull_request_target|merge_group|schedule|workflow_dispatch)$/.test(event) ? event : identity(event),
    job: identity(job['name']), os, runner_class,
  };
}

function measureJob(run: Row, job: Row, hosts: Row, cutoff: number) {
  const runId = positive(run['id']), attempt = positive(run['run_attempt']), id = positive(job['id']);
  expect((job['run_id'] ?? runId) === runId && (job['run_attempt'] ?? attempt) === attempt, 'job belongs to another attempt');
  const created = utc(run['created_at']), queued = stamp(job['created_at']);
  const start = stamp(job['started_at']), end = stamp(job['completed_at']);
  const times = [created, queued, start, end].filter((t) => t !== null);
  expect(times.every((t, i) => t >= (times[i - 1] ?? t)), 'timestamps out of order');
  if ((queued ?? created) > cutoff) return null;
  const started = start !== null && start <= cutoff ? start : null;
  const completed = end !== null && end <= cutoff ? end : null;
  const runnerId = job['runner_id'];
  const runner = started === null || missing(runnerId) || runnerId === 0 ? null : positive(runnerId);
  const host = runner === null ? null : positive(hosts[String(runner)] ?? runner);
  const cancelled = completed !== null && job['conclusion'] === 'cancelled';
  // Actions may stamp a cancelled job with a synthetic start even though it never got a runner.
  const assigned = cancelled && runner === null ? null : started;
  const compute = assigned !== null && completed !== null ? seconds(completed, assigned) : null;
  const pr = rows(run['pull_requests'] ?? [])[0]?.['number'];
  return {
    key: [runId, attempt, id], ...dimensions(run, job), pr: missing(pr) ? null : positive(pr), runner, host, cancelled,
    created_at: queued, started_at: started, completed_at: completed,
    job_creation_lag: queued === null ? null : seconds(queued, created),
    job_wait: assigned === null || queued === null ? null : seconds(assigned, queued),
    job_compute: cancelled && runner === null ? 0 : compute,
    censored: compute === null ? { from: assigned ?? queued ?? created, to: completed ?? cutoff } : null,
  };
}

export type Job = NonNullable<ReturnType<typeof measureJob>>;

function measureRun(run: Row, hosts: Row, cutoff: number) {
  const created = utc(run['created_at']);
  // GitHub can backdate a skipped job's completion to before creation. It never waited or ran.
  const scheduled = rows(run['jobs']).filter((j) => j['conclusion'] !== 'skipped');
  const jobs = scheduled.map((job) => measureJob(run, job, hosts, cutoff)).filter((j) => j !== null);
  const starts = jobs.flatMap((j) => j.started_at === null || (j.cancelled && !j.runner) ? [] : [j.started_at]);
  const ends = jobs.flatMap((j) => j.completed_at ?? []);
  const complete = ends.length !== 0 && ends.length === scheduled.length;
  return {
    id: positive(run['id']), attempt: positive(run['run_attempt']), created_at: created,
    revision: missing(run['head_sha']) ? null : revision(run['head_sha']),
    first_start_lag: starts.length ? seconds(Math.min(...starts), created) : null,
    workflow_span: complete ? seconds(Math.max(...ends), created) : null,
    assigned_runner_seconds: jobs.reduce((n, j) => n + (j.runner ? j.job_compute ?? 0 : 0), 0),
    complete: complete && jobs.every((j) => j.censored === null && j.job_wait !== null && j.runner !== null), jobs,
  };
}

function stats(values: number[]) {
  const sorted = values.toSorted((a, b) => a - b);
  return { n: values.length, p50: sorted.length ? percentile(sorted, 0.5) : null, p95: sorted.length ? percentile(sorted, 0.95) : null };
}

export function groups(jobs: readonly Job[]) {
  const grouped = new Map<string, Job[]>();
  for (const j of jobs) {
    const key = JSON.stringify([j.workflow, j.event, j.job, j.os, j.runner_class]);
    const group = grouped.get(key) ?? [];
    group.push(j);
    grouped.set(key, group);
  }
  return [...grouped.values()].map((group) => {
    const first = group[0];
    expect(first, 'empty group');
    const { workflow, event, job, os, runner_class } = first;
    const paired = group.filter((j) => j.job_wait !== null && j.job_compute !== null);
    const waits = paired.map((j) => j.job_wait ?? 0);
    return {
      workflow, event, job, os, runner_class, n: paired.length, total: group.length,
      job_creation_lag: stats(group.flatMap((j) => j.job_creation_lag ?? [])),
      job_wait: stats(waits), job_compute: stats(paired.map((j) => j.job_compute ?? 0)),
      over_60: waits.filter((w) => w > 60).length, wait_seconds: waits.reduce((a, b) => a + b, 0),
      evidence: paired.map((j) => j.key),
    };
  });
}

export function actionsTiming(input: unknown, limit: number, asOf?: string) {
  const snapshot = record(input), hosts = record(snapshot['runner_hosts'] ?? {});
  const cutoff = utc(asOf ?? snapshot['as_of']);
  expect(missing(snapshot['as_of']) || cutoff <= utc(snapshot['as_of']), 'cutoff exceeds snapshot');
  const attempts = new Set<string>(), keys = new Set<string>(), ids = new Set<number>();
  const runs = rows(snapshot['runs']).map((r) => measureRun(r, hosts, cutoff))
    .filter((r) => r.created_at <= cutoff)
    .toSorted((a, b) => b.created_at - a.created_at || b.id - a.id || b.attempt - a.attempt)
    .filter((r) => {
      const key = `${r.id}/${r.attempt}`;
      expect(!attempts.has(key), 'duplicate run attempt');
      attempts.add(key);
      for (const j of r.jobs) {
        const id = j.key.join('/');
        expect(!keys.has(id), 'duplicate job');
        keys.add(id);
      }
      if (!ids.has(r.id) && ids.size === limit) return false;
      ids.add(r.id);
      return true;
    });
  return {
    repository: repository(snapshot['repository']), revision: revision(snapshot['revision']),
    window: { from: runs.length ? new Date(Math.min(...runs.map((r) => r.created_at))).toISOString() : null,
      as_of: new Date(cutoff).toISOString() },
    complete: runs.every((r) => r.complete), runs,
  };
}
