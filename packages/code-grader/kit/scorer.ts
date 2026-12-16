// Score = mean of the 7 layer scores; a layer = mean of its applicable signals (0..100). Then the hard ceilings:
// a repo with a prod stub, a skipped test, an injection/secret, a leaky spec vault or a broken lock cannot score
// above the cap however good the rest is. A signal's gain is the points the raw score rises by when it reaches 1.
import { commandInjection, lockProblems, plaintextSecrets, prodBinStubs, skippedTests, specsBoundary, sqlConcat } from './detect.ts';
import { sortHits } from './measure.ts';
import { round2 } from './types.ts';
import type {
  Advice, CapId, CapResult, Facts, FixItem, FixSafety, GradeReport, Hit, LayerId, LayerResult, Outcome, Signal, SignalResult,
} from './types.ts';

export const SCHEMA = 'siso.grade-100/1';
const LAYERS: readonly LayerId[] = [1, 2, 3, 4, 5, 6, 7];

export const LAYER_NAMES: Readonly<Record<LayerId, string>> = {
  1: 'Type & Data-Shape Discipline',
  2: 'AST, Complexity & Lint Hygiene',
  3: 'Architecture, Boundaries & Reachability',
  4: 'Schema, Migrations, Contracts & Wire',
  5: 'Property, Concurrency & Simulation',
  6: 'Proof Quality, Mutation & Real I/O',
  7: 'Spec Vault, Flows, Pixels & Security',
};

export interface CapDef {
  readonly id: CapId;
  readonly ceiling: number;
  /** The layer whose signal reports the same finding, so a ceiling ranks beside its signal in agent output. */
  readonly layer: LayerId;
  readonly reason: string;
  readonly advice: Advice;
  readonly detect: (f: Facts) => Hit[];
}

const capAdvice = (fixSafety: FixSafety, exactFix: string, why: string): Advice => ({ precision: 'high', fixSafety, exactFix, why, edits: null });

export const CAPS: readonly CapDef[] = [
  {
    id: 'injection-or-secret', ceiling: 55, layer: 7,
    reason: 'SQL built by concatenation, a shell command built from values, or a plaintext secret',
    detect: (f) => [...sqlConcat(f), ...commandInjection(f), ...plaintextSecrets(f)],
    advice: capAdvice('review', 'Pass values as sql`` tag parameters or execFile(cmd, [args]); move secrets to env and rotate them.',
      '{count} places splice values into SQL/shell text or hold a live-format secret.'),
  },
  {
    id: 'prod-stub', ceiling: 65, layer: 3,
    reason: 'a production bin/ ships a stub-port marker (closed-sites list, a NO-port constant, a not-wired flag)', detect: prodBinStubs,
    advice: capAdvice('manual', 'Wire the real adapter behind the port, or move the stub into a test fixture.',
      '{count} production bin/ files still ship a stub-port marker.'),
  },
  {
    id: 'skipped-test', ceiling: 74, layer: 6, reason: 'a skipped or todo test', detect: skippedTests,
    advice: capAdvice('manual', 'Make the test pass and drop `.skip` / `.todo` / `{ skip: ... }`, or delete the test.',
      '{count} test calls are skipped or todo, so their claims are unproven.'),
  },
  {
    id: 'specs-boundary', ceiling: 79, layer: 7, reason: 'a specs/ file imports implementation code (a pillars or apps folder)',
    detect: specsBoundary,
    advice: capAdvice('review', 'Make the spec talk to the system through its public contract (HTTP / CLI), not a pillars or apps import.',
      '{count} specs/ imports reach into implementation code.'),
  },
  {
    id: 'lock-integrity', ceiling: 79, layer: 7, reason: 'LOCK.sha256 missing or not verifying', detect: lockProblems,
    advice: capAdvice('review', 'Regenerate LOCK.sha256 for the listed folder (sorted `sha256  path` lines) and commit it.',
      '{count} LOCK.sha256 files are missing or do not verify.'),
  },
];

const GRADES: readonly (readonly [number, string])[] = [[97, 'A+'], [93, 'A'], [90, 'A-'], [87, 'B+'], [83, 'B'], [80, 'B-'], [70, 'C'], [60, 'D']];

export function letter(score: number): string {
  for (const [min, g] of GRADES) if (score >= min) return g;
  return 'F';
}

/**
 * A signal that throws measured nothing, so it stays out of the layer means (applicable: false), but the error is never
 * swallowed: it is kept as `toolError` on the signal and in the report, and the grade fails closed. The overall score is
 * capped at TOOL_ERROR_CEILING (an F), so a crashed check can never stand in for a clean one.
 */
export const TOOL_ERROR_CEILING = 0;
interface ToolOutcome extends Outcome { readonly toolError?: string }
interface ToolError { readonly id: string; readonly error: string }
/** The report scoreFacts returns: a GradeReport plus, only when a signal threw, the errors that failed it closed. */
export interface ScoredReport extends GradeReport { readonly toolErrors?: readonly ToolError[] }

function runSignal(s: Signal, f: Facts): ToolOutcome {
  try {
    return s.run(f);
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e);
    const value = `TOOL ERROR: signal error (${msg.slice(0, 80)}): the grade fails closed`;
    return { score: 0, value, applicable: false, count: 0, hits: [], toolError: msg.slice(0, 500) };
  }
}

