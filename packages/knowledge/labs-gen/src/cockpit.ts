// The five live cockpit sections, each a pure view-model built from files in the repo. A missing input renders as
// "not provided", never as a pass.
//   1 14-Dimension Maturity & Checklist   STACK-DECISIONS.json
//   2 Physical-Floor Measured Benchmarks  packages/radar/{benchmarks,floors,candidates}.json
//   3 Assumption Battleground             ASSUMPTIONS.json
//   4 God Questions Observatory           GOD-QUESTIONS/registry/*.json
//   5 Feature & Receipt Matrix            feature-map.json + .siso/receipts/features/*.json
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { loadRegistry, type Question } from '../../god-questions/index.ts';
import { featureProven, isRecord, parseFeatureMap, parseJson, parseReceipt, RECEIPTS_DIR } from '../../../contract/contract.api.ts';
import type { Feature, Receipt } from '../../../contract/contract.api.ts';
import { inputsSha, walk } from '../../../truth/index.ts';

export type Missing = { missing: string };
export const isMissing = (v: unknown): v is Missing => isRecord(v) && typeof v['missing'] === 'string';

function readJson<T>(repo: string, rel: string): T | Missing {
  const p = join(repo, rel);
  if (!existsSync(p)) return { missing: rel };
  try { return parseJson(readFileSync(p, 'utf8')) as T; } catch (e) { return { missing: `${rel} (invalid JSON: ${(e as Error).message})` }; }
}

// ---- 1. maturity ----
export interface Choice { pick: string; status: string; grade: string; useWhen?: string; neverWhen?: string; falsifier?: string; evidence?: string }
export interface CheckItem { label: string; ok: boolean; detail: string }
export interface DimView {
  id: string; name: string; counts: Record<string, number>; adoptMeasured: number; live: number;
  maturityPct: number | null; checks: CheckItem[]; choices: Choice[];
}
export interface MaturityView { dims: DimView[]; averagePct: number | null; formula: string }

const MATURITY_FORMULA = 'maturity = ADOPT choices graded MEASURED / choices that are ADOPT or CANDIDATE [DERIVED: count ratio over STACK-DECISIONS.json]';

export function maturityView(repo: string): MaturityView | Missing {
  const j = readJson<{ dimensions?: { id: string; name: string; choices: Choice[] }[] }>(repo, 'STACK-DECISIONS.json');
  if (isMissing(j)) return j;
  if (!Array.isArray(j.dimensions)) return { missing: 'STACK-DECISIONS.json (no "dimensions" array)' };
  const dims = j.dimensions.map((d): DimView => {
    const counts: Record<string, number> = { ADOPT: 0, CANDIDATE: 0, RADAR: 0, REJECT: 0 };
    for (const c of d.choices) counts[c.status] = (counts[c.status] ?? 0) + 1;
    const adopts = d.choices.filter((c) => c.status === 'ADOPT');
    const adoptMeasured = adopts.filter((c) => c.grade === 'MEASURED').length;
    const live = (counts['ADOPT'] ?? 0) + (counts['CANDIDATE'] ?? 0);
    const weak = adopts.filter((c) => c.grade !== 'MEASURED' && c.grade !== 'PRIMARY').map((c) => c.pick);
    const noFalsifier = d.choices.filter((c) => !c.falsifier?.trim()).map((c) => c.pick);
    const rejectNoEvidence = d.choices.filter((c) => c.status === 'REJECT' && !c.evidence?.trim()).map((c) => c.pick);
    return {
      id: d.id, name: d.name, counts, adoptMeasured, live, maturityPct: live ? Math.round((adoptMeasured / live) * 100) : null, choices: d.choices,
      checks: [
        { label: 'has at least one ADOPT', ok: adopts.length > 0, detail: adopts.length ? `${adopts.length} adopted` : 'nothing adopted yet' },
        { label: 'every ADOPT is MEASURED or PRIMARY', ok: weak.length === 0, detail: weak.length ? `weak: ${weak.join(', ')}` : 'yes' },
        { label: 'every choice has a falsifier', ok: noFalsifier.length === 0, detail: noFalsifier.length ? `missing: ${noFalsifier.join(', ')}` : 'yes' },
        {
          label: 'every REJECT cites evidence',
          ok: rejectNoEvidence.length === 0,
          detail: rejectNoEvidence.length ? `missing: ${rejectNoEvidence.join(', ')}` : 'yes',
        },
      ],
    };
  });
  const scored = dims.filter((d) => d.maturityPct !== null);
  const averagePct = scored.length
    ? Math.round(scored.reduce((s, d) => s + (d.maturityPct ?? 0), 0) / scored.length)
    : null;
  return { dims, averagePct, formula: MATURITY_FORMULA };
}

