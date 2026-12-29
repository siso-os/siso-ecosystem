// SPDX-License-Identifier: MIT
import type { CiBenchReport } from '../ci-bench.ts';
import { OSS_BASELINES, OSS_METHOD, type OssBaseline } from './oss-baselines.ts';
import { pct } from './stats.ts';

const METRICS = ['computeP50Sec', 'queueWaitP50Sec', 'smellCount'] as const;
type Metric = (typeof METRICS)[number];

/** Lower is better throughout. Every field but `metric`, `leader` and `of` is null where this repository was not measured. */
interface Standing {
  metric: Metric;
  current: number | null;
  rank: number | null;
  of: number;
  /** Share of the OSS leaders this repository matches or beats. */
  percentile: number | null;
  leader: { repo: string; value: number };
  /** Current minus the best leader. Zero or below means this repository is first. */
  gapToFirst: number | null;
  /** Current divided by each leader. Null where the leader's value is zero, for then no ratio exists. */
  against: { repo: string; value: number; ratio: number | null; verdict: 'better' | 'worse' | 'tied' }[];
}

export interface VsOss {
  method: string;
  leaders: readonly OssBaseline[];
  repos: { repo: string; standings: Standing[] }[];
}

const round = (value: number) => Math.round(value * 100) / 100;

function verdict(current: number, value: number) {
  if (current === value) return 'tied';
  return current < value ? 'better' : 'worse';
}

function standing(metric: Metric, current: number | null, leaders: readonly OssBaseline[]): Standing[] {
  const field = leaders.flatMap((l) => (l[metric] === null ? [] : [{ repo: l.repo, value: l[metric] }]))
    .toSorted((a, b) => a.value - b.value || (a.repo < b.repo ? -1 : 1));
  const leader = field[0];
  if (!leader) return [];
  const base = { metric, current, of: field.length + 1, leader };
  if (current === null) return [{ ...base, rank: null, percentile: null, gapToFirst: null, against: [] }];
  return [{
    ...base,
    rank: 1 + field.filter((l) => l.value < current).length,
    percentile: pct(field.filter((l) => current <= l.value).length, field.length),
    gapToFirst: round(current - leader.value),
    against: field.map((l) => ({ ...l, ratio: l.value ? round(current / l.value) : null, verdict: verdict(current, l.value) })),
  }];
}

export function compareToOss(reports: Pick<CiBenchReport, 'repo' | 'thresholds'>[], leaders = OSS_BASELINES): VsOss {
  return {
    method: OSS_METHOD,
    leaders,
    repos: reports.map(({ repo, thresholds }) => ({
      repo, standings: METRICS.flatMap((metric) => standing(metric, thresholds[metric], leaders)),
    })),
  };
}

function ratioText(s: Standing): string {
  const first = s.against[0];
  if (!first || s.current === null) return '—';
  if (first.verdict === 'tied') return 'level';
  const words = s.metric === 'smellCount' ? ['fewer', 'more'] : ['faster', 'slower'];
  if (!first.ratio) return first.verdict;
  return first.ratio < 1 ? `${round(1 / first.ratio)}× ${words[0]}` : `${first.ratio}× ${words[1]}`;
}

export const OSS_HEAD = ['Repository', 'Metric', 'Now', 'Rank', 'Percentile', 'First', 'Gap to first', 'Against first'];

export function ossCells({ repos }: VsOss): string[][] {
  return repos.flatMap(({ repo, standings }) => standings.map((s) => [
    repo,
    s.metric,
    s.current === null ? 'not measured' : String(s.current),
    s.rank === null ? '—' : `${s.rank} of ${s.of}`,
    s.percentile === null ? '—' : `${s.percentile}%`,
    `${s.leader.repo} ${s.leader.value}`,
    s.gapToFirst === null ? '—' : String(s.gapToFirst),
    ratioText(s),
  ]));
}

export const LEADER_HEAD = ['OSS repository', 'Compute p50 s', 'Wait p50 s', 'Smells', 'Runs', 'Commit', 'Measured'];

export function leaderCells({ leaders }: VsOss): string[][] {
  return leaders.map((l) => [
    l.repo + (l.archived ? ' (archived)' : ''),
    String(l.computeP50Sec ?? '—'),
    String(l.queueWaitP50Sec ?? '—'),
    String(l.smellCount),
    String(l.runs),
    l.commit.slice(0, 7),
    l.measuredAt.slice(0, 10),
  ]);
}
