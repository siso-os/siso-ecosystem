import { lexJs } from '../scan/index.ts';
import type { Closure, Graph } from './graph.ts';

export const VOLATILITY_CLASSES = [
  'clock', 'git-history', 'branch-ref', 'untracked', 'sudo', 'partial-selection', 'network', 'cross-unit-write', 'opaque-env', 'subprocess',
] as const;
export type VolatilityClass = (typeof VOLATILITY_CLASSES)[number];

export interface CacheabilityAssessment { readonly cacheable: boolean; readonly blockedBy: readonly VolatilityClass[] }
/** S12-005: name what cannot be keyed so volatile units never masquerade as cached greens. */
export function assessCacheability(volatile: readonly VolatilityClass[], allowNetwork = false): CacheabilityAssessment {
  const blockedBy = volatile.filter((v) => !(allowNetwork && v === 'network'));
  return { cacheable: blockedBy.length === 0, blockedBy };
}

const TRACE_PROVABLE: ReadonlySet<VolatilityClass> = new Set(['network', 'cross-unit-write', 'opaque-env', 'untracked']);
const HARD = new Set(VOLATILITY_CLASSES.filter(v => !TRACE_PROVABLE.has(v)));

export function traceShareable(volatile: readonly VolatilityClass[], effects: { writes: string[]; machines: string[]; complete: boolean },
  envKeys: readonly string[] | undefined): boolean {
  return effects.complete && effects.writes.length === 0 && effects.machines.length === 0 && envKeys !== undefined
    && !volatile.some(v => HARD.has(v));
}

const RULES: readonly [VolatilityClass, RegExp][] = [
  ['clock', /\b(?:Date\s*\.\s*now|expiresAt|expiry|todayUtc|Temporal\.Now|performance\.now|process\.hrtime)\b|\bDate\s*\(/],
  ['git-history', /\.git\b|\bgit\s+(?:log|show|diff|rev-list)\b/],
  ['branch-ref', /\b(?:GITHUB_REF|GITHUB_HEAD_REF|GITHUB_SHA)\b/],
  ['sudo', /\bsudo\b/],
  ['network', /\bfetch\s*\(/],
  ['cross-unit-write', /\b(?:writeFile|appendFile|rename|unlink|mkdir|rm|createWriteStream)(?:Sync)?\s*\(/],
];

const fileVolatilityMemo = new WeakMap<Graph, Map<string, readonly VolatilityClass[]>>();
function volatilityForFile(graph: Graph, f: string): readonly VolatilityClass[] {
  let byFile = fileVolatilityMemo.get(graph);
  if (!byFile) { byFile = new Map(); fileVolatilityMemo.set(graph, byFile); }
  let hit = byFile.get(f);
  if (!hit) {
    const text = graph.text(f);
    const { code, literals } = graph.lex ? graph.lex(f) : lexJs(text, /[jt]sx$/.test(f));
    const found = new Set<VolatilityClass>();
    for (const [name, rule] of RULES) if (rule.test(code)) found.add(name);
    // Only literal arguments at executable sinks carry command or module semantics.
    for (let i = 0; i < literals.length; i += 2) {
      const start = literals[i] ?? 0, value = text.slice(start, literals[i + 1]);
      const before = code.slice(Math.max(0, start - 80), start - 1);
      if (/\b(?:run|exec(?:File)?(?:Sync)?|spawn(?:Sync)?)\s*\(\s*$/.test(before)) {
        if (/^sudo(?:\s|$)/.test(value)) found.add('sudo');
        if (/^git(?:\s|$)/.test(value)) found.add('git-history');
      }
      if (/\b(?:from|import|require)\s*\(?\s*$/.test(before) && /^(?:node:)?(?:https?|net|dns|tls|dgram|http2)$/.test(value)) found.add('network');
    }
    hit = [...found];
    byFile.set(f, hit);
  }
  return hit;
}

export function closureVolatility(graph: Graph, closure: Closure): VolatilityClass[] {
  const blocked = new Set<VolatilityClass>();
  if (closure.envOpaque) blocked.add('opaque-env');
  if (closure.spawns) blocked.add('subprocess');
  if (closure.unresolved.length) blocked.add('untracked');
  for (const f of closure.reachable) {
    for (const v of volatilityForFile(graph, f)) blocked.add(v);
  }
  return [...blocked];
}
