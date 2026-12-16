// Zero-dep, pure executable Reasoning Protocol validators.
// Turns first-principles thinking from passive markdown essays into recomputed, machine-checked JSON artifacts.
export type ProtocolId =
  | 'physical-floor'
  | 'musk-5-step-cut'
  | 'problem-decomposition'
  | 'competing-hypotheses'
  | 'cross-provider-review';
export interface ProtocolFinding {
  readonly code: string;
  readonly message: string;
}
export interface PhysicalFloorBody {
  readonly floor: { readonly value: number; readonly unit: string; readonly grade: 'PRIMARY' | 'DERIVED' | 'MEASURED' };
  readonly measured: { readonly value: number; readonly unit: string; readonly grade: 'MEASURED' };
  readonly ratio: number;
  readonly terms: readonly { readonly name: string; readonly share: number }[];
  readonly dominantTerm: string;
  readonly wastedLayer: string;
}
export interface MuskCutBody {
  readonly parts: readonly { readonly id: string; readonly namedOwner: string; readonly breaksIfDeleted: string }[];
  readonly deletions: readonly { readonly id: string; readonly path: string; readonly whatBreaks: string }[];
  readonly deferredAutomation: readonly { readonly partId: string; readonly reason: string }[];
  readonly netLocDelta: number;
}
export interface ProblemDecompositionBody {
  readonly root: { readonly id: string; readonly criteria: readonly string[] };
  readonly children: readonly { readonly id: string; readonly covers: readonly string[]; readonly doneCmd: string }[];
  readonly edges: readonly { readonly from: string; readonly to: string; readonly kind: 'causes' | 'blocks' }[];
}
export type AchCell = 'CC' | 'C' | 'N' | 'I' | 'II';
export interface CompetingHypothesesBody {
  readonly hypotheses: readonly { readonly id: string; readonly isNull?: boolean; readonly statement: string }[];
  readonly evidence: readonly { readonly id: string; readonly statement: string }[];
  readonly matrix: Readonly<Record<string, Readonly<Record<string, AchCell>>>>; // evidenceId -> hypothesisId -> cell
  readonly statedLeader: string;
  readonly diagnosticFalsifier: { readonly test: string; readonly predicted: Readonly<Record<string, string>> };
}
export interface CrossProviderReviewBody {
  readonly subjectArtifactId: string;
  readonly authorFamily: string;
  readonly criticFamily: string;
  readonly blindInputHash: string;
  readonly findings: readonly { readonly sev: 'high' | 'med' | 'low'; readonly claim: string }[];
  readonly responses: readonly { readonly findingIdx: number; readonly accepted: boolean; readonly evidenceRef?: string }[];
}
const ROLE_OWNER_RE = /\b(team|engineering|ops|everyone|they|stakeholders|management|committee|board|department)\b/i;
export function validatePhysicalFloor(body: PhysicalFloorBody): ProtocolFinding[] {
  const out: ProtocolFinding[] = [];
  if (body.floor.unit !== body.measured.unit) {
    out.push({ code: 'UNIT_MISMATCH', message: `floor unit (${body.floor.unit}) != measured unit (${body.measured.unit}).` });
  }
  if (body.floor.value <= 0) {
    out.push({ code: 'INVALID_FLOOR', message: 'floor.value must be > 0.' });
  } else {
    const expected = body.measured.value / body.floor.value;
    if (Math.abs(body.ratio - expected) > 1e-4) {
      out.push({ code: 'RATIO_MISMATCH', message: `Stated ratio ${body.ratio} != measured/floor (${expected.toFixed(4)}).` });
    }
    if (expected >= 2 && !body.wastedLayer.trim()) {
      out.push({ code: 'MISSING_WASTED_LAYER', message: 'ratio >= 2 requires naming the wastedLayer.' });
    }
  }
  if (body.measured.grade !== 'MEASURED') {
    out.push({ code: 'UNMEASURED_BASELINE', message: 'measured.grade must be MEASURED.' });
  }
  const sum = body.terms.reduce((s, t) => s + t.share, 0);
  if (sum < 0.99 || sum > 1.01) {
    out.push({ code: 'SHARES_NOT_ONE', message: `Term shares sum to ${sum.toFixed(4)}, expected [0.99, 1.01].` });
  }
  const argmax = body.terms.toSorted((a, b) => b.share - a.share)[0]?.name;
  if (argmax && body.dominantTerm !== argmax) {
    out.push({ code: 'WRONG_DOMINANT_TERM', message: `dominantTerm "${body.dominantTerm}" != argmax "${argmax}".` });
  }
  return out;
}
export function validateMuskCut(body: MuskCutBody): ProtocolFinding[] {
  const out: ProtocolFinding[] = [];
  const delIds = new Set(body.deletions.map((d) => d.id));
  for (const p of body.parts) {
    if (!p.namedOwner.trim() || ROLE_OWNER_RE.test(p.namedOwner)) {
      if (!delIds.has(p.id)) {
        out.push({ code: 'NO_NAMED_OWNER', message: `Part "${p.id}" has generic/missing owner "${p.namedOwner}" and is not in deletions.` });
      }
    }
  }
  for (const a of body.deferredAutomation) {
    if (delIds.has(a.partId)) {
      out.push({ code: 'AUTOMATING_DELETED_PART', message: `Part "${a.partId}" is listed in both deletions and deferredAutomation.` });
    }
  }
  if (body.deletions.length === 0 && body.netLocDelta > 0) {
    out.push({ code: 'ZERO_DELETION_GROWTH', message: 'Must declare >=1 deletion or netLocDelta <= 0 (Musk Step 2).' });
  }
  return out;
}
export function validateProblemDecomposition(body: ProblemDecompositionBody): ProtocolFinding[] {
  const out: ProtocolFinding[] = [];
  if (body.children.length > 7) {
    out.push({ code: 'FANOUT_EXCEEDED', message: `Fan-out ${body.children.length} exceeds TigerStyle bound of 7.` });
  }
  const seen = new Map<string, string>();
  const childIds = new Set<string>();
  for (const c of body.children) {
    childIds.add(c.id);
    if (!c.doneCmd.trim()) out.push({ code: 'MISSING_DONE_CMD', message: `Child "${c.id}" missing runnable doneCmd.` });
    for (const crit of c.covers) {
      if (seen.has(crit)) {
        out.push({ code: 'ME_OVERLAP', message: `Criterion "${crit}" covered by both "${seen.get(crit)}" and "${c.id}".` });
      } else {
        seen.set(crit, c.id);
      }
    }
  }
  for (const rc of body.root.criteria) {
    if (!seen.has(rc)) out.push({ code: 'CE_GAP', message: `Root criterion "${rc}" not covered by any child.` });
  }
  // Kahn DAG check
  const adj = new Map<string, string[]>([...childIds].map((id) => [id, []]));
  const indeg = new Map<string, number>([...childIds].map((id) => [id, 0]));
  for (const e of body.edges) {
    if (!childIds.has(e.from) || !childIds.has(e.to)) {
      out.push({ code: 'UNKNOWN_EDGE_NODE', message: `Edge ${e.from}->${e.to} names unknown child.` });
      continue;
    }
    adj.get(e.from)?.push(e.to);
    indeg.set(e.to, (indeg.get(e.to) ?? 0) + 1);
  }
  const q = [...indeg.entries()].filter(([, d]) => d === 0).map(([id]) => id);
  let visited = 0;
  while (q.length > 0) {
    const cur = q.shift();
    if (cur === undefined) break;
    visited += 1;
    for (const nxt of adj.get(cur) ?? []) {
      const nd = (indeg.get(nxt) ?? 0) - 1;
      indeg.set(nxt, nd);
      if (nd === 0) q.push(nxt);
    }
  }
  if (visited !== childIds.size) {
    out.push({ code: 'EDGE_CYCLE', message: 'Cycle detected among child decomposition edges.' });
  }
  return out;
}
const ACH_PENALTY: Readonly<Record<AchCell, number>> = { CC: 0, C: 0, N: 0, I: 1, II: 2 };
export function validateCompetingHypotheses(body: CompetingHypothesesBody): ProtocolFinding[] {
  const out: ProtocolFinding[] = [];
  if (body.hypotheses.length < 2) {
    out.push({ code: 'TOO_FEW_HYPOTHESES', message: 'ACH requires >= 2 hypotheses.' });
    return out;
  }
  if (!body.hypotheses.some((h) => h.isNull === true)) {
    out.push({ code: 'NO_NULL_HYPOTHESIS', message: 'ACH requires at least one null/do-nothing hypothesis (isNull: true).' });
  }
  const scores = new Map<string, number>(body.hypotheses.map((h) => [h.id, 0]));
  let diagnosticRows = 0;
  for (const ev of body.evidence) {
    const row = body.matrix[ev.id];
    if (!row) {
      out.push({ code: 'INCOMPLETE_MATRIX', message: `Missing matrix row for evidence "${ev.id}".` });
      continue;
    }
    const vals = new Set<AchCell>();
    for (const h of body.hypotheses) {
      const cell = row[h.id];
      if (!cell || !(cell in ACH_PENALTY)) {
        out.push({ code: 'MISSING_CELL', message: `Missing/invalid cell for (${ev.id}, ${h.id}).` });
      } else {
        vals.add(cell);
        scores.set(h.id, (scores.get(h.id) ?? 0) + ACH_PENALTY[cell]);
      }
    }
    if (vals.size > 1) diagnosticRows += 1;
  }
  if (body.evidence.length > 0 && diagnosticRows === 0) {
    out.push({ code: 'NON_DIAGNOSTIC_MATRIX', message: 'Zero diagnostic rows: every evidence row scores all hypotheses identically.' });
  }
  const ranked = [...scores.entries()].toSorted((a, b) => a[1] - b[1] || a[0].localeCompare(b[0]));
  const bestScore = ranked[0]?.[1];
  const winners = ranked.filter(([, s]) => s === bestScore).map(([id]) => id);
  if (!winners.includes(body.statedLeader)) {
    const scoreStr = ranked.map(([id, s]) => `${id}=${s}`).join(', ');
    out.push({
      code: 'WRONG_ACH_LEADER',
      message: `statedLeader "${body.statedLeader}" contradicts least-inconsistency leader(s) [${winners.join(', ')}] (scores: ${scoreStr}).`,
    });
  }
  const first = ranked[0];
  const second = ranked[1];
  if (first && second) {
    const top1 = first[0];
    const top2 = second[0];
    if (!body.diagnosticFalsifier.predicted[top1] || !body.diagnosticFalsifier.predicted[top2] ||
        body.diagnosticFalsifier.predicted[top1] === body.diagnosticFalsifier.predicted[top2]) {
      out.push({ code: 'NON_SEPARATING_FALSIFIER', message: `diagnosticFalsifier must predict different outcomes for top-2 hypotheses (${top1} vs ${top2}).` });
    }
  }
  return out;
}
export function validateCrossProviderReview(body: CrossProviderReviewBody): ProtocolFinding[] {
  const out: ProtocolFinding[] = [];
  if (body.authorFamily.toLowerCase() === body.criticFamily.toLowerCase()) {
    out.push({ code: 'SAME_PROVIDER_REVIEW', message: `criticFamily (${body.criticFamily}) must differ from authorFamily (${body.authorFamily}).` });
  }
  if (!/^[a-f0-9]{64}$/i.test(body.blindInputHash)) {
    out.push({ code: 'INVALID_BLIND_HASH', message: 'blindInputHash must be a 64-hex SHA-256 of the blinded artifact.' });
  }
  const respByIdx = new Map(body.responses.map((r) => [r.findingIdx, r]));
  for (let i = 0; i < body.findings.length; i++) {
    const r = respByIdx.get(i);
    if (!r) out.push({ code: 'UNANSWERED_FINDING', message: `Finding #${i} has no recorded response.` });
    else if (!r.accepted && !r.evidenceRef?.trim()) {
      out.push({ code: 'UNGROUNDED_REJECTION', message: `Rejected finding #${i} requires a MEASURED/PRIMARY evidenceRef.` });
    }
  }
  return out;
}
