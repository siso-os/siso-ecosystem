// Self-stacking OSS radar harvest: diffs tracked repo health, plans isolated cap-box trials, and emits fail-closed promotion plans.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { isRecord, parseJson, readJsonFile } from '../../contract/contract.api.ts';
import { loadRadar, type Candidate, type Radar } from './registry.ts';
import type { Sink } from './cli.ts';

export interface RepoSnapshot {
  repo: string;
  archived: boolean;
  stars: number;
  pushedAt: string;
  licenseSpdx: string;
}

export interface HarvestAlert {
  candidateId: string;
  repo: string;
  kind: 'ARCHIVE_TRAP' | 'LICENSE_FENCE_REVIEW' | 'STALE_REPO' | 'FRESH';
  detail: string;
}

export interface BenchRecipe {
  candidateId: string;
  stage: string | null;
  falsifier: string;
  capBoxCommand: string;
}

export interface PromotionPlan {
  candidateId: string;
  verdict: 'PROMOTE';
  targetRail: 'siso-ecosystem' | 'siso-omarchy' | 'harness-hooks';
  fence: 'DIRECT' | 'PROCESS';
  source: 'run' | 'receipt';
  checklist: string[];
}

export interface RadarRunRecord {
  verdict?: string | undefined;
  runs?: number | undefined;
  falsePositives?: number | undefined;
  plantedRun?: { exitCodes?: number[] | undefined } | undefined;
}

const RESTRICTED_LICENSES = new Set(['AGPL-3.0', 'GPL-2.0', 'GPL-3.0', 'GPL-3.0-only', 'BUSL-1.1', 'ELv2', 'FSL-1.1-ALv2', 'FSL-1.1-Apache-2.0', 'BSL-1.1']);
const STALE_DAYS = 180;
const DAY_MS = 86_400_000;

export function parseGithubRepo(url: string | undefined): string | null {
  if (!url) return null;
  const match = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\/|\.git|$)/u.exec(url.trim());
  return match?.[1] ?? null;
}

export function classifyFence(licenseSpdx: string, note: string): 'DIRECT' | 'PROCESS' {
  const upper = `${licenseSpdx} ${note}`.toUpperCase();
  if (RESTRICTED_LICENSES.has(licenseSpdx) || /\b(AGPL|GPL|BUSL|ELV2|FSL|PROCESS-ONLY)\b/u.test(upper)) {
    return 'PROCESS';
  }
  return 'DIRECT';
}

export function classifyRail(c: Candidate): 'siso-ecosystem' | 'siso-omarchy' | 'harness-hooks' {
  const text = `${c.id} ${c.note}`.toLowerCase();
  if (text.includes('hooks.manifest') || text.includes('cli hook') || text.includes('plugin')) return 'harness-hooks';
  if (text.includes('systemd') || text.includes('omarchy') || text.includes('gateway') || text.includes('lsp') || text.includes('browser')) return 'siso-omarchy';
  return 'siso-ecosystem';
}

export function auditSnapshots(
  candidates: readonly Candidate[],
  snapshots: Readonly<Record<string, RepoSnapshot>>,
  nowIso: string,
): HarvestAlert[] {
  const nowMs = Date.parse(nowIso);
  const alerts: HarvestAlert[] = [];
  for (const c of candidates) {
    if (c.status === 'REJECT') continue;
    const slug = parseGithubRepo(c.repo);
    if (!slug) continue;
    const snap = snapshots[slug];
    if (!snap) continue;
    if (snap.archived) {
      alerts.push({ candidateId: c.id, repo: slug, kind: 'ARCHIVE_TRAP', detail: `upstream archived (stars=${snap.stars}); tombstone candidate` });
      continue;
    }
    if (RESTRICTED_LICENSES.has(snap.licenseSpdx) && !/process|agpl|gpl|busl|elv2|fsl/iu.test(c.note)) {
      alerts.push({ candidateId: c.id, repo: slug, kind: 'LICENSE_FENCE_REVIEW', detail: `license ${snap.licenseSpdx} requires PROCESS/CLEAN-ROOM fence` });
      continue;
    }
    const pushedMs = Date.parse(snap.pushedAt);
    const ageDays = Number.isFinite(pushedMs) && Number.isFinite(nowMs) ? Math.floor((nowMs - pushedMs) / DAY_MS) : 0;
    if (ageDays > STALE_DAYS) {
      alerts.push({ candidateId: c.id, repo: slug, kind: 'STALE_REPO', detail: `last push ${ageDays}d ago (${snap.pushedAt})` });
      continue;
    }
    alerts.push({ candidateId: c.id, repo: slug, kind: 'FRESH', detail: `active (${snap.stars} stars, ${snap.licenseSpdx}, pushed ${snap.pushedAt})` });
  }
  return alerts;
}

