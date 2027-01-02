// The registry (one JSON file per question) is the ONLY source of truth. Everything else is a projection built on demand.
// Supported record shapes, detected per file:
//   A. work record: { name, lifecycle_status, research_contract: { question_id, question, state, falsifiers[], program.freshness.review_due_at } }
//   B. flat record: { id | question_id, title | name, question?, state?, falsifiers?[], review_due_at? }
// Files with no GQ id are listed under `skipped`, never silently dropped.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { parseJson } from '../../../contract/contract.api.ts';

export const GQ_ID = /^GQ-[A-Z0-9]+(?:-[A-Z0-9]+)*$/;

export interface Question {
  id: string; file: string; title: string; question: string; state: string; reviewDueAt: string | null; falsifiers: string[];
  verdict: string; mergeInto: string | null;
}
export interface Registry { records: Question[]; skipped: string[]; errors: string[]; hash: string | null; missing: boolean }

const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex');
const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const str = (v: unknown, d = ''): string => (typeof v === 'string' ? v : d);

export function normalize(file: string, json: unknown): Question | null {
  const j = (json ?? {}) as Record<string, unknown>;
  const rc = (j['research_contract'] ?? {}) as Record<string, unknown>;
  const id = rc['question_id'] ?? j['question_id'] ?? j['id'];
  if (typeof id !== 'string' || !GQ_ID.test(id)) return null;
  const freshness = ((rc['program'] as Record<string, unknown> | undefined)?.['freshness'] ?? {}) as Record<string, unknown>;
  const falsifiers = (Array.isArray(rc['falsifiers']) ? rc['falsifiers'] : Array.isArray(j['falsifiers']) ? j['falsifiers'] : []) as unknown[];
  return {
    id, file,
    title: str(j['title'] ?? j['name']).replace(/^GQ-[A-Z0-9]+(?:-[A-Z0-9]+)*\s*[·—:\-–]+\s*/u, '').trim(),
    question: str(rc['question'] ?? j['question']),
    state: str(rc['state'] ?? j['state'], 'unknown'),
    reviewDueAt: typeof (freshness['review_due_at'] ?? j['review_due_at']) === 'string' ? str(freshness['review_due_at'] ?? j['review_due_at']) : null,
    falsifiers: falsifiers.map(String),
    verdict: str(j['verdict']),
    mergeInto: typeof j['merge_into'] === 'string' ? j['merge_into'] : null,
  };
}

/** hash covers every *.json byte in name order, so the same registry always projects to the same bytes. */
export function loadRegistry(dir: string): Registry {
  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    return { records: [], skipped: [], errors: [`registry dir not found: ${dir}`], hash: null, missing: true };
  }
  const records: Question[] = [];
  const skipped: string[] = [];
  const errors: string[] = [];
  const h: string[] = [];
  for (const n of readdirSync(dir).filter((f) => f.endsWith('.json')).toSorted(cmp)) {
    const raw = readFileSync(join(dir, n), 'utf8');
    h.push(`${n}\0${raw}`);
    let json: unknown;
    try { json = parseJson(raw); } catch (e) { errors.push(`${n}: invalid JSON (${(e as Error).message})`); continue; }
    const rec = normalize(n, json);
    if (rec) records.push(rec); else skipped.push(n);
  }
  return { records: records.toSorted((a, b) => cmp(a.id, b.id) || cmp(a.file, b.file)), skipped, errors, hash: sha256(h.join('\n')), missing: false };
}