function layerScores(results: readonly SignalResult[]): LayerResult[] {
  return LAYERS.map((layer) => {
    const mine = results.filter((r) => r.layer === layer);
    const app = mine.filter((r) => r.applicable);
    const score = app.length === 0 ? 100 : (app.reduce((n, r) => n + r.score, 0) * 100) / app.length;
    return { layer, name: LAYER_NAMES[layer], score: round2(score), applicable: app.length, total: mine.length };
  });
}

function capped(raw: number, caps: readonly CapResult[]): number {
  return caps.reduce((n, c) => (c.binding ? Math.min(n, c.ceiling) : n), raw);
}

function signalResult(s: Signal, o: ToolOutcome, gain: number): SignalResult & { readonly toolError?: string } {
  return {
    score: o.score, value: o.value, applicable: o.applicable, count: o.count, hits: o.hits,
    id: s.id, key: s.key, layer: s.layer, title: s.title, target: s.target, fix: s.fix, gain, precision: s.advice?.precision ?? 'high',
    ...(o.toolError === undefined ? {} : { toolError: o.toolError }),
  };
}

function capResults(f: Facts, caps: readonly CapDef[]): CapResult[] {
  return caps.map((c) => ({ c, hits: c.detect(f) })).filter((x) => x.hits.length > 0).map(({ c, hits }) => ({
    id: c.id, ceiling: c.ceiling, reason: c.reason, count: hits.length, hits: sortHits(hits).slice(0, 25),
    precision: c.advice.precision, binding: c.advice.precision === 'high',
  }));
}

function fixItems(raw: number, overall: number, caps: readonly CapResult[], results: readonly SignalResult[]): FixItem[] {
  const capFixes: FixItem[] = caps.map((c) => ({
    kind: 'cap', id: `cap:${c.id}`, title: `Lift the ${c.ceiling} ceiling: ${c.reason}`, count: c.count, hits: c.hits.slice(0, 5),
    fix: 'Remove every listed occurrence; the ceiling lifts only at zero.', gain: round2(capped(raw, caps.filter((x) => x !== c)) - overall),
  }));
  const signalFixes: FixItem[] = results.filter((r) => r.gain > 0).map((r) => ({
    kind: 'signal', id: r.id, title: `${r.title} — ${r.value}`, count: r.count, hits: r.hits.slice(0, 5), fix: r.fix, gain: r.gain,
  }));
  return [...capFixes.filter((c) => c.gain > 0), ...signalFixes].toSorted((a, b) => b.gain - a.gain || (a.id < b.id ? -1 : 1));
}

/** Score a repo's facts. `caps` defaults to the five hard ceilings; only `high`-precision ones can lower the score. A signal
 *  that throws caps the overall at TOOL_ERROR_CEILING and is listed in `toolErrors` and first in `topFixes`. */
export function scoreFacts(f: Facts, signals: readonly Signal[], caps: readonly CapDef[] = CAPS): ScoredReport {
  const outcomes = signals.map((s) => ({ s, o: runSignal(s, f) }));
  const active = LAYERS.filter((l) => outcomes.some((x) => x.s.layer === l && x.o.applicable));
  const perLayer = new Map(LAYERS.map((l) => [l, outcomes.filter((x) => x.s.layer === l && x.o.applicable).length]));
  const share = (l: LayerId): number => (perLayer.get(l) ?? 1) * Math.max(1, active.length);
  const results = outcomes.map(({ s, o }) => signalResult(s, o, o.applicable ? round2(((1 - o.score) * 100) / share(s.layer)) : 0));
  const layers = layerScores(results);
  const counted = layers.filter((l) => active.includes(l.layer));
  const raw = counted.length === 0 ? 0 : counted.reduce((n, l) => n + l.score, 0) / counted.length;
  const capList = capResults(f, caps);
  const withCaps = capped(raw, capList);
  const toolErrors: ToolError[] = results.flatMap((r) => (r.toolError === undefined ? [] : [{ id: r.id, error: r.toolError }]));
  const overall = toolErrors.length > 0 ? Math.min(withCaps, TOOL_ERROR_CEILING) : withCaps;
  const crashFixes: FixItem[] = toolErrors.map((t) => ({
    kind: 'signal', id: `tool-error:${t.id}`, title: `Signal ${t.id} threw: ${t.error.slice(0, 120)}`, count: 1, hits: [],
    fix: 'Fix the signal or the input that crashed it; a grade with an unmeasured signal fails closed.', gain: round2(withCaps - overall),
  }));
  return {
    schema: SCHEMA,
    repo: f.root.split(/[\\/]/).findLast((p) => p !== '') ?? '',
    overall: round2(overall),
    raw: round2(raw),
    grade: letter(round2(overall)),
    layers,
    caps: capList,
    topFixes: [...crashFixes, ...fixItems(raw, withCaps, capList, results)].slice(0, 10),
    signals: results,
    counts: {
      files: f.files.length, tsFiles: f.code.length, prodFiles: f.prod.length, testFiles: f.tests.length,
      prodLoc: f.prodLoc, testLoc: f.testLoc, signals: results.length, applicable: results.filter((r) => r.applicable).length,
      ...(toolErrors.length > 0 ? { toolErrors: toolErrors.length } : {}),
    },
    ...(toolErrors.length > 0 ? { toolErrors } : {}),
  };
}
