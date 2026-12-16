// Executable equivalence. A mutant declared equivalent (`equivalent: true`) is excluded from K's denominator only while
// its proof holds: an `equivalenceTest` command that passes with the mutant applied, and a `targetHash` (sha256 of
// the target file when the proof was made) that still matches. Anything else is STALE and scores as a miss.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, resolve, sep } from 'node:path';

export const sha256 = (buf: string | Buffer): string => createHash('sha256').update(buf).digest('hex');

type EqRow = { readonly status?: string; readonly file?: unknown; readonly equivalenceTest?: unknown; readonly targetHash?: unknown };

/** Static check of a declared-equivalent mutant against the current file text. null = ready to run its test. */
export function staleReason(m: EqRow, originalText: string): string | null {
  if (typeof m.equivalenceTest !== 'string' || !m.equivalenceTest.trim()) return 'declared equivalent without an executable equivalenceTest';
  if (typeof m.targetHash !== 'string' || !/^[0-9a-f]{64}$/.test(m.targetHash)) return 'declared equivalent without a targetHash (sha256 of the file when proven)';
  const now = sha256(originalText);
  if (now !== m.targetHash) return `target file changed since equivalence was proven (targetHash ${m.targetHash.slice(0, 12)}, now ${now.slice(0, 12)})`;
  return null;
}

/** Re-checks an EQUIVALENT ledger row: STALE when the proof is missing or the file under repoRoot has changed. */
export function ledgerRowStale(row: EqRow, repoRoot: string | null): string | null {
  if (row.status !== 'EQUIVALENT') return null;
  if (typeof row.equivalenceTest !== 'string' || !row.equivalenceTest.trim()) return 'EQUIVALENT without an equivalenceTest';
  if (typeof row.targetHash !== 'string' || !row.targetHash) return 'EQUIVALENT without a targetHash';
  if (typeof repoRoot !== 'string' || typeof row.file !== 'string' || isAbsolute(row.file)) return null;
  const abs = resolve(repoRoot, row.file);
  if (!abs.startsWith(resolve(repoRoot) + sep) || !existsSync(abs)) return null;
  return sha256(readFileSync(abs)) === row.targetHash ? null : 'target file changed since equivalence was proven';
}
