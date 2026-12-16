// Multiplier #2: Executable-Reward Skill/Prompt Tournament Gate & RLVR Trace Emitter.
import { evaluateEvolutionCandidate } from "./deflate.ts";

export const RLVR_TRACE_SCHEMA = "siso.evolve.rlvr-trace/1" as const;
export const TOURNAMENT_REPORT_SCHEMA = "siso.evolve.skill-tournament/1" as const;
export const DEFAULT_GEPA_BAR = { minPassRateGainPp: 3.0, maxCanaryMisses: 0, maxMedianTokenRegressionPct: 0 } as const;

export type TournamentVerdict = "KEEP" | "REVERT" | "INVALID";
export interface SkillVariant {
  id: string;
  content: string;
  diffSummary?: string;
}
export interface TournamentTask {
  id: string;
  description: string;
}
export interface CanaryCase {
  id: string;
  description: string;
  plantedFailure: string;
}
export interface TournamentRunner {
  runTask: (v: SkillVariant, t: TournamentTask) => { passed: boolean; tokens: number; detail?: string };
  runCanary: (v: SkillVariant, c: CanaryCase) => { caught: boolean; tokens: number; detail?: string };
}
export interface SkillTournamentOptions {
  nowIso: string;
  minPassRateGainPp?: number;
  maxCanaryMisses?: number;
  maxMedianTokenRegressionPct?: number;
  maxBytes?: number;
  requireDeflate?: boolean;
}
export interface VariantScorecard {
  variantId: string;
  verdict: TournamentVerdict;
  reasons: readonly string[];
  passedTasks: number;
  totalTasks: number;
  passRatePct: number;
  passRateGainPp: number;
  canaryCaught: number;
  canaryMisses: number;
  totalCanaries: number;
  medianTokens: number;
  medianTokenRegressionPct: number;
  bytes: number;
  byteDelta: number;
  deflateCompliant: boolean;
}
export interface RlvrTraceRecord {
  schema: typeof RLVR_TRACE_SCHEMA;
  variantId: string;
  taskId: string;
  passed: boolean;
  tokens: number;
  reward: number;
  diffSummary: string;
}
export interface SkillTournamentReport {
  schema: typeof TOURNAMENT_REPORT_SCHEMA;
  evaluatedAt: string;
  verdict: TournamentVerdict;
  winnerId: string | null;
  reasons: readonly string[];
  baseline: VariantScorecard;
  candidates: readonly VariantScorecard[];
  traces: readonly RlvrTraceRecord[];
  rlvrJsonl: string;
}

const r4 = (n: number): number => Math.round(n * 10_000) / 10_000;
const okTok = (t: number): boolean => typeof t === "number" && Number.isFinite(t) && t >= 0;
const med = (vs: readonly number[]): number => {
  const s = vs.toSorted((a, b) => a - b),
    m = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? (s[m] ?? Number.NaN) : ((s[m - 1] ?? Number.NaN) + (s[m] ?? Number.NaN)) / 2;
};
const rewardOf = (ok: boolean, tok: number, bMed: number, miss: number): number =>
  miss > 0 ? -1 : !ok ? 0 : bMed > 0 && tok > bMed ? r4(Math.max(0.1, 1 - Math.min(0.9, (tok - bMed) / bMed))) : 1;

export const formatRlvrTracesJsonl = (traces: readonly RlvrTraceRecord[]): string =>
  traces.length === 0 ? "" : `${traces.map((t) => JSON.stringify(t)).join("\n")}\n`;

const badCard = (v: SkillVariant, reason: string, nT: number, nC: number): VariantScorecard => ({
  variantId: v.id,
  verdict: "INVALID",
  reasons: [reason],
  passedTasks: 0,
  totalTasks: nT,
  passRatePct: 0,
  passRateGainPp: 0,
  canaryCaught: 0,
  canaryMisses: nC,
  totalCanaries: nC,
  medianTokens: 0,
  medianTokenRegressionPct: 0,
  bytes: Buffer.byteLength(v.content, "utf8"),
  byteDelta: 0,
  deflateCompliant: false,
});

