// Pure Living Problem Graph engine: zero stored verdicts, acyclic DAG, derived health, Katz cascade & <=2KB slices.
export type Level = 'L0_OBJECTIVE' | 'L1_DOMAIN' | 'L2_PROBLEM' | 'L3_ATOMIC';
export type Grade = 'MEASURED' | 'PRIMARY' | 'DERIVED' | 'HYPOTHESIS';
export interface Criterion {
  readonly id: string; readonly predicate: string; readonly kind: 'command' | 'receipt' | 'registryRow' | 'UNWIRED';
  readonly repo?: string; readonly cmd?: string; readonly cost?: string; readonly wireBy?: string; readonly ref?: string;
}
export interface DependsOnEdge { readonly targetId: string; readonly mechanism: string; readonly threshold: number }
export interface AmplifiesEdge {
  readonly targetId: string; readonly mechanism: string;
  readonly leverageWeight: { readonly value: number; readonly grade: Grade; readonly basis: string };
}
export interface ConflictsEdge { readonly targetId: string; readonly tension: string }
export interface DataBinding { readonly ref: string; readonly kind: string; readonly role: string }
export interface ProblemNode {
  readonly id: string; readonly level: Level; readonly domain: string; readonly title: string;
  readonly statement: string; readonly whyItMatters: string;
  readonly firstPrinciples: {
    readonly physicalFloor: string; readonly units: string;
    readonly governingLaws: readonly string[]; readonly inversionFailures: readonly string[];
  } | null;
  readonly criteria: readonly Criterion[];
  readonly edges: {
    readonly decomposesInto: readonly string[]; readonly dependsOn: readonly DependsOnEdge[];
    readonly amplifies: readonly AmplifiesEdge[]; readonly conflictsWith: readonly ConflictsEdge[];
  };
  readonly dataBindings: readonly DataBinding[];
  readonly falsifiers: readonly { readonly id: string; readonly statement: string; readonly cmd: string | null; readonly status: string }[];
  readonly gq: readonly string[];
  readonly triggers?: { readonly terms?: readonly string[]; readonly paths?: readonly string[] };
  readonly owner: string; readonly reviewBy: string;
}
export interface LintFinding { readonly nodeId: string; readonly code: string; readonly message: string }
export interface DerivedNodeState {
  readonly id: string; readonly level: Level; readonly domain: string; readonly title: string;
  readonly criteriaPassed: number; readonly criteriaTotal: number; readonly unwired: number;
  readonly ownScore: number | null; readonly derivedScore: number; readonly gate: number; readonly realized: number;
  readonly upstreamBlockedBy: readonly string[]; readonly downstreamCascadeScore: number; readonly isLeaf: boolean;
}
export interface WhatIfResult {
  readonly targetId: string; readonly fromScore: number; readonly toScore: number;
  readonly unlocked: readonly { readonly id: string; readonly stillBlockedBy: readonly string[] }[];
  readonly improvedRealized: readonly { readonly id: string; readonly before: number; readonly after: number; readonly delta: number }[];
  readonly predictedAmplify: readonly { readonly targetId: string; readonly mechanism: string; readonly predictedLift: number; readonly grade: Grade }[];
}
export interface TaskSlice {
  readonly bytes: number; readonly budgetBytes: number; readonly truncated: boolean; readonly markdown: string;
  readonly nodes: readonly {
    readonly id: string; readonly title: string; readonly derivedScore: number;
    readonly blockedBy: readonly string[]; readonly failingCriteria: readonly string[];
    readonly mustPass: readonly string[]; readonly guards: readonly string[];
  }[];
}
const FORBIDDEN_STORED_KEYS = [
  'score', 'status', 'maturity', 'derivedState', 'criteriaPassed', 'grade', 'confidence', 'priorityScore', 'roiWeight',
] as const;
const LEVEL_WEIGHT: Readonly<Record<Level, number>> = {
  L0_OBJECTIVE: 4,
  L1_DOMAIN: 2,
  L2_PROBLEM: 1,
  L3_ATOMIC: 1,
};
const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'when', 'must', 'have', 'only', 'over', 'add',
  'fix', 'use', 'run', 'all', 'are', 'not', 'but', 'our', 'can', 'how', 'one', 'two', 'new',
]);
const REF_RE = /^[a-z0-9-]+:[^#\s]+(#.+)?$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
function asRec(v: unknown): Record<string, unknown> | null {
  return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}
export function lintGraph(rawNodes: readonly unknown[], nowIso: string): LintFinding[] {
  const findings: LintFinding[] = [];
  const byId = new Map<string, Record<string, unknown>>();
  const parentCount = new Map<string, number>();
  for (const item of rawNodes) {
    const raw = asRec(item);
    if (!raw) {
      findings.push({ nodeId: '<non-object>', code: 'INVALID_ID', message: 'Node must be an object.' });
      continue;
    }
    const id = typeof raw['id'] === 'string' ? raw['id'] : '<missing-id>';
    for (const bad of FORBIDDEN_STORED_KEYS) {
      if (bad in raw) {
        findings.push({ nodeId: id, code: 'FORBIDDEN_STORED_STATE', message: `Stored key "${bad}" is forbidden; verdicts must be derived at query time.` });
      }
    }
    if (typeof raw['id'] !== 'string' || !raw['id']) {
      findings.push({ nodeId: id, code: 'INVALID_ID', message: 'Missing or non-string id.' });
      continue;
    }
    if (byId.has(id)) {
      findings.push({ nodeId: id, code: 'DUPLICATE_ID', message: `Duplicate node id "${id}".` });
      continue;
    }
    byId.set(id, raw);
    const reviewBy = typeof raw['reviewBy'] === 'string' ? raw['reviewBy'] : '';
    if (!DATE_RE.test(reviewBy)) {
      findings.push({ nodeId: id, code: 'INVALID_REVIEW_BY', message: `reviewBy "${reviewBy}" must be YYYY-MM-DD.` });
    } else if (reviewBy < nowIso.slice(0, 10)) {
      findings.push({ nodeId: id, code: 'EXPIRED_REVIEW_BY', message: `reviewBy ${reviewBy} is expired as of ${nowIso.slice(0, 10)}.` });
    }
    const level = typeof raw['level'] === 'string' ? raw['level'] : '';
    const criteria = raw['criteria'];
    if ((level === 'L2_PROBLEM' || level === 'L3_ATOMIC') && (!Array.isArray(criteria) || criteria.length === 0)) {
      findings.push({ nodeId: id, code: 'MISSING_CRITERIA', message: `${level} node must declare >= 1 criterion.` });
    }
    if ((level === 'L0_OBJECTIVE' || level === 'L2_PROBLEM' || level === 'L3_ATOMIC') && !raw['firstPrinciples']) {
      findings.push({ nodeId: id, code: 'MISSING_FIRST_PRINCIPLES', message: `${level} node must declare firstPrinciples.` });
    }
    const bindings = Array.isArray(raw['dataBindings']) ? raw['dataBindings'] : [];
    for (const b of bindings) {
      const br = asRec(b);
      const ref = typeof br?.['ref'] === 'string' ? br['ref'] : '';
      if (!REF_RE.test(ref)) {
        findings.push({ nodeId: id, code: 'INVALID_REF', message: `Binding ref "${ref}" must match <alias>:<rel-path>[#<anchor>].` });
      }
    }
  }
  // Edge targets + single-parent check + structural DAG cycle detection (decomposesInto U dependsOn)
  const adj = new Map<string, string[]>();
  const indeg = new Map<string, number>();
  for (const id of byId.keys()) {
    adj.set(id, []);
    indeg.set(id, 0);
  }
  for (const [id, node] of byId) {
    const edges = asRec(node['edges']);
    const decomp = Array.isArray(edges?.['decomposesInto']) ? edges['decomposesInto'] : [];
    for (const childRaw of decomp) {
      const childId = typeof childRaw === 'string' ? childRaw : '';
      if (childId === id) findings.push({ nodeId: id, code: 'SELF_EDGE', message: 'Self-edge in decomposesInto.' });
      else if (!byId.has(childId)) findings.push({ nodeId: id, code: 'BROKEN_EDGE', message: `decomposesInto target "${childId}" not found.` });
      else {
        parentCount.set(childId, (parentCount.get(childId) ?? 0) + 1);
        adj.get(childId)?.push(id);
        indeg.set(id, (indeg.get(id) ?? 0) + 1);
      }
    }
    const deps = Array.isArray(edges?.['dependsOn']) ? edges['dependsOn'] : [];
    for (const depRaw of deps) {
      const dep = asRec(depRaw);
      const targetId = typeof dep?.['targetId'] === 'string' ? dep['targetId'] : '';
      if (targetId === id) findings.push({ nodeId: id, code: 'SELF_EDGE', message: 'Self-edge in dependsOn.' });
      else if (!byId.has(targetId)) findings.push({ nodeId: id, code: 'BROKEN_EDGE', message: `dependsOn target "${targetId}" not found.` });
      else {
        adj.get(targetId)?.push(id);
        indeg.set(id, (indeg.get(id) ?? 0) + 1);
      }
    }
    const amps = Array.isArray(edges?.['amplifies']) ? edges['amplifies'] : [];
    for (const ampRaw of amps) {
      const amp = asRec(ampRaw);
      const targetId = typeof amp?.['targetId'] === 'string' ? amp['targetId'] : '';
      const lw = asRec(amp?.['leverageWeight']);
      const val = typeof lw?.['value'] === 'number' ? lw['value'] : -1;
      if (targetId === id) findings.push({ nodeId: id, code: 'SELF_EDGE', message: 'Self-edge in amplifies.' });
      else if (!byId.has(targetId)) findings.push({ nodeId: id, code: 'BROKEN_EDGE', message: `amplifies target "${targetId}" not found.` });
      if (val <= 0 || val > 1) {
        findings.push({ nodeId: id, code: 'INVALID_WEIGHT', message: `amplifies weight to "${targetId}" must be in (0, 1].` });
      }
    }
  }
  for (const [childId, count] of parentCount) {
    if (count > 1) findings.push({ nodeId: childId, code: 'MULTIPLE_PARENTS', message: `Node has ${count} parents in decomposesInto (tree requires 1).` });
  }
  // Kahn's topological sort over structural edges
  const q: string[] = [];
  for (const [id, d] of indeg) if (d === 0) q.push(id);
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
  if (visited !== byId.size) {
    findings.push({
      nodeId: '<graph>',
      code: 'STRUCTURAL_CYCLE',
      message: `Cycle detected in decomposesInto U dependsOn (${byId.size - visited} nodes stuck).`,
    });
  }
  return findings;
}
function cmpStr(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
function topoOrder(nodes: readonly ProblemNode[]): ProblemNode[] {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const adj = new Map<string, string[]>(nodes.map((n) => [n.id, []]));
  const indeg = new Map<string, number>(nodes.map((n) => [n.id, 0]));
  for (const n of nodes) {
    for (const c of n.edges.decomposesInto) {
      if (byId.has(c)) {
        adj.get(c)?.push(n.id);
        indeg.set(n.id, (indeg.get(n.id) ?? 0) + 1);
      }
    }
    for (const d of n.edges.dependsOn) {
      if (byId.has(d.targetId)) {
        adj.get(d.targetId)?.push(n.id);
        indeg.set(n.id, (indeg.get(n.id) ?? 0) + 1);
      }
    }
  }
  const q = nodes.map((n) => n.id).filter((id) => (indeg.get(id) ?? 0) === 0).toSorted(cmpStr);
  const out: ProblemNode[] = [];
  while (q.length > 0) {
    const cur = q.shift();
    if (cur === undefined) break;
    const node = byId.get(cur);
    if (node) out.push(node);
    for (const nxt of adj.get(cur) ?? []) {
      const nd = (indeg.get(nxt) ?? 0) - 1;
      indeg.set(nxt, nd);
      if (nd === 0) q.push(nxt);
    }
  }
  if (out.length !== nodes.length) throw new Error('STRUCTURAL_CYCLE: cannot topologically evaluate graph');
  return out;
}
/**
 * Pure derivation of health, gating, transitive blockers, and truncated Katz downstream cascade score.
 * `criterionPassMap` maps criterionId -> boolean. Missing / UNWIRED / false all count as failed (fail closed).
 */
export function evaluateGraph(
  nodes: readonly ProblemNode[],
  criterionPassMap: Readonly<Record<string, boolean>>,
  overrides: Readonly<Record<string, number>> = {},
): Map<string, DerivedNodeState> {
  const order = topoOrder(nodes);
  const h = new Map<string, number>();
  const gate = new Map<string, number>();
  const r = new Map<string, number>();
  const blocked = new Map<string, Set<string>>();
  const meta = new Map<string, { passed: number; total: number; unwired: number; own: number | null; isLeaf: boolean }>();
  for (const n of order) {
    const total = n.criteria.length;
    let passed = 0;
    let unwired = 0;
    for (const c of n.criteria) {
      if (c.kind === 'UNWIRED') unwired += 1;
      else if (criterionPassMap[c.id] === true) passed += 1;
    }
    const own = total > 0 ? passed / total : null;
    const children = n.edges.decomposesInto;
    const isLeaf = children.length === 0;
    const overrideVal = overrides[n.id];
    let hi: number;
    if (overrideVal !== undefined) {
      hi = overrideVal;
    } else if (isLeaf) {
      hi = own ?? 0;
    } else {
      const childMean = children.reduce((s, cid) => s + (h.get(cid) ?? 0), 0) / children.length;
      hi = own === null ? childMean : Math.min(own, childMean);
    }
    let gi = 1;
    const bset = new Set<string>();
    for (const dep of n.edges.dependsOn) {
      const ht = h.get(dep.targetId) ?? 0;
      gi *= Math.min(1, ht / dep.threshold);
      if (ht < dep.threshold) {
        bset.add(dep.targetId);
        for (const t of blocked.get(dep.targetId) ?? []) bset.add(t);
      }
    }
    h.set(n.id, hi);
    gate.set(n.id, gi);
    r.set(n.id, hi * gi);
    blocked.set(n.id, bset);
    meta.set(n.id, { passed, total, unwired, own, isLeaf });
  }
  // Build reverse influence edges for truncated Katz cascade (K=6, alpha=0.85)
  const influence = new Map<string, Array<{ to: string; w: number }>>(nodes.map((n) => [n.id, []]));
  for (const n of nodes) {
    const childLen = n.edges.decomposesInto.length;
    for (const c of n.edges.decomposesInto) {
      influence.get(c)?.push({ to: n.id, w: 1 / Math.max(1, childLen) });
    }
    for (const dep of n.edges.dependsOn) {
      influence.get(dep.targetId)?.push({ to: n.id, w: 1 });
    }
    for (const amp of n.edges.amplifies) {
      influence.get(n.id)?.push({ to: amp.targetId, w: amp.leverageWeight.value });
    }
  }
  const V = new Map<string, number>();
  for (const n of nodes) {
    V.set(n.id, (1 - (r.get(n.id) ?? 0)) * LEVEL_WEIGHT[n.level]);
  }
  let R = new Map(V);
  const K = 6;
  const ALPHA = 0.85;
  for (let k = 0; k < K; k++) {
    const nextR = new Map<string, number>();
    for (const n of nodes) {
      let sum = 0;
      for (const e of influence.get(n.id) ?? []) sum += e.w * (R.get(e.to) ?? 0);
      nextR.set(n.id, (V.get(n.id) ?? 0) + ALPHA * sum);
    }
    R = nextR;
  }
  const result = new Map<string, DerivedNodeState>();
  for (const n of nodes) {
    const m = meta.get(n.id);
    if (!m) continue;
    const ri = r.get(n.id) ?? 0;
    const cascade = (1 - ri) * Math.max(0, (R.get(n.id) ?? 0) - (V.get(n.id) ?? 0));
    result.set(n.id, {
      id: n.id,
      level: n.level,
      domain: n.domain,
      title: n.title,
      criteriaPassed: m.passed,
      criteriaTotal: m.total,
      unwired: m.unwired,
      ownScore: m.own,
      derivedScore: round4(h.get(n.id) ?? 0),
      gate: round4(gate.get(n.id) ?? 1),
      realized: round4(ri),
      upstreamBlockedBy: [...(blocked.get(n.id) ?? [])].toSorted(cmpStr),
      downstreamCascadeScore: round4(cascade),
      isLeaf: m.isLeaf,
    });
  }
  return result;
}
export function topBottlenecks(states: ReadonlyMap<string, DerivedNodeState>, limit = 5): DerivedNodeState[] {
  return [...states.values()]
    .filter((s) => s.isLeaf)
    .toSorted((a, b) => b.downstreamCascadeScore - a.downstreamCascadeScore || cmpStr(a.id, b.id))
    .slice(0, limit);
}
export function simulateWhatIf(
  nodes: readonly ProblemNode[],
  criterionPassMap: Readonly<Record<string, boolean>>,
  targetId: string,
  toScore: number,
): WhatIfResult {
  const before = evaluateGraph(nodes, criterionPassMap);
  const target = before.get(targetId);
  if (!target) throw new Error(`Unknown node "${targetId}"`);
  const after = evaluateGraph(nodes, criterionPassMap, { [targetId]: toScore });
  const unlocked: Array<{ id: string; stillBlockedBy: readonly string[] }> = [];
  const improvedRealized: Array<{ id: string; before: number; after: number; delta: number }> = [];
  for (const n of nodes) {
    if (n.id === targetId) continue;
    const b = before.get(n.id);
    const a = after.get(n.id);
    if (!b || !a) continue;
    if (b.upstreamBlockedBy.includes(targetId) && !a.upstreamBlockedBy.includes(targetId)) {
      unlocked.push({ id: n.id, stillBlockedBy: a.upstreamBlockedBy });
    }
    const delta = round4(a.realized - b.realized);
    if (delta > 0.0001) {
      improvedRealized.push({ id: n.id, before: b.realized, after: a.realized, delta });
    }
  }
  const nodeObj = nodes.find((n) => n.id === targetId);
  if (!nodeObj) throw new Error(`Unknown node "${targetId}"`);
  const dh = Math.max(0, toScore - target.derivedScore);
  const predictedAmplify = nodeObj.edges.amplifies.map((e) => ({
    targetId: e.targetId,
    mechanism: e.mechanism,
    predictedLift: round4(e.leverageWeight.value * dh),
    grade: e.leverageWeight.grade,
  }));
  return {
    targetId,
    fromScore: target.derivedScore,
    toScore: round4(toScore),
    unlocked: unlocked.toSorted((x, y) => cmpStr(x.id, y.id)),
    improvedRealized: improvedRealized.toSorted((x, y) => y.delta - x.delta || cmpStr(x.id, y.id)),
    predictedAmplify,
  };
}
function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9_-]+/)
    .filter((w) => w.length >= 3 && !STOP_WORDS.has(w));
}
export function extractTaskSlice(
  nodes: readonly ProblemNode[],
  states: ReadonlyMap<string, DerivedNodeState>,
  goal: string,
  changedPaths: readonly string[] = [],
  budgetBytes = 2048,
): TaskSlice {
  const terms = new Set(tokenize(goal));
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const scored: Array<{ id: string; score: number }> = [];
  for (const n of nodes) {
    if (n.level !== 'L2_PROBLEM' && n.level !== 'L3_ATOMIC') continue;
    let score = 0;
    const triggerPaths = n.triggers?.paths ?? [];
    for (const cp of changedPaths) {
      for (const tp of triggerPaths) {
        const cleanTp = tp.replace(/^[a-z0-9-]+:/, '');
        if (cp.includes(cleanTp) || cleanTp.includes(cp)) score += 10;
      }
    }
    for (const tt of n.triggers?.terms ?? []) {
      if (terms.has(tt.toLowerCase()) || goal.toLowerCase().includes(tt.toLowerCase())) score += 4;
    }
    const titleHay = `${n.id} ${n.title}`.toLowerCase();
    const stmtHay = n.statement.toLowerCase();
    for (const t of terms) {
      if (titleHay.includes(t)) score += 3;
      else if (stmtHay.includes(t)) score += 1;
    }
    if (score >= 3) scored.push({ id: n.id, score });
  }
  const pickedIds = new Set<string>(
    scored.toSorted((a, b) => b.score - a.score || cmpStr(a.id, b.id)).slice(0, 4).map((s) => s.id),
  );
  for (const id of Array.from(pickedIds)) {
    for (const blk of states.get(id)?.upstreamBlockedBy ?? []) pickedIds.add(blk);
  }
  const sliceNodes = [...pickedIds].flatMap((id) => {
    const n = byId.get(id);
    const s = states.get(id);
    if (!n || !s) return [];
    const failingCriteria = n.criteria
      .filter((c) => c.kind === 'UNWIRED' || s.derivedScore < 1)
      .slice(0, 3)
      .map((c) => (c.kind === 'UNWIRED' ? `${c.id} [UNWIRED: ${c.wireBy ?? 'pending'}]` : `${c.id}: ${c.predicate}`));
    const mustPass = n.criteria
      .filter((c): c is Criterion & { readonly cmd: string } => c.kind === 'command' && c.cost === 'cheap' && typeof c.cmd === 'string' && c.cmd.length > 0)
      .slice(0, 2)
      .map((c) => c.cmd);
    const guardBindings = new Set(['guard', 'dead-approach', 'incident', 'rule-row', 'scar']);
    const guards = n.dataBindings
      .filter((b) => guardBindings.has(b.role) || b.kind === 'rule-row' || b.kind === 'tombstone' || b.kind === 'scar')
      .slice(0, 5)
      .map((b) => b.ref);
    return [{ id: n.id, title: n.title, derivedScore: s.derivedScore, blockedBy: s.upstreamBlockedBy, failingCriteria, mustPass, guards }];
  });
  const render = (items: typeof sliceNodes): string => {
    const lines: string[] = ['# Problem Graph Slice (derived, 0 B boot rent)'];
    for (const it of items) {
      lines.push(`## ${it.id} (h=${it.derivedScore}) — ${it.title}`);
      if (it.blockedBy.length) lines.push(`- blockedBy: ${it.blockedBy.join(', ')}`);
      if (it.failingCriteria.length) lines.push(`- criteria: ${it.failingCriteria.join(' | ')}`);
      if (it.mustPass.length) lines.push(`- mustPass: ${it.mustPass.join(' ; ')}`);
      if (it.guards.length) lines.push(`- guards/scars/tombstones: ${it.guards.join(', ')}`);
    }
    return lines.join('\n') + '\n';
  };
  const cur = [...sliceNodes];
  let truncated = false;
  let md = render(cur);
  while (Buffer.byteLength(md, 'utf8') > budgetBytes && cur.length > 1) {
    cur.pop();
    truncated = true;
    md = render(cur);
  }
  if (Buffer.byteLength(md, 'utf8') > budgetBytes) {
    md = md.slice(0, budgetBytes - 20) + '\n[trimmed-to-budget]\n';
    truncated = true;
  }
  return { bytes: Buffer.byteLength(md, 'utf8'), budgetBytes, truncated, nodes: cur, markdown: md };
}
function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}
