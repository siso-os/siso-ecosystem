import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { canonicalJson } from '../contract/reliability.api.ts';
import { parseTombstones, TOMBSTONE_SCHEMA } from './miner/index.ts';
import { count, list, number, object, parsed } from './categories.ts';
import type { Recipe } from './categories.ts';

export interface Observation { value: number; samples: number[]; detail: string; scope?: string; saved?: boolean; exitCode?: number }
export const tokens = (s: string): number => Math.ceil(Buffer.byteLength(s) / 4);
export class Missing extends Error {}
export function needed(root: string, p: string) {
  const path = join(root, p);
  if (existsSync(path)) return path;
  throw new Missing('missing ' + p);
}
export function record(v: unknown) {
  if (object(v)) return v;
  throw new Error('expected an object');
}
export function iterations(root: string, paths: string[]) {
  const seen = new Map<string, Record<string, unknown>>();
  for (const path of paths) {
    const text = readFileSync(needed(root, path), 'utf8');
    const rows = path === 'EVOLVE-TOMBSTONES.jsonl' ? parseTombstones(text).map(record) : text.split('\n').filter(Boolean).map(s => record(parsed(s)));
    for (const e of rows) {
      const at = e['timestamp'] ?? e['at'] ?? e['tsUtc'];
      const tombstone = e['schema'] === TOMBSTONE_SCHEMA;
      const status = tombstone ? 'reverted' : e['status'] === 'PENDING_BENCH' ? 'pending' : e['status'];
      if (typeof at !== 'string' || !/^\d{4}-\d\d-\d\dT/.test(at) || !Number.isFinite(Date.parse(at))
        || !['verified', 'reverted', 'pending'].some(v => v === status)) throw new Error('invalid iteration timestamp or status');
      const sha = e['entrySha256'], goal = e['goalId'], hypothesis = e['hypothesisId'];
      const digest = typeof sha === 'string' && /^[a-f0-9]{64}$/.test(sha);
      const experiment = typeof goal === 'string' && goal.length > 0 && typeof hypothesis === 'string' && hypothesis.length > 0;
      if ((tombstone || e['schema'] === 'siso.improvement/1') && !experiment) throw new Error('missing experiment identity');
      if (e['status'] === 'PENDING_BENCH' && !digest) throw new Error('missing Compound identity');
      const key = digest ? sha : experiment ? JSON.stringify([goal, hypothesis]) : canonicalJson(e);
      const previous = seen.get(key)?.['status'];
      if (previous && status === 'pending') continue;
      if (previous && previous !== 'pending' && previous !== status) throw new Error('conflicting iteration outcomes');
      seen.set(key, { ...e, status });
    }
  }
  return [...seen.values()];
}
export function logValue(entries: Record<string, unknown>[], metric: string, paths: string[]): Observation {
  if (metric !== 'net-delta') {
    const value = metric === 'iterations' ? entries.length : entries.filter(e => e['status'] === metric).length;
    return { value, samples: [], detail: paths.join(' + ') };
  }
  const groups = new Map<string, number[]>();
  for (const e of entries) {
    if (e['status'] === 'pending' || e['schema'] === TOMBSTONE_SCHEMA) continue;
    if (e['netDeltaPct'] === undefined) throw new Missing('completed iterations need netDeltaPct');
    const scope = JSON.stringify({ goal: e['goalId'], metric: e['metric'], unit: e['unit'] });
    const values = groups.get(scope) ?? [];
    values.push(number(e['netDeltaPct']));
    groups.set(scope, values);
  }
  const means = [...groups].map(([scope, values]) => ({ scope, value: values.reduce((a, b) => a + b) / values.length }));
  const detail = means.map(m => (m.scope === '{}' ? 'legacy' : m.scope) + ' ' + m.value + '%').join(', ');
  const first = means[0];
  if (!first || means.length > 1) throw new Missing(detail || 'no measured deltas');
  return { ...first, samples: [], detail };
}
export function fileValue(root: string, r: Extract<Recipe, { kind: 'file' }>) {
  const texts = r.paths.map(p => readFileSync(needed(root, p), 'utf8'));
  if (r.metric === 'tokens') return tokens(texts.join('\n'));
  const s = texts[0] ?? '';
  const doc = record(parsed(s));
  switch (r.metric) {
    case 'bugs': return list(doc['bugs']).length;
    case 'strikes': return list(doc['strikes']).length;
    case 'shape': return count(doc['sourceLines']);
    default: throw new Error('unsupported file metric');
  }
}
