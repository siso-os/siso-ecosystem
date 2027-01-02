// Skill and prose ablation (pstack /no-prose): prose earns its tokens only if a richer arm beats the minimal arm on the same cases.
// Three arms (full, domain, minimal), >= 3 cases, >= 3 replicates per case and arm, and a prune rule fixed BEFORE the run:
//   an arm is kept over `minimal` only if pass rate >= minimal + minLift AND it regresses no case that `minimal` always passes.
//   Among qualifying arms the cheaper (fewer mean tokens) wins. If none qualify the prose is deleted to the minimal arm, not reworded.
import { jsonOrLines } from './json-lines.ts';

const ARMS = ['full', 'domain', 'minimal'] as const;
export type Arm = (typeof ARMS)[number];
const RULE = { minCases: 3, minReplicates: 3, minLift: 0.1 } as const;

export interface Run { caseId: string; arm: Arm; replicate: number; passed: boolean; tokens: number }

export function parseRuns(text: string): Run[] {
  const t = text.trim();
  if (!t) throw new Error('results are empty');
  const j: unknown = jsonOrLines(t);
  const arr = (Array.isArray(j) ? j : (j as { results?: unknown }).results) as Record<string, unknown>[] | undefined;
  if (!Array.isArray(arr)) throw new Error('results must be an array or { results: [...] }');
  return arr.map((r, i) => {
    if (typeof r['caseId'] !== 'string') throw new Error(`result ${i + 1}: caseId must be a string`);
    if (!ARMS.includes(r['arm'] as Arm)) throw new Error(`result ${i + 1}: arm must be one of ${ARMS.join(', ')}`);
    if (!Number.isInteger(r['replicate'])) throw new Error(`result ${i + 1}: replicate must be an integer`);
    if (typeof r['passed'] !== 'boolean') throw new Error(`result ${i + 1}: passed must be boolean`);
    if (typeof r['tokens'] !== 'number' || !Number.isFinite(r['tokens']) || r['tokens'] < 0) {
      throw new Error(`result ${i + 1}: tokens must be a non-negative number`);
    }
    return { caseId: r['caseId'], arm: r['arm'] as Arm, replicate: r['replicate'] as number, passed: r['passed'], tokens: r['tokens'] };
  });
}

const r4 = (x: number | null): number | null => (x === null ? null : Math.round(x * 10000) / 10000);
const mean = (a: readonly number[]): number | null => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : null);

export interface ArmStats { runs: number; passRate: number | null; meanTokens: number | null }
export interface Ablation {
  accepted: boolean; reasons: string[]; cases: number; arms: Record<Arm, ArmStats>;
  decision: 'keep-full' | 'keep-domain' | 'delete-to-minimal' | 'invalid';
  lift: Record<'full' | 'domain', number | null>; regressions: Record<'full' | 'domain', string[]>;
}

export function ablate(runs: readonly Run[]): Ablation {
  const reasons: string[] = [];
  const cases = [...new Set(runs.map((r) => r.caseId))].toSorted();
  if (cases.length < RULE.minCases) reasons.push(`only ${cases.length} case(s); need >= ${RULE.minCases}`);
  const key = (c: string, a: Arm): Run[] => runs.filter((r) => r.caseId === c && r.arm === a);
  const incomplete: string[] = [];
  for (const c of cases) for (const a of ARMS) {
    const reps = key(c, a);
    if (reps.length < RULE.minReplicates) incomplete.push(`${c}/${a} (${reps.length})`);
    if (new Set(reps.map((r) => r.replicate)).size !== reps.length) reasons.push(`${c}/${a} repeats a replicate number: runs are not independent`);
  }
  if (incomplete.length) reasons.push(`need >= ${RULE.minReplicates} replicates in every case and arm; short: ${incomplete.join(', ')}`);
  const stats = (a: Arm): ArmStats => {
    const rs = runs.filter((r) => r.arm === a);
    return { runs: rs.length, passRate: r4(mean(rs.map((r) => (r.passed ? 1 : 0)))), meanTokens: r4(mean(rs.map((r) => r.tokens))) };
  };
  const arms = { full: stats('full'), domain: stats('domain'), minimal: stats('minimal') };
  const lift = {
    full: arms.full.passRate !== null && arms.minimal.passRate !== null ? r4(arms.full.passRate - arms.minimal.passRate) : null,
    domain: arms.domain.passRate !== null && arms.minimal.passRate !== null ? r4(arms.domain.passRate - arms.minimal.passRate) : null,
  };
  const regressions: Record<'full' | 'domain', string[]> = { full: [], domain: [] };
  for (const a of ['full', 'domain'] as const) for (const c of cases) {
    const min = key(c, 'minimal');
    if (min.length && min.every((r) => r.passed) && key(c, a).some((r) => !r.passed)) regressions[a].push(c);
  }
  if (reasons.length) return { accepted: false, reasons, cases: cases.length, arms, decision: 'invalid', lift, regressions };
  const qualifies = (a: 'full' | 'domain'): boolean => (lift[a] ?? -1) >= RULE.minLift && regressions[a].length === 0;
  const ok = (['domain', 'full'] as const).filter(qualifies).toSorted((x, y) => (arms[x].meanTokens ?? 0) - (arms[y].meanTokens ?? 0));
  const best = ok[0];
  if (!best) {
    const regNote = regressions.full.length + regressions.domain.length
      ? `; regressions ${[...regressions.full, ...regressions.domain].join(', ')}` : '';
    reasons.push(
      `no arm beats minimal by >= ${RULE.minLift} without regressing a case `
      + `(lift full ${lift.full}, domain ${lift.domain}${regNote}): delete the prose to the minimal arm, do not reword it`,
    );
    return { accepted: false, reasons, cases: cases.length, arms, decision: 'delete-to-minimal', lift, regressions };
  }
  return { accepted: true, reasons, cases: cases.length, arms, decision: best === 'full' ? 'keep-full' : 'keep-domain', lift, regressions };
}
