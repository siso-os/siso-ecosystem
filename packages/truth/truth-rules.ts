// truth-rules: portable truth-gate & anti-theater mutation primitives (WH-03, WF-06, WB-11/12; MIT).
//   1 negatedRefusal     assert.doesNotMatch / assert.ok(!x.includes(...)) is never a positive refusal proof.
//   2 judgeAnswer        502/503 counts as provider-airgapped only when the adapter provably dialed or hit the fence.
//   3 probeAgrees        bare ops probes (/health, /ready) may differ only by a { data, meta } envelope.
//   4 evaluateMutantRun  fail-closed mutation oracle: 100% kills on baseline-green invariants; baseline-red never kills.

export type TruthAnswerKind =
  | 'ok'
  | 'unreached'
  | 'provider-airgapped'
  | 'not-wired'
  | 'unexpected-503'
  | 'unmapped-500'
  | 'grant-denied';

const NEGATED_DOES_NOT_MATCH = /^\s*assert\.doesNotMatch\(\s*[\w$.]+\s*,\s*\/([^/\n]+)\/[a-z]*\s*[,)]/;
const NEGATED_NOT_INCLUDES = /^\s*assert\.ok\(\s*!\s*[\w$.]+\.includes\(\s*(['"`])([^'"`\n]+)\1\s*\)\s*[,)]/;
const COMPOUND_OP = /&&|\|\||\?/;

/** Returns true when `line` only asserts that `refusal` did NOT occur (never a positive refusal proof). */
export function negatedRefusal(line: string, refusal: RegExp): boolean {
  if (COMPOUND_OP.test(line.replace(/\/[^/\n]*\//g, ''))) return false;
  const dm = NEGATED_DOES_NOT_MATCH.exec(line);
  const ni = dm === null ? NEGATED_NOT_INCLUDES.exec(line) : null;
  const match = dm ?? ni;
  if (match === null) return false;
  const inner = dm !== null ? (dm[1] ?? '') : (ni?.[2] ?? '');
  if (!refusal.test(inner)) return false;
  const rest = line.slice(0, match.index) + line.slice(match.index + match[0].length);
  return !refusal.test(rest);
}

/** Classifies a wire answer so an un-wired 503 stub can never masquerade as provider-airgapped. */
export function judgeAnswer(
  status: number,
  code: string,
  log: string,
  dialed: number,
  fenceLine: string,
): TruthAnswerKind {
  if (/\b42501\b|permission denied for/i.test(log)) return 'grant-denied';
  const hitFence = fenceLine !== '' && log.split('\n').some((l) => l.startsWith(fenceLine));
  if ((status === 502 || status === 503) && (dialed > 0 || hitFence)) return 'provider-airgapped';
  if (status === 503) {
    return /UNAVAILABLE|UNCONFIGURED|NOT_WIRED|NOT_CONFIGURED|DISABLED/.test(code) ? 'not-wired' : 'unexpected-503';
  }
  if (status >= 500) return 'unmapped-500';
  return status >= 400 ? 'unreached' : 'ok';
}

const asRecord = (v: unknown): Record<string, unknown> | null =>
  typeof v === 'object' && v !== null && !Array.isArray(v) ? Object.fromEntries(Object.entries(v)) : null;

const DEFAULT_PROBES: ReadonlySet<string> = new Set(['/health', '/ready']);

/** Allows bare ops probes to differ only by a `{ data, meta }` envelope; never applies to `/api/*` routes. */
export function probeAgrees(
  path: string,
  a: { readonly status: number; readonly shape: unknown },
  b: { readonly status: number; readonly shape: unknown },
  probes: ReadonlySet<string> = DEFAULT_PROBES,
): boolean {
  if (!probes.has(path) || a.status !== b.status || a.status >= 400) return false;
  const v2 = asRecord(a.shape);
  const v3 = asRecord(asRecord(b.shape)?.['data'] ?? null);
  if (v2 === null || v3 === null || Object.keys(v2).length === 0) return false;
  return Object.entries(v2).every(([k, t]) => JSON.stringify(v3[k]) === JSON.stringify(t));
}

export interface MutantOutcome {
  readonly id: string;
  readonly invariant: string;
  readonly baselineGreen: boolean;
  readonly killedOnBaselineGreen: boolean;
  readonly canaryKilled?: boolean;
}

export interface MutantGateReport {
  readonly ok: boolean;
  readonly killRatePct: number;
  readonly killed: number;
  readonly total: number;
  readonly findings: readonly string[];
}

/** Fail-closed anti-theater mutant oracle (WF-06 / WB-11 / WB-12): baseline-red never certifies a kill. */
export function evaluateMutantRun(
  outcomes: readonly MutantOutcome[],
  requiredInvariants: readonly string[] = [],
  floorPct = 100,
): MutantGateReport {
  const findings: string[] = [];
  if (outcomes.length === 0) {
    return { ok: false, killRatePct: 0, killed: 0, total: 0, findings: ['no mutants evaluated'] };
  }
  let killed = 0;
  const covered = new Set<string>();
  for (const m of outcomes) {
    if (!m.baselineGreen) {
      findings.push(`${m.id} (${m.invariant}): baseline-red test cannot certify a kill`);
      continue;
    }
    covered.add(m.invariant);
    if (m.killedOnBaselineGreen) {
      killed += 1;
    } else {
      const kind = m.canaryKilled === true ? 'THEATER (reached, unchecked)'
        : m.canaryKilled === false ? 'DEAD-SITE (never reached)' : 'SURVIVED';
      findings.push(`${m.id} (${m.invariant}): ${kind}`);
    }
  }
  for (const inv of requiredInvariants) {
    if (!covered.has(inv)) findings.push(`invariant ${inv}: no baseline-green guard`);
  }
  const killRatePct = Math.round((killed / outcomes.length) * 10_000) / 100;
  if (killRatePct < floorPct) {
    findings.push(`kill rate ${killRatePct}% is below floor ${floorPct}%`);
  }
  return { ok: findings.length === 0, killRatePct, killed, total: outcomes.length, findings };
}
