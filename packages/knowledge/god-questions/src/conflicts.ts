// GQ ID-conflict detector: one ID with two meanings (the real GQ-011 failure: "Compute allocation" vs "Erdos problems").
// Pure function of the registry records. No clock, no I/O.
import type { Question } from './registry.ts';

export interface Conflict { kind: 'duplicate-id' | 'filename-id-mismatch'; id: string; detail: string }
export interface Warning { kind: 'no-falsifier' | 'no-review-date' | 'merge-target-missing'; id: string; detail: string }

export function detectConflicts(records: readonly Question[]): { conflicts: Conflict[]; warnings: Warning[] } {
  const conflicts: Conflict[] = [];
  const warnings: Warning[] = [];
  const byId = new Map<string, Question[]>();
  for (const r of records) byId.set(r.id, [...(byId.get(r.id) ?? []), r]);
  for (const [id, list] of byId) {
    if (list.length > 1) {
      const names = list.map((r) => `${r.file} ("${r.title}")`).join(' and ');
      conflicts.push({ kind: 'duplicate-id', id, detail: `${id} is defined in ${list.length} files: ${names}` });
    }
  }
  for (const r of records) {
    if (r.file !== `${r.id}.json`) {
      conflicts.push({
        kind: 'filename-id-mismatch', id: r.id,
        detail: `${r.file} holds ${r.id}; the file must be named ${r.id}.json so two PRs can never write one question`,
      });
    }
    if (!r.falsifiers.length) warnings.push({ kind: 'no-falsifier', id: r.id, detail: `${r.id} has no falsifier, so it is an opinion` });
    if (!r.reviewDueAt) warnings.push({ kind: 'no-review-date', id: r.id, detail: `${r.id} has no review_due_at` });
    if (r.mergeInto && !byId.has(r.mergeInto)) {
      warnings.push({ kind: 'merge-target-missing', id: r.id, detail: `${r.id} merges into ${r.mergeInto}, which is not in the registry` });
    }
  }
  return { conflicts, warnings };
}