// ---- 2. benchmarks ----
export interface ReceiptRow {
  id: string; claim: string; grade: string; provenance: string; machine: string; n: number; multiplier: string; verdict: string;
}
export interface FloorRow {
  id: string; bottleneck: string; physicalFloor: string; floorMs: number | null; measuredMs: number | null;
  ratio: number | null; receipt: string | null;
}
export interface BenchmarksView {
  receipts: ReceiptRow[]; floors: FloorRow[];
  candidates: { total: number; byStatus: Record<string, number>; unbenchmarked: string[] }; rule: string;
}

export function benchmarksView(repo: string): BenchmarksView | Missing {
  const dir = 'packages/radar';
  const b = readJson<{ receipts: Record<string, Record<string, unknown>> }>(repo, `${dir}/benchmarks.json`);
  const f = readJson<{
    promotion: { separation: string; exactP: string };
    bottlenecks: {
      id: string; bottleneck: string; physicalFloor: string; floorMs: number | null;
      measuredMs: number | null; measuredReceipt: string | null;
    }[];
  }>(repo, `${dir}/floors.json`);
  const c = readJson<{ candidates: { id: string; status: string; receipt: string | null }[] }>(repo, `${dir}/candidates.json`);
  if (isMissing(b)) return b;
  if (isMissing(f)) return f;
  if (isMissing(c)) return c;
  const byStatus: Record<string, number> = {};
  for (const x of c.candidates) byStatus[x.status] = (byStatus[x.status] ?? 0) + 1;
  return {
    receipts: Object.values(b.receipts).map((r) => {
      const m = r['multiplier'] as { x: number; metric: string } | null;
      return {
        id: String(r['id']), claim: String(r['claim']), grade: String(r['grade']),
        provenance: String(r['provenance']), machine: String(r['machine']), n: Number(r['n']),
        multiplier: m ? `${m.x}x on ${m.metric}` : '', verdict: String(r['verdict']),
      };
    }),
    floors: f.bottlenecks.map((x) => ({
      id: x.id, bottleneck: x.bottleneck, physicalFloor: x.physicalFloor, floorMs: x.floorMs, measuredMs: x.measuredMs,
      ratio: x.floorMs && x.measuredMs !== null ? Math.round((x.measuredMs / x.floorMs) * 100) / 100 : null,
      receipt: x.measuredReceipt,
    })),
    candidates: { total: c.candidates.length, byStatus, unbenchmarked: c.candidates.filter((x) => x.receipt === null).map((x) => x.id) },
    rule: `${f.promotion.separation}; ${f.promotion.exactP}`,
  };
}

// ---- 3. assumptions ----
export interface AssumptionRow { id: string; claim: string; status: string; grade: string; reviewBy: string; expired: boolean; measured: string; next: string }
export interface AssumptionsView { rows: AssumptionRow[]; byStatus: Record<string, number>; today: string }

