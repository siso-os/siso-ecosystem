// SPDX-License-Identifier: MIT
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isRecord, parseJson } from '../../contract/contract.api.ts';
import type { CiBenchReport } from '../ci-bench.ts';
import { remedies } from './cuts.ts';
import { pct } from './stats.ts';

/** pinned: calls Bedrock's basics.yml at a full commit. floating: at a branch or tag. fork: someone's own copy. source: Bedrock itself. */
type Basics = 'pinned' | 'floating' | 'fork' | 'source';

interface CoverageRow {
  repo: string;
  hasKitLock: boolean;
  kitVersion: string | null;
  hasBedrockCi: boolean;
  hasBaseline: boolean;
  baselinePath: string | null;
  hasBasics: boolean;
  basics: Basics | null;
  basicsRef: string | null;
  smellCount: number;
  queueWaitP50Sec: number | null;
  computeP50Sec: number | null;
  findings: { id: string; action: string }[];
}

export interface Coverage {
  repos: CoverageRow[];
  baselineCoveragePct: number;
  contractCoveragePct: number;
  kitCoveragePct: number;
  basicsPinnedPct: number;
  zeroSmellPct: number;
}

function json(path: string): Record<string, unknown> {
  if (!existsSync(path)) return {};
  try {
    const doc = parseJson(readFileSync(path, 'utf8'));
    return isRecord(doc) ? doc : {};
  } catch {
    return {};
  }
}

function basicsOf(repo: string, workflows: string[]): { basics: Basics | null; basicsRef: string | null } {
  const dir = join(repo, '.github/workflows');
  const own = workflows.filter((file) => /^basics\.ya?ml$/.test(file));
  for (const file of [...own, ...workflows.filter((name) => !own.includes(name))]) {
    const src = readFileSync(join(dir, file), 'utf8').replace(/(^|\s)#.*$/gm, '');
    const call = /^\s*(?:-\s*)?uses:\s*['"]?([\w.-]+\/[\w.-]+)\/\.github\/workflows\/basics\.ya?ml@([^\s'"]+)/m.exec(src);
    if (!call) continue;
    const basicsRef = call[2] ?? null;
    if (call[1]?.toLowerCase() !== 'siso-os/siso-ecosystem') return { basics: 'fork', basicsRef };
    return { basics: /^[0-9a-f]{40}$/.test(basicsRef ?? '') ? 'pinned' : 'floating', basicsRef };
  }
  if (!own.length) return { basics: null, basicsRef: null };
  return { basics: json(join(repo, 'package.json'))['name'] === '@siso/ecosystem' ? 'source' : 'fork', basicsRef: null };
}

function coverageRow(path: string, report: CiBenchReport): CoverageRow {
  const dir = join(path, '.github/workflows');
  const workflows = existsSync(dir) ? readdirSync(dir).filter((file) => /\.ya?ml$/.test(file)).toSorted() : [];
  const version = json(join(path, 'kit.lock'))['kitVersion'];
  // ci-fast.yml ratchets from the first of these that exists.
  const baselinePath = ['.github/ci-bench.baseline.json', '.siso/ci-bench.baseline.json'].find((file) => existsSync(join(path, file))) ?? null;
  const { basics, basicsRef } = basicsOf(path, workflows);
  const missing = workflows.length > 0 && !baselinePath ? ['GHA_MISSING_BASELINE_RATCHET'] : [];
  return {
    repo: report.repo,
    hasKitLock: existsSync(join(path, 'kit.lock')),
    kitVersion: typeof version === 'string' ? version : null,
    hasBedrockCi: existsSync(join(path, 'bedrock-ci.json')),
    hasBaseline: baselinePath !== null,
    baselinePath,
    hasBasics: basics !== null,
    basics,
    basicsRef,
    smellCount: report.thresholds.smellCount,
    queueWaitP50Sec: report.thresholds.queueWaitP50Sec,
    computeP50Sec: report.thresholds.computeP50Sec,
    findings: missing.map((id) => ({ id, action: remedies[id] ?? '' })),
  };
}

export function ciCoverage(entries: { path: string; report: CiBenchReport }[]): Coverage {
  const repos = entries.map(({ path, report }) => coverageRow(path, report));
  const share = (has: (row: CoverageRow) => boolean) => pct(repos.filter(has).length, repos.length);
  return {
    repos,
    baselineCoveragePct: share((row) => row.hasBaseline),
    contractCoveragePct: share((row) => row.hasBedrockCi),
    kitCoveragePct: share((row) => row.hasKitLock),
    basicsPinnedPct: share((row) => row.basics === 'pinned' || row.basics === 'source'),
    zeroSmellPct: share((row) => row.smellCount === 0),
  };
}

const yes = (has: boolean) => (has ? 'yes' : 'no');
export const COVERAGE_HEAD = ['Repository', 'Kit', 'Contract', 'Baseline', 'Basics', 'Smells', 'Wait p50 s', 'Compute p50 s'];

export function coverageCells({ repos }: Coverage): string[][] {
  return repos.map((row) => [
    row.repo,
    row.kitVersion ?? yes(row.hasKitLock),
    yes(row.hasBedrockCi),
    yes(row.hasBaseline),
    row.basics ?? 'no',
    String(row.smellCount),
    String(row.queueWaitP50Sec ?? '—'),
    String(row.computeP50Sec ?? '—'),
  ]);
}

export function coverageSummary(c: Coverage): string {
  return `Baseline ${c.baselineCoveragePct}% · contract ${c.contractCoveragePct}% · kit ${c.kitCoveragePct}% · basics pinned ${c.basicsPinnedPct}% · ` +
    `zero smells ${c.zeroSmellPct}%`;
}