export function buildBenchmarkRecipes(radar: Radar, limit = 3): BenchRecipe[] {
  const open = radar.candidates.filter((c) => c.status === 'CANDIDATE' && c.receipt === null);
  const prioritized = open.toSorted((a, b) => Number(b.bottleneck !== null) - Number(a.bottleneck !== null));
  return prioritized.slice(0, Math.max(0, limit)).map((c) => {
    const safeId = /^[a-z0-9-]+$/u.test(c.id) ? c.id : 'candidate';
    const cmd = c.trial
      ? `node bin/siso.ts x cap-box -- npm run radar -- --trial ${safeId} --record`
      : `node bin/siso.ts x cap-box -- node packages/radar/bin/siso-radar-bench.ts --candidate ${safeId} --baseline-cmd "<BASE>" --candidate-cmd "<CAND>" --expect "<REGEX>" --planted-cmd "<PLANTED>" --planted-expect "<FAIL_REGEX>" --runs 5`;
    return {
      candidateId: c.id,
      stage: c.trial?.stage ?? c.bottleneck,
      falsifier: c.falsifier,
      capBoxCommand: cmd,
    };
  });
}

function parseRunRecord(value: unknown): RadarRunRecord | undefined {
  if (!isRecord(value)) return undefined;
  const plantedRaw = value['plantedRun'];
  let plantedRun: { exitCodes?: number[] } | undefined;
  if (isRecord(plantedRaw) && Array.isArray(plantedRaw['exitCodes'])) {
    const exitCodes = plantedRaw['exitCodes'].filter((x): x is number => typeof x === 'number');
    plantedRun = { exitCodes };
  }
  return {
    verdict: typeof value['verdict'] === 'string' ? value['verdict'] : undefined,
    runs: typeof value['runs'] === 'number' ? value['runs'] : undefined,
    falsePositives: typeof value['falsePositives'] === 'number' ? value['falsePositives'] : undefined,
    plantedRun,
  };
}

function parseSnapshot(slug: string, value: unknown): RepoSnapshot | null {
  if (!isRecord(value)) return null;
  const rawLicense = value['licenseSpdx'] ?? value['license'];
  const rawPushed = value['pushedAt'] ?? value['pushed_at'];
  const rawStars = value['stars'] ?? value['stargazers_count'];
  return {
    repo: typeof value['repo'] === 'string' ? value['repo'] : slug,
    archived: Boolean(value['archived']),
    stars: typeof rawStars === 'number' && Number.isFinite(rawStars) ? rawStars : 0,
    pushedAt: typeof rawPushed === 'string' ? rawPushed.slice(0, 10) : '',
    licenseSpdx: typeof rawLicense === 'string' && rawLicense.length > 0 ? rawLicense : 'NOASSERTION',
  };
}

export function buildPromotionPlans(radar: Radar): PromotionPlan[] {
  const runs = radar.benchmarks.runs ?? {};
  const plans: PromotionPlan[] = [];
  for (const c of radar.candidates) {
    if (c.status === 'ADOPT' || c.status === 'REJECT') continue;
    const run = parseRunRecord(runs[c.id]);
    const rc = c.receipt ? radar.benchmarks.receipts[c.receipt] : undefined;
    if (run?.verdict === 'REJECT') continue;
    const runPassed =
      run?.verdict === 'PROMOTE' &&
      (run.runs ?? 0) >= radar.floors.promotion.minRuns &&
      (run.falsePositives ?? 0) <= radar.floors.promotion.maxFalsePositives &&
      (!run.plantedRun || (run.plantedRun.exitCodes ?? []).every((code) => code === 1));
    const receiptPassed = rc?.grade === 'MEASURED' && (rc.verdict === 'PROMOTE' || rc.verdict === 'ADOPT');
    if (!runPassed && !receiptPassed) continue;
    const fence = classifyFence('', c.note);
    const targetRail = classifyRail(c);
    plans.push({
      candidateId: c.id,
      verdict: 'PROMOTE',
      targetRail,
      fence,
      source: receiptPassed ? 'receipt' : 'run',
      checklist: [
        `Verify license fence (${fence}) and zero MIT Bedrock runtime dependency bleed`,
        `Link measured receipt in packages/radar/benchmarks.json and set status=ADOPT only after cross-family review`,
        `Roll out declaratively via ${targetRail} with dry-run, canary, and rollback`,
      ],
    });
  }
  return plans;
}

