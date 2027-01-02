// Lean falsifier runner: three checks that read only the registry and the tree. Exit codes follow the doctrine:
// 0 survives, 1 FALSIFIED, 2 unmeasurable (never reported as 0).
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { field, isRecord, parseJson } from '../../../contract/contract.api.ts';
import { detectConflicts } from './conflicts.ts';
import { loadRegistry } from './registry.ts';

export type FalsifierCode = 0 | 1 | 2;
export interface FalsifierResult { id: string; code: FalsifierCode; detail: string }
export interface Env { registryDir: string; gqDir: string; today: string }

export const CANARY = { rows: 16, bytes: 20_480 } as const;
// Only a closed, canary-sized set of MGQ candidates may sit beside the active registry (the full bank lives in the private overlay).
function candidatePack(dir: string): boolean {
  const files = readdirSync(dir, { withFileTypes: true });
  if (files.length !== 3 || !files.every(f => f.isFile() && ['README.md', 'context.json', 'moonshot-questions.jsonl'].includes(f.name))) return false;
  try {
    const raw = readFileSync(join(dir, 'context.json'), 'utf8'), bank = readFileSync(join(dir, 'moonshot-questions.jsonl'), 'utf8');
    const context = parseJson(raw), rows = bank.trim().split('\n');
    if (!isRecord(context) || rows.length > CANARY.rows || Buffer.byteLength(raw + bank) > CANARY.bytes) return false;
    const ids = new Set(rows.map(line => field(parseJson(line), 'id')));
    return ids.size === rows.length && ids.size === Object.keys(context).length &&
      Object.keys(context).every(id => /^MGQ-\d{3}$/.test(id) && ids.has(id));
  } catch {
    return false;
  }
}
const FALSIFIERS: Record<string, (env: Env) => FalsifierResult> = {
  /** One ID, one meaning. */
  'gq-id-conflict'(env) {
    const reg = loadRegistry(env.registryDir);
    if (reg.missing || reg.errors.length) return { id: 'gq-id-conflict', code: 2, detail: reg.errors.join('; ') };
    const { conflicts } = detectConflicts(reg.records);
    return conflicts.length
      ? { id: 'gq-id-conflict', code: 1, detail: conflicts.map((c) => c.detail).join('; ') }
      : { id: 'gq-id-conflict', code: 0, detail: `${reg.records.length} ids, no conflict` };
  },
  /** GQ-006: a review date that has passed means the question was never re-measured. */
  'gq-006-stale-review'(env) {
    const reg = loadRegistry(env.registryDir);
    if (reg.missing || reg.errors.length) return { id: 'gq-006-stale-review', code: 2, detail: reg.errors.join('; ') };
    if (!/^\d{4}-\d{2}-\d{2}$/.test(env.today)) return { id: 'gq-006-stale-review', code: 2, detail: `today "${env.today}" is not YYYY-MM-DD` };
    const undated = reg.records.filter((r) => !r.reviewDueAt).map((r) => r.id);
    if (undated.length) return { id: 'gq-006-stale-review', code: 2, detail: `no review_due_at on ${undated.join(', ')}: cannot measure staleness` };
    const stale = reg.records.filter((r) => (r.reviewDueAt ?? '') < env.today).map((r) => `${r.id} (due ${r.reviewDueAt})`);
    return stale.length
      ? { id: 'gq-006-stale-review', code: 1, detail: `overdue: ${stale.join(', ')}` }
      : { id: 'gq-006-stale-review', code: 0, detail: 'every review date is in the future' };
  },
  /** GQ-009: the registry directory is the only registry. */
  'gq-009-single-registry'(env) {
    if (!existsSync(env.gqDir)) return { id: 'gq-009-single-registry', code: 2, detail: `${env.gqDir} not found` };
    const extra: string[] = [];
    for (const e of readdirSync(env.gqDir, { withFileTypes: true })) {
      if (e.isDirectory()) {
        if (e.name === 'moonshot-pack' && candidatePack(join(env.gqDir, e.name))) continue;
        if (e.name !== 'registry') extra.push(`${e.name}/ (a second directory beside registry/)`);
        continue;
      }
      if (/^(INDEX|MANIFEST)\.(md|json)$/.test(e.name)) extra.push(`${e.name} (a committed projection: build it with siso-gq-project instead)`);
      else if (e.name.endsWith('.json')) {
        const raw = readFileSync(join(env.gqDir, e.name), 'utf8');
        if (/"GQ-[A-Z0-9]+/.test(raw)) extra.push(`${e.name} (GQ records outside registry/)`);
      }
    }
    return extra.length
      ? { id: 'gq-009-single-registry', code: 1, detail: extra.join('; ') }
      : { id: 'gq-009-single-registry', code: 0, detail: 'registry/ is the only registry and nothing generated is committed' };
  },
};

export function runFalsifiers(ids: readonly string[], env: Env): { results: FalsifierResult[]; code: FalsifierCode } {
  const all = Object.keys(FALSIFIERS);
  const pick = ids.length === 0 || (ids.length === 1 && ids[0] === 'all') ? all : [...ids];
  const results = pick.map((id): FalsifierResult => {
    const f = FALSIFIERS[id];
    return f ? f(env) : { id, code: 2, detail: `unknown falsifier; known: ${all.join(', ')}` };
  });
  const code: FalsifierCode = results.some((r) => r.code === 1) ? 1 : results.some((r) => r.code === 2) ? 2 : 0;
  return { results, code };
}