function runVariant(
  v: SkillVariant,
  tasks: readonly TournamentTask[],
  canaries: readonly CanaryCase[],
  runner: TournamentRunner,
) {
  const bytes = Buffer.byteLength(v.content, "utf8"),
    taskResults: { taskId: string; passed: boolean; tokens: number }[] = [],
    toks: number[] = [];
  let passedTasks = 0,
    canaryCaught = 0;
  for (const t of tasks) {
    const r = runner.runTask(v, t);
    if (!okTok(r.tokens)) return { ok: false as const, err: `bad tokens ${t.id}` };
    if (r.passed) passedTasks += 1;
    toks.push(r.tokens);
    taskResults.push({ taskId: t.id, passed: r.passed, tokens: r.tokens });
  }
  for (const c of canaries) {
    const r = runner.runCanary(v, c);
    if (!okTok(r.tokens)) return { ok: false as const, err: `bad tokens ${c.id}` };
    if (r.caught) canaryCaught += 1;
  }
  return {
    ok: true as const,
    passedTasks,
    passRatePct: r4((passedTasks / tasks.length) * 100),
    canaryCaught,
    canaryMisses: canaries.length - canaryCaught,
    medianTokens: r4(med(toks)),
    bytes,
    taskResults,
  };
}

export function evaluateSkillTournament(
  baseline: SkillVariant,
  candidates: readonly SkillVariant[],
  tasks: readonly TournamentTask[],
  canaries: readonly CanaryCase[],
  runner: TournamentRunner,
  opt: SkillTournamentOptions,
): SkillTournamentReport {
  const minGain = opt.minPassRateGainPp ?? DEFAULT_GEPA_BAR.minPassRateGainPp,
    maxMiss = opt.maxCanaryMisses ?? DEFAULT_GEPA_BAR.maxCanaryMisses;
  const maxReg = opt.maxMedianTokenRegressionPct ?? DEFAULT_GEPA_BAR.maxMedianTokenRegressionPct,
    maxB = opt.maxBytes,
    reqDef = opt.requireDeflate ?? false;
  const fail = (reason: string): SkillTournamentReport => ({
    schema: TOURNAMENT_REPORT_SCHEMA,
    evaluatedAt: opt.nowIso,
    verdict: "INVALID",
    winnerId: null,
    reasons: [reason],
    baseline: badCard(baseline, reason, tasks.length, canaries.length),
    candidates: candidates.map((c) => badCard(c, reason, tasks.length, canaries.length)),
    traces: [],
    rlvrJsonl: "",
  });
  if (!tasks.length || !canaries.length || !candidates.length) return fail("INVALID_SUITE");
  if (maxB !== undefined && (!Number.isInteger(maxB) || maxB < 1)) return fail("INVALID_CONFIG");
  const seen = new Set<string>([baseline.id]);
  for (const c of candidates) {
    if (!c.id.trim() || seen.has(c.id)) return fail(`INVALID_VARIANTS: ${c.id}`);
    seen.add(c.id);
  }

  const base = runVariant(baseline, tasks, canaries, runner);
  if (!base.ok) return fail(`INVALID_BASELINE: ${base.err}`);
  const baseCard: VariantScorecard = {
    variantId: baseline.id,
    verdict: "KEEP",
    reasons: ["baseline"],
    passedTasks: base.passedTasks,
    totalTasks: tasks.length,
    passRatePct: base.passRatePct,
    passRateGainPp: 0,
    canaryCaught: base.canaryCaught,
    canaryMisses: base.canaryMisses,
    totalCanaries: canaries.length,
    medianTokens: base.medianTokens,
    medianTokenRegressionPct: 0,
    bytes: base.bytes,
    byteDelta: 0,
    deflateCompliant: maxB === undefined || base.bytes <= maxB,
  };
  const traces: RlvrTraceRecord[] = base.taskResults.map((tr) => ({
    schema: RLVR_TRACE_SCHEMA,
    variantId: baseline.id,
    taskId: tr.taskId,
    passed: tr.passed,
    tokens: tr.tokens,
    reward: rewardOf(tr.passed, tr.tokens, base.medianTokens, base.canaryMisses),
    diffSummary: baseline.diffSummary ?? "baseline",
  }));
  const cards: VariantScorecard[] = [];

  for (const cand of candidates) {
    const raw = runVariant(cand, tasks, canaries, runner);
    if (!raw.ok) {
      cards.push(badCard(cand, `INVALID_CANDIDATE: ${raw.err}`, tasks.length, canaries.length));
      continue;
    }
    const gainPp = r4(raw.passRatePct - base.passRatePct),
      byteDelta = raw.bytes - base.bytes;
    const tokReg =
      base.medianTokens > 0
        ? r4(((raw.medianTokens - base.medianTokens) / base.medianTokens) * 100)
        : raw.medianTokens > 0
          ? 100
          : 0;
    const inBytes = maxB === undefined || raw.bytes <= maxB;
    const def = evaluateEvolutionCandidate(
      {
        id: baseline.id,
        passRate: base.passRatePct / 100,
        mutantKills: base.canaryCaught,
        lines: base.bytes,
        latencyMs: base.medianTokens,
      },
      {
        id: cand.id,
        passRate: raw.passRatePct / 100,
        mutantKills: raw.canaryCaught,
        lines: raw.bytes,
        latencyMs: raw.medianTokens,
      },
    );
    const reasons: string[] = [];
    if (raw.canaryMisses > maxMiss) reasons.push(`CANARY_MISS: ${raw.canaryMisses}/${canaries.length}`);
    if (gainPp < minGain) reasons.push(`GAIN_BELOW_BAR: ${gainPp}pp<${minGain}pp`);
    if (tokReg > maxReg) reasons.push(`TOKEN_REGRESSION: ${tokReg}%>${maxReg}%`);
    if (!inBytes && maxB !== undefined) reasons.push(`BYTE_BUDGET_EXCEEDED: ${raw.bytes}>${maxB}`);
    if (reqDef && !def.admitted) reasons.push(`DEFLATE_REJECTED: ${def.reason}`);
    const verdict: TournamentVerdict = reasons.length === 0 ? "KEEP" : "REVERT";
    if (verdict === "KEEP") reasons.push(`GEPA_PROMOTE: +${gainPp}pp`);
    cards.push({
      variantId: cand.id,
      verdict,
      reasons,
      passedTasks: raw.passedTasks,
      totalTasks: tasks.length,
      passRatePct: raw.passRatePct,
      passRateGainPp: gainPp,
      canaryCaught: raw.canaryCaught,
      canaryMisses: raw.canaryMisses,
      totalCanaries: canaries.length,
      medianTokens: raw.medianTokens,
      medianTokenRegressionPct: tokReg,
      bytes: raw.bytes,
      byteDelta,
      deflateCompliant: inBytes && (!reqDef || def.admitted),
    });
    const diff = cand.diffSummary ?? `deltaBytes=${byteDelta}`;
    for (const tr of raw.taskResults)
      traces.push({
        schema: RLVR_TRACE_SCHEMA,
        variantId: cand.id,
        taskId: tr.taskId,
        passed: tr.passed,
        tokens: tr.tokens,
        reward: rewardOf(tr.passed, tr.tokens, base.medianTokens, raw.canaryMisses),
        diffSummary: diff,
      });
  }
  const winner =
    cards
      .filter((c) => c.verdict === "KEEP")
      .toSorted(
        (a, b) =>
          b.passRateGainPp - a.passRateGainPp ||
          a.medianTokens - b.medianTokens ||
          a.bytes - b.bytes ||
          (a.variantId < b.variantId ? -1 : 1),
      )[0] ?? null;
  const allInvalid = cards.every((c) => c.verdict === "INVALID");
  return {
    schema: TOURNAMENT_REPORT_SCHEMA,
    evaluatedAt: opt.nowIso,
    verdict: allInvalid ? "INVALID" : winner ? "KEEP" : "REVERT",
    winnerId: winner?.variantId ?? null,
    reasons: winner ? [`selected ${winner.variantId}`] : allInvalid ? ["all invalid"] : ["no winner"],
    baseline: baseCard,
    candidates: cards,
    traces,
    rlvrJsonl: formatRlvrTracesJsonl(traces),
  };
}
