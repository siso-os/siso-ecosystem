// Agent-actionable fix groups: one per failing signal or ceiling, with precision, points per edit, a one-line why,
// a concrete fix and its safety, the commands that verify it or expose a false positive, up to N real source lines
// read from the walked repo, and a bead stub ready for an issue tracker. Pure: same report + facts in, same groups out.
import { redactSecrets } from './detect.ts';
import { CAPS } from './scorer.ts';
import { round2 } from './types.ts';
import type { Advice, CapResult, Facts, FixSafety, GradeReport, Hit, LayerId, Precision, Signal, SignalResult } from './types.ts';

export const AGENT_SCHEMA = 'siso.grade-agent/1';
const MAX_SNIPPET = 160;
const MAX_BEAD_FILES = 10;

export interface Sample { readonly file: string; readonly line: number; readonly snippet: string }

export interface BeadStub { readonly title: string; readonly signalId: string; readonly files: readonly string[]; readonly acceptance: string }

export interface FixGroup {
  readonly signalId: string;
  readonly kind: 'cap' | 'signal';
  readonly layer: LayerId;
  readonly title: string;
  readonly status: 'fail' | 'pass' | 'n/a';
  readonly precision: Precision;
  /** True below `high` precision: read the samples before editing, the hits may be false positives. */
  readonly verifyFirst: boolean;
  readonly ceiling: number | null;
  readonly hits: number;
  readonly pointsGain: number;
  readonly editCount: number;
  readonly pointsPerEdit: number;
  readonly why: string;
  readonly exactFix: string;
  readonly fixSafety: FixSafety;
  readonly verifyCmd: string;
  readonly falsePositiveCmd: string;
  readonly samples: readonly Sample[];
  readonly beadStub: BeadStub;
}

export interface AgentContext {
  /** The CLI invocation that re-grades the same repo, e.g. `node bin/siso-grade.ts --repo .`. */
  readonly cmd: string;
  /** Source lines kept per group (the CLI uses 3, or every retained hit with --verbose / --json). */
  readonly samples: number;
}

interface Basis {
  readonly id: string; readonly kind: 'cap' | 'signal'; readonly layer: LayerId; readonly title: string; readonly status: FixGroup['status']
  readonly ceiling: number | null; readonly count: number; readonly gain: number; readonly value: string; readonly target: string
  readonly hits: readonly Hit[]; readonly advice: Advice
}

function lineText(facts: Facts, cache: Map<string, readonly string[]>, h: Hit): string {
  if (h.line <= 0) return '';
  let lines = cache.get(h.file);
  if (lines === undefined) {
    lines = (facts.byRel.get(h.file)?.text ?? '').split('\n');
    cache.set(h.file, lines);
  }
  const raw = redactSecrets((lines[h.line - 1] ?? '').trim().replace(/\s+/g, ' '));
  return raw.length > MAX_SNIPPET ? `${raw.slice(0, MAX_SNIPPET - 3)}...` : raw;
}

function fill(template: string, b: Basis): string {
  return template.replaceAll('{value}', b.value).replaceAll('{count}', String(b.count)).replaceAll('{target}', b.target);
}

function capGain(r: GradeReport, c: CapResult): number {
  if (!c.binding) return 0;
  const lifted = r.caps.filter((x) => x !== c && x.binding).reduce((n, x) => Math.min(n, x.ceiling), r.raw);
  return round2(Math.max(0, lifted - r.overall));
}