export function assumptionsView(repo: string, today: string): AssumptionsView | Missing {
  const j = readJson<{ assumptions?: Record<string, string>[] }>(repo, 'ASSUMPTIONS.json');
  if (isMissing(j)) return j;
  const rows = (j.assumptions ?? []).map((a): AssumptionRow => ({
    id: a['id'] ?? '', claim: a['claim'] ?? '', status: a['status'] ?? '', grade: a['grade'] ?? '',
    reviewBy: a['reviewBy'] ?? '', expired: (a['reviewBy'] ?? '') < today,
    measured: a['currentMeasured'] ?? '', next: a['next'] ?? '',
  }));
  const byStatus: Record<string, number> = {};
  for (const r of rows) byStatus[r.expired ? 'EXPIRED' : r.status] = (byStatus[r.expired ? 'EXPIRED' : r.status] ?? 0) + 1;
  return { rows, byStatus, today };
}

// ---- 4. god questions ----
export interface GodView { questions: (Question & { overdue: boolean })[]; skipped: string[]; errors: string[]; doctrine: boolean }

export function godQuestionsView(repo: string, today: string): GodView | Missing {
  const reg = loadRegistry(join(repo, 'GOD-QUESTIONS/registry'));
  if (reg.missing) return { missing: 'GOD-QUESTIONS/registry' };
  return {
    questions: reg.records.map((q) => ({ ...q, overdue: (q.reviewDueAt ?? '') < today })),
    skipped: reg.skipped,
    errors: reg.errors,
    doctrine: existsSync(join(repo, 'GOD-QUESTIONS/DOCTRINE.md')),
  };
}

// ---- 5. features and receipts ----
// Read-only: the parse, the derivation and the hash are the contract's and the flywheel's; the prover (siso-prove) is the only writer.
export type FeatureState = 'proven' | 'stale' | 'missing' | 'invalid';
export interface FeatureStatus { feature: Feature; state: FeatureState; why: string | null; receipt: Receipt | null }
export interface FeaturesView { rows: FeatureStatus[]; proven: number; orphanReceipts: string[] }

function receiptOf(repo: string, id: string): { receipt: Receipt | null; state: 'ok' | 'missing' | 'invalid'; why: string } {
  const file = join(repo, RECEIPTS_DIR, `${id}.json`);
  if (!existsSync(file)) return { receipt: null, state: 'missing', why: `no ${RECEIPTS_DIR}/${id}.json; run siso-prove --only ${id}` };
  const raw = readJson<unknown>(repo, `${RECEIPTS_DIR}/${id}.json`);
  if (isMissing(raw)) return { receipt: null, state: 'invalid', why: raw.missing };
  const r = parseReceipt(raw);
  if (!r.ok) return { receipt: null, state: 'invalid', why: r.error };
  if (r.value.feature !== id) return { receipt: null, state: 'invalid', why: `${RECEIPTS_DIR}/${id}.json is the receipt of ${r.value.feature}` };
  return { receipt: r.value, state: 'ok', why: '' };
}

export function featuresView(repo: string): FeaturesView | Missing {
  const raw = readJson<unknown>(repo, 'feature-map.json');
  if (isMissing(raw)) return raw;
  const parsed = parseFeatureMap(raw);
  if (!parsed.ok) return { missing: `feature-map.json (${parsed.error})` };
  const tree = walk(repo);
  const rows = parsed.value.features.map((feature): FeatureStatus => {
    const got = receiptOf(repo, feature.id);
    if (got.state !== 'ok') return { feature, state: got.state, why: got.why, receipt: null };
    const p = featureProven(feature, got.receipt, inputsSha(repo, feature.paths, tree).sha256);
    return { feature, state: p.proven ? 'proven' : p.why.startsWith('stale') ? 'stale' : 'invalid', why: p.proven ? null : p.why, receipt: got.receipt };
  });
  const ids = new Set(parsed.value.features.map((f) => `${f.id}.json`));
  const dir = join(repo, RECEIPTS_DIR);
  const files = existsSync(dir) ? readdirSync(dir).filter((n) => n.endsWith('.json')).toSorted() : [];
  return { rows, proven: rows.filter((r) => r.state === 'proven').length, orphanReceipts: files.filter((n) => !ids.has(n)) };
}
