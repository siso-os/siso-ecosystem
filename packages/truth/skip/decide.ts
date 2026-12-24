// Proved skip, the rule: a feature may be left out of a run only when a proof main made still stands, input by input.
// Pure: the caller brings what was kept and what is true now. Anything unknown, new or unsafe means "run it".
import type { Feature } from '../../contract/contract.api.ts';

/** How a path was asked, the path, and what the answer was then (state.ts). */
export type Read = readonly [how: string, path: string, state: string];

/** One feature's proof as main recorded it. `holes` names what the run did that no recorded answer covers (the clock, chance ...). */
export interface Kept {
  readonly schema: 'siso.proof-reads/1'; readonly feature: string; readonly key: string; readonly green: boolean;
  readonly holes: readonly string[]; readonly reads: readonly Read[];
}
export type Verdict = { readonly skip: true } | { readonly skip: false; readonly why: string };

const run = (why: string): Verdict => ({ skip: false, why });

/**
 * May `f` be skipped? `key` hashes everything that is not a read: the rule's own files, the workflow, node, the packages, the
 * runner image and the feature's own rows. `now` gives a path's state on this tree.
 */
export function maySkip(f: Pick<Feature, 'id'>, kept: Kept | undefined, key: string, now: (how: string, path: string) => string): Verdict {
  if (kept === undefined) return run('main has no recording of it');
  if (kept.feature !== f.id) return run('the recording is another feature\'s');
  if (!kept.green) return run('it was not green when recorded');
  if (kept.holes.length > 0) return run(`it cannot be trusted to skip: ${kept.holes.join(', ')}`);
  if (kept.key !== key) return run('the rule, the workflow, a package, the runner or its own row changed');
  if (kept.reads.length === 0) return run('the recording holds no input');
  for (const [how, path, state] of kept.reads) {
    const is = now(how, path);
    if (is !== state || is.startsWith('?')) return run(`changed: ${how} ${path}`);
  }
  return { skip: true };
}

export interface Row { readonly feature: string; readonly verdict: Verdict; readonly proven: boolean | null; readonly ms: number }

/** What the shadow says once everything ran: a feature it would have skipped must have been proven. No verdict at all is as bad as a red one. */
export function judge(rows: readonly Row[]): { readonly wrong: readonly string[]; readonly savedMs: number; readonly totalMs: number; readonly skipped: number } {
  const skipped = rows.filter((r) => r.verdict.skip);
  const sum = (rs: readonly Row[]): number => rs.reduce((ms, r) => ms + r.ms, 0);
  return { wrong: skipped.filter((r) => r.proven !== true).map((r) => r.feature), savedMs: sum(skipped), totalMs: sum(rows), skipped: skipped.length };
}
