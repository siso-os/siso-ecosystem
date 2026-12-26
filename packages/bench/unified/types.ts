// SPDX-License-Identifier: MIT
// Shared types, constants, and pure helpers for the unified `bedrock bench` orchestrator.
import { existsSync, readFileSync, statSync } from 'node:fs';
import { parseJson } from '../../contract/contract.api.ts';

export const UNIFIED_BENCH_SCHEMA = 'siso.bench-scorecard/1';
export const UNIFIED_AGENT_SCHEMA = 'siso.bench-agent/1';

export type BenchMode = 'fast' | 'full';
export type DimensionId = 'latency' | 'hygiene' | 'security' | 'scars' | 'weight' | 'web' | 'agentReadiness';
export type DimensionStatus = 'MEASURED' | 'UNMEASURED' | 'N/A';

export interface BenchHit {
  readonly file: string;
  readonly line: number;
  readonly detail: string;
}

export interface PartnerMetric {
  readonly name: string;
  readonly value: string;
  readonly ok: boolean;
  readonly detail: string;
}

export interface DimensionFinding {
  readonly id: string;
  readonly severity: 'critical' | 'high' | 'medium' | 'low';
  readonly message: string;
  readonly fix: string;
  readonly count: number;
  readonly penalty: number;
  readonly samples: readonly BenchHit[];
}

export interface DimensionScore {
  readonly id: DimensionId;
  readonly label: string;
  readonly status: DimensionStatus;
  readonly score: number | null;
  readonly summary: string;
  readonly partner: PartnerMetric;
  readonly findings: readonly DimensionFinding[];
  readonly metrics: Readonly<Record<string, number | string | boolean>>;
}

export interface CeilingHit {
  readonly id: string;
  readonly ceiling: number;
  readonly dimension: DimensionId;
  readonly reason: string;
  readonly fix: string;
  readonly count: number;
  readonly binding: boolean;
  readonly samples: readonly BenchHit[];
}

export interface AgentFixItem {
  readonly rank: number;
  readonly id: string;
  readonly dimension: DimensionId;
  readonly kind: 'ceiling' | 'finding' | 'signal';
  readonly title: string;
  readonly why: string;
  readonly exactFix: string;
  readonly ceiling: number | null;
  readonly pointsGain: number;
  readonly editCount: number;
  readonly pointsPerEdit: number;
  readonly samples: readonly BenchHit[];
}

export interface ShieldsBadge {
  readonly schemaVersion: 1;
  readonly label: string;
  readonly message: string;
  readonly color: string;
}

export interface BenchBadges {
  readonly score: ShieldsBadge;
  readonly grade: ShieldsBadge;
}

export interface UnifiedBenchScorecard {
  readonly schema: typeof UNIFIED_BENCH_SCHEMA;
  readonly generatedAt: string;
  readonly target: {
    readonly name: string;
    readonly path: string;
    readonly files: number;
    readonly tsFiles: number;
    readonly testFiles: number;
  };
  readonly mode: BenchMode;
  readonly elapsedMs: number;
  readonly rawOverall: number;
  readonly overall: number;
  readonly grade: string;
  readonly ceilings: readonly CeilingHit[];
  readonly dimensions: readonly DimensionScore[];
  readonly agentPunchList: readonly AgentFixItem[];
  readonly badges: BenchBadges;
}

export interface UnifiedBenchOptions {
  readonly mode?: BenchMode;
  readonly displayTarget?: string;
}

export interface UnifiedBenchArgs {
  readonly dir: string;
  readonly mode: BenchMode;
  readonly json: boolean;
  readonly agent: boolean;
  readonly minScore: number | null;
  readonly emitBadges: string | null;
  readonly top: number;
  readonly help: boolean;
}

export const MAX_LOCK_BYTES = 32 * 1024 * 1024;
export const JS_TEST_RE = /\.(?:test|spec)\.[cm]?jsx?$|(?:^|\/)(?:__tests__|tests?|e2e)\/.*\.[cm]?jsx?$/;
export const ANY_TEST_RE = new RegExp(
  [
    String.raw`\.(?:test|spec)\.[cm]?[jt]sx?$`,
    String.raw`(?:^|\/)test_[^/]+\.py$`,
    String.raw`_test\.(?:py|go)$`,
    String.raw`(?:^|\/)(?:__tests__|tests?|e2e)\/[^/]+\.[cm]?[jt]sx?$`,
  ].join('|'),
);
export const SECRET_SKIP_FILES = /(?:^|\/)(?:package-lock\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?)$|\.sha256$/i;

export function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

export function clamp100(n: number): number {
  return n < 0 ? 0 : n > 100 ? 100 : round2(n);
}

export function lineAtOffset(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i++) {
    if (text.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

export function safeParseJson(
  raw: string,
): { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly error: string } {
  try {
    return { ok: true, value: parseJson(raw) };
  } catch (err: unknown) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export function safeReadUtf8(path: string, maxBytes: number): string | null {
  if (!existsSync(path)) return null;
  const st = statSync(path);
  if (!st.isFile() || st.size > maxBytes) return null;
  return readFileSync(path, 'utf8');
}
