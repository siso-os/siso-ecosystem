import { existsSync, readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { plan, trialReceipt, type Trial } from './trial.ts';
import { join } from 'node:path';
import { readJsonFile } from '../../contract/contract.api.ts';

const STATUSES = ['ADOPT', 'CANDIDATE', 'RADAR', 'REJECT'] as const;
export type Status = (typeof STATUSES)[number];
const GRADES = ['MEASURED', 'PRIMARY', 'DERIVED', 'UNVERIFIED'] as const;
export type Grade = (typeof GRADES)[number];

export type AdoptionTrack = 'spike' | 'bench';

export interface Candidate {
  id: string; name: string; dimension: string; bottleneck: string | null; status: Status; grade: Grade;
  receipt: string | null; falsifier: string; note: string; repo?: string; trial?: Trial;
  adoptionTrack?: AdoptionTrack; replaces?: string; parkedAt?: string;
}
export interface Receipt {
  id: string; candidate: string; claim: string; grade: Grade; provenance: string; source: string; machine: string; n: number;
  verdict: string; multiplier: { x: number; metric: string; machine: string } | null;
  metrics: Record<string, number | string | null>; caveats: string[]; inputsSha256?: string;
}
export interface Floor { id: string; bottleneck: string; physicalFloor: string; floorMs: number | null; floorBasis: string; measuredMs: number | null; measuredReceipt: string | null; measuredBasis?: string }
export interface SpikePromotion { minRuns: number; maxParkDays: number; reviewDays: number; rule?: string }
export interface Promotion { minRuns: number; minSpeedup: number; minTokenCutPct: number; minKillRateDelta: number; maxFalsePositives: number; separation: string; exactP: string; plantedBug: string; spike?: SpikePromotion }

export interface Radar {
  candidates: Candidate[];
  benchmarks: { schema: string; receipts: Record<string, Receipt>; runs?: Record<string, { verdict: string }> };
  floors: { schema: string; promotion: Promotion; bottlenecks: Floor[] };
}

const readJson = <T>(dir: string, name: string): T => readJsonFile(join(dir, name)) as T;

export function loadRadar(dir: string): Radar {
  return {
    candidates: readJson<{ candidates: Candidate[] }>(dir, 'candidates.json').candidates,
    benchmarks: readJson(dir, 'benchmarks.json'),
    floors: readJson(dir, 'floors.json'),
  };
}

export interface RetiredClaim { id: string; pattern: string; candidateIds?: string[] }

export function checkRadar(dir: string, retired: readonly RetiredClaim[] = []): string[] {
  const problems: string[] = [];
  for (const stale of ['scouted.json', 'registry.json', 'README.md']) {
    if (existsSync(join(dir, stale))) problems.push(`${stale} must not exist: the radar is candidates.json + benchmarks.json + floors.json only`);
  }
  for (const f of ['candidates.json', 'benchmarks.json', 'floors.json']) if (!existsSync(join(dir, f))) problems.push(`${f} is missing`);
  if (problems.some((p) => p.endsWith('is missing'))) return problems;
  const r = loadRadar(dir);
  const text = ['candidates.json', 'benchmarks.json', 'floors.json'].map((f) => readFileSync(join(dir, f), 'utf8')).join('\n');
  const receipts = r.benchmarks.receipts;
  const floorIds = new Set(r.floors.bottlenecks.map((b) => b.id));
  const seen = new Set<string>();
  for (const c of r.candidates) {
    const at = `candidate ${c.id}`;
    if (seen.has(c.id)) problems.push(`${at}: duplicate id`);
    seen.add(c.id);
    if (!STATUSES.includes(c.status)) problems.push(`${at}: status "${c.status}" is not one of ${STATUSES.join('|')}`);
    if (!GRADES.includes(c.grade)) problems.push(`${at}: grade "${c.grade}" is not one of ${GRADES.join('|')}`);
    if (!c.falsifier?.trim()) problems.push(`${at}: a falsifier is required`);
    if (c.bottleneck !== null && !floorIds.has(c.bottleneck)) problems.push(`${at}: bottleneck "${c.bottleneck}" is not in floors.json`);
    const rc = c.receipt ? receipts[c.receipt] : undefined;
    if (c.receipt !== null && !rc) problems.push(`${at}: receipt "${c.receipt}" is not in benchmarks.json`);
    if (rc && rc.candidate !== c.id) problems.push(`${at}: receipt belongs to ${rc.candidate}`);
    if (c.grade === 'MEASURED' && rc?.grade !== 'MEASURED') problems.push(`${at}: grade MEASURED without measured evidence`);
    if (c.status === 'ADOPT') {
      const isSpike = c.adoptionTrack === 'spike' || rc?.provenance === 'spike/1';
      if (isSpike && c.replaces) {
        problems.push(`${at}: spike track is for 0-to-1 capabilities; replacing "${c.replaces}" requires the bench track`);
      }
      const okVerdicts = isSpike ? ['ADOPT', 'PROMOTE', 'SPIKE-PASS'] : ['ADOPT', 'PROMOTE'];
      if (c.grade !== 'MEASURED' || rc?.grade !== 'MEASURED' || !okVerdicts.includes(rc.verdict))
        problems.push(`${at}: ADOPT needs a MEASURED receipt with an affirmative verdict`);
      if (r.benchmarks.runs?.[c.id]?.verdict === 'REJECT') problems.push(`${at}: resolve the rejected run in benchmarks.json before adoption, even with an older positive receipt`);
    }
    if (c.trial !== undefined && !receipts['trial-' + c.id]) {
      try { plan(c); } catch (e) { problems.push(at + ': ' + String(e)); }
    }
    if (c.trial !== undefined && (rc || receipts['trial-' + c.id]) && rc?.id !== 'trial-' + c.id)
      problems.push(at + ': cite the matching trial receipt from --record');
  }
  for (const [key, rc] of Object.entries(receipts)) {
    if (rc.id !== key) problems.push(`receipt ${key}: id "${rc.id}" must equal its key`);
    const owner = r.candidates.find(c => c.id === rc.candidate);
    if (owner && (key.startsWith('trial-') || rc.provenance === 'trial/1')) {
      try {
        if (!isDeepStrictEqual(rc, trialReceipt(owner, rc.metrics, rc.machine))) problems.push('stale or inconsistent trial ' + key);
      } catch (e) { problems.push(key + ': ' + String(e)); }
    }
    if (!Number.isSafeInteger(rc.n) || rc.n < 1) problems.push('missing sample count ' + key);
    if (!owner) problems.push(`receipt ${key}: candidate "${rc.candidate}" is not in candidates.json`);
    if (!GRADES.includes(rc.grade)) problems.push(`receipt ${key}: bad grade`);
    if (!rc.machine?.trim() || !rc.source?.trim()) problems.push(`receipt ${key}: machine and source are required`);
    if (rc.multiplier && !rc.multiplier.metric.trim()) problems.push(`receipt ${key}: a multiplier needs the metric it is "x on"`);
  }
  for (const b of r.floors.bottlenecks) {
    if (b.measuredReceipt !== null && !receipts[b.measuredReceipt]) problems.push(`floor ${b.id}: measuredReceipt "${b.measuredReceipt}" is not in benchmarks.json`);
  }
  for (const rc of retired) {
    for (const id of rc.candidateIds ?? []) if (seen.has(id)) problems.push(`candidate ${id} is a retired claim (${rc.id}); remove it`);
    if (new RegExp(rc.pattern, 'iu').test(text)) problems.push(`retired claim ${rc.id} is still worded in the radar files`);
  }
  return problems;
}