function group(b: Basis, facts: Facts, ctx: AgentContext, cache: Map<string, readonly string[]>): FixGroup {
  const editCount = b.status === 'fail' ? (b.advice.edits ?? Math.max(1, b.count)) : 0;
  const verifyCmd = `${ctx.cmd} --agent --only ${b.id}`;
  const unique = [...new Map(b.hits.map((h) => [`${h.file}:${h.line}`, h])).values()];
  const samples = unique.slice(0, ctx.samples).map((h) => ({ file: h.file, line: h.line, snippet: lineText(facts, cache, h) }));
  const files = [...new Set(unique.map((h) => h.file))].slice(0, MAX_BEAD_FILES);
  return {
    signalId: b.id, kind: b.kind, layer: b.layer, title: b.title, status: b.status, precision: b.advice.precision,
    verifyFirst: b.advice.precision !== 'high', ceiling: b.ceiling, hits: b.count, pointsGain: b.gain, editCount,
    pointsPerEdit: editCount > 0 ? round2(b.gain / editCount) : 0,
    why: fill(b.advice.why, b), exactFix: b.advice.exactFix, fixSafety: b.advice.fixSafety, verifyCmd,
    falsePositiveCmd: `${verifyCmd} --verbose`,
    samples,
    beadStub: {
      title: `[${b.id}] ${b.title} (${b.count} hit${b.count === 1 ? '' : 's'})`, signalId: b.id, files,
      acceptance: `${verifyCmd} reports "status":"pass"`,
    },
  };
}

function signalBasis(r: SignalResult, s: Signal | undefined): Basis {
  const advice: Advice = s?.advice ?? { precision: r.precision, fixSafety: 'review', exactFix: r.fix, why: `${r.title}: {value}.`, edits: null };
  return {
    id: r.id, kind: 'signal', layer: r.layer, title: r.title, status: !r.applicable ? 'n/a' : r.score >= 1 ? 'pass' : 'fail',
    ceiling: null, count: r.count, gain: r.gain, value: r.value, target: r.target, hits: r.hits, advice,
  };
}

function capBasis(r: GradeReport, c: CapResult, status: FixGroup['status'] = 'fail'): Basis {
  const def = CAPS.find((d) => d.id === c.id);
  const advice: Advice = { ...(def?.advice ?? { fixSafety: 'manual', exactFix: '', why: c.reason, edits: null }), precision: c.precision };
  return {
    id: `cap:${c.id}`, kind: 'cap', layer: def?.layer ?? 7, title: `Lift the ${c.ceiling} ceiling: ${c.reason}`, status,
    ceiling: c.ceiling, count: c.count, gain: capGain(r, c), value: c.reason, target: '0', hits: c.hits, advice,
  };
}

function ranked(a: FixGroup, b: FixGroup): number {
  return b.pointsPerEdit - a.pointsPerEdit || b.pointsGain - a.pointsGain || (a.signalId < b.signalId ? -1 : 1);
}

/** True when `id` names this group: `L3.03`, `cap:skipped-test` or the bare ceiling id `skipped-test`. */
export function matchesId(g: FixGroup, id: string): boolean {
  return g.signalId === id || g.signalId === `cap:${id}`;
}

/**
 * Every failing ceiling and every signal with a gain, ranked by points per edit (then gain). With `only`, exactly the
 * named signal or ceiling, passing or not, so a verify command can report `"status":"pass"` once a fix lands.
 */
export function fixGroups(r: GradeReport, facts: Facts, signals: readonly Signal[], ctx: AgentContext, only: string | null = null): FixGroup[] {
  const cache = new Map<string, readonly string[]>();
  const byId = new Map(signals.map((s) => [s.id, s]));
  const bases = [
    ...r.caps.map((c) => capBasis(r, c)),
    ...r.signals.filter((s) => only !== null || s.gain > 0).map((s) => signalBasis(s, byId.get(s.id))),
  ];
  const groups = bases.map((b) => group(b, facts, ctx, cache));
  if (only === null) return groups.toSorted(ranked);
  const hit = groups.filter((g) => matchesId(g, only));
  const def = CAPS.find((c) => c.id === only.replace(/^cap:/, ''));
  if (hit.length > 0 || def === undefined) return hit;
  const passing: CapResult = { id: def.id, ceiling: def.ceiling, reason: def.reason, count: 0, hits: [], precision: def.advice.precision, binding: false };
  return [group(capBasis(r, passing, 'pass'), facts, ctx, cache)];
}
