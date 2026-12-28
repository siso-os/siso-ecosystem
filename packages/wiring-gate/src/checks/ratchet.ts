import { reject, type Issue } from '../input.ts';

// An identity baseline also catches swaps at a constant count.
export function ratchet(errors: Issue[], path: string, violations: string[], limit = 0, baseline?: string[]) {
  const findings = [...new Set(violations)].toSorted();
  if (findings.length > limit) reject(errors, path, `${findings.length} violations exceed ${limit}`, 'ratchet');
  if (baseline) {
    const allowed = new Set(baseline);
    if (limit > allowed.size) reject(errors, path, 'limit exceeds baseline size', 'ratchet');
    for (const id of findings) {
      if (!allowed.has(id)) reject(errors, id, 'new violation outside baseline', 'new');
    }
  }
  return { ok: !errors.length, errors, findings, limit, next_limit: Math.min(findings.length, limit) };
}
