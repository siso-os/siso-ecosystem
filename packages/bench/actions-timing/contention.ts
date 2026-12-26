// SPDX-License-Identifier: MIT
import type { Job } from '../actions-timing.ts';

const isPr = (j: Job): boolean => j.event === 'pull_request' || j.event === 'pull_request_target';

function category(waiter: Job, busy: Job) {
  if (busy.event === 'push') return 'push';
  if (!isPr(busy)) return 'unrelated_workflow';
  if (busy.pr !== null && busy.pr === waiter.pr && busy.cancelled && busy.created_at !== null &&
    busy.created_at < (waiter.created_at ?? 0)) return 'same_pr_superseded';
  return busy.pr !== waiter.pr ? 'other_pr' : 'unrelated_workflow';
}

interface Endpoint { at: number; start: boolean; host: number; job: Job }
function intervals(jobs: readonly Job[]) {
  const points: Endpoint[] = [];
  for (const job of jobs) {
    if (job.host === null || job.started_at === null || job.completed_at === null || job.started_at === job.completed_at) continue;
    points.push({ at: job.started_at, start: true, host: job.host, job },
      { at: job.completed_at, start: false, host: job.host, job });
  }
  return points.toSorted((a, b) => a.at - b.at || Number(a.start) - Number(b.start));
}

// Sweep half-open occupied intervals. Each physical host contributes at most one share,
// even when simultaneous jobs have different labels or runner aliases on that host.
export function contention(jobs: readonly Job[], slots: number) {
  const waits = jobs.filter((j) => isPr(j) && (j.job_wait ?? 0) > 30);
  const split = { push: 0, same_pr_superseded: 0, other_pr: 0, unrelated_workflow: 0 };
  const points = intervals(jobs);
  const known = points.length > 0 && waits.every((j) => j.host !== null);
  const waiting = waits.reduce((s, j) => s + (j.job_wait ?? 0), 0);
  let covered = 0;
  for (const waiter of waits) {
    const active = new Map<number, Set<Job>>();
    const end = waiter.started_at ?? 0;
    let prior = waiter.created_at ?? 0;
    for (const { at, host, start, job } of points) {
      if (job.os !== waiter.os || job.runner_class !== waiter.runner_class) continue;
      if (at > prior && active.size >= slots) {
        const elapsed = (Math.min(at, end) - prior) / 1000;
        covered += elapsed;
        for (const occupants of active.values()) {
          for (const busy of occupants) split[category(waiter, busy)] += elapsed / active.size / occupants.size;
        }
      }
      if (at >= end) break;
      prior = Math.max(prior, at);
      const occupants = active.get(host) ?? new Set<Job>();
      if (start) occupants.add(job);
      else occupants.delete(job);
      if (occupants.size) active.set(host, occupants);
      else active.delete(host);
    }
  }
  return {
    capacity: known ? slots : null, over_30: waits.length, waiting, covered, split,
    evidence: waits.map((w) => w.key),
  };
}