function fetchGhSnapshot(slug: string): RepoSnapshot | null {
  const res = spawnSync('gh', ['api', `repos/${slug}`, '--jq', '{archived,stargazers_count,pushed_at,license:(.license.spdx_id // "NOASSERTION")}'], {
    encoding: 'utf8',
    timeout: 15_000,
  });
  if (res.status !== 0 || !res.stdout.trim()) return null;
  return parseSnapshot(slug, parseJson(res.stdout));
}

const USAGE = 'usage: siso-radar-harvest --diff [--snapshots FILE | --live] | --plan [--limit N] | --promote-plan [--radar-dir DIR]';

export function main(argv: string[], stdout: Sink = process.stdout, stderr: Sink = process.stderr, fetcher: (slug: string) => RepoSnapshot | null = fetchGhSnapshot): number {
  const fail = (msg: string): number => { stderr.write(`siso-radar-harvest: ${msg}\n`); return 2; };
  try {
    const parsed = parseArgs({
      args: argv,
      options: {
        diff: { type: 'boolean' },
        plan: { type: 'boolean' },
        'promote-plan': { type: 'boolean' },
        live: { type: 'boolean' },
        help: { type: 'boolean' },
        snapshots: { type: 'string' },
        limit: { type: 'string' },
        'radar-dir': { type: 'string' },
        now: { type: 'string' },
      },
    }).values;
    if (parsed.help) { stdout.write(`${USAGE}\n`); return 0; }
    const dir = resolve(parsed['radar-dir'] ?? join(import.meta.dirname, '..'));
    const radar = loadRadar(dir);
    if (parsed.diff) {
      const snaps: Record<string, RepoSnapshot> = {};
      if (parsed.snapshots) {
        if (!existsSync(parsed.snapshots)) return fail(`snapshots file not found: ${parsed.snapshots}`);
        const loaded = readJsonFile(parsed.snapshots);
        if (!isRecord(loaded)) return fail(`snapshots file must be a JSON object: ${parsed.snapshots}`);
        for (const [slug, entry] of Object.entries(loaded)) {
          const snap = parseSnapshot(slug, entry);
          if (snap) snaps[slug] = snap;
        }
      } else if (parsed.live) {
        for (const c of radar.candidates) {
          const slug = parseGithubRepo(c.repo);
          if (!slug || snaps[slug]) continue;
          const got = fetcher(slug);
          if (got) snaps[slug] = got;
        }
      } else {
        return fail('pass --snapshots <FILE> or --live with --diff');
      }
      const alerts = auditSnapshots(radar.candidates, snaps, parsed.now ?? new Date().toISOString());
      stdout.write(`${JSON.stringify({ schema: 'siso.radar.harvest-diff/1', checked: Object.keys(snaps).length, alerts }, null, 2)}\n`);
      return alerts.some((a) => a.kind === 'ARCHIVE_TRAP' || a.kind === 'LICENSE_FENCE_REVIEW') ? 1 : 0;
    }
    if (parsed.plan) {
      const limit = parsed.limit !== undefined ? Number(parsed.limit) : 3;
      if (!Number.isInteger(limit) || limit < 1 || limit > 20) return fail('--limit must be an integer between 1 and 20');
      const recipes = buildBenchmarkRecipes(radar, limit);
      stdout.write(`${JSON.stringify({ schema: 'siso.radar.harvest-plan/1', count: recipes.length, recipes }, null, 2)}\n`);
      return 0;
    }
    if (parsed['promote-plan']) {
      const plans = buildPromotionPlans(radar);
      stdout.write(`${JSON.stringify({ schema: 'siso.radar.promotion-plan/1', count: plans.length, plans }, null, 2)}\n`);
      return 0;
    }
    return fail(USAGE);
  } catch (err) {
    return fail(err instanceof Error ? err.message : String(err));
  }
}
