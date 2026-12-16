// The finding shape gates-v2 shares with bedrock's v1 engine (packages/gates/types.ts), and the trust tier computed
// from it. v1's tier.ts can call one hard finding T3 (mutant A1); this one cannot: T3 means no finding at all.
import { isRecord } from '../../contract/contract.api.ts';
export type Severity = 'error' | 'warn';
export interface Finding {
  readonly gate: string;
  readonly rule: string;
  readonly file: string;
  readonly line: number;
  readonly message: string;
  readonly fix: string;
  readonly see: string;
  readonly severity: Severity;
  readonly kind: 'rewrite' | 'safety';
}
export type Tier = 'T0' | 'T1' | 'T2' | 'T3';
export interface TierResult { readonly tier: Tier; readonly hard: number; readonly soft: number; readonly reason: string }
const LIMITS = { t2MaxSoft: 5, t1MaxHard: 3, t1MaxSoft: 20 } as const;
export function tierOf(findings: readonly Finding[]): TierResult {
  const hard = findings.filter((f) => f.severity === 'error').length;
  const soft = findings.length - hard;
  if (hard === 0 && soft === 0) return { tier: 'T3', hard, soft, reason: 'every gate clean' };
  if (hard === 0 && soft <= LIMITS.t2MaxSoft) return { tier: 'T2', hard, soft, reason: `no hard finding, ${soft} soft` };
  if (hard <= LIMITS.t1MaxHard && soft <= LIMITS.t1MaxSoft) return { tier: 'T1', hard, soft, reason: `${hard} hard, ${soft} soft` };
  return { tier: 'T0', hard, soft, reason: `${hard} hard, ${soft} soft` };
}
/** A v1 finding read back from bedrock's engine, checked field by field (no cast). */
export function asFinding(v: unknown): Finding | null {
  if (!isRecord(v)) return null;
  const { gate, rule, file, line, message, fix, see, severity, kind } = v;
  if (typeof gate !== 'string' || typeof rule !== 'string' || typeof file !== 'string' || typeof line !== 'number' || typeof message !== 'string') return null;
  return {
    gate, rule, file, line, message,
    fix: typeof fix === 'string' ? fix : '',
    see: typeof see === 'string' ? see : '',
    severity: severity === 'warn' ? 'warn' : 'error',
    kind: kind === 'rewrite' ? 'rewrite' : 'safety',
  };
}
export const formatFinding = (f: Finding): string => `${f.file}:${f.line}  ${f.severity === 'error' ? 'error' : 'warn '}  ${f.rule}  ${f.message}\n    Fix: ${f.fix}\n    See: ${f.see}`;
