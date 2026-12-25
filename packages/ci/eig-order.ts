// EIG/ms order: the check most likely to fail per millisecond goes first, so a red run says so early. Nothing is dropped.
export interface EigCandidate {
  readonly id: string;
  /** Above zero. */
  readonly durationMs: number;
  readonly failures?: number;
  readonly runs?: number;
  readonly touchedFiles?: readonly string[];
}

const PRIOR_FAILURES = 1;
const PRIOR_PASSES = 10;
const CHANGED_BOOST = 4;

const normalizePath = (raw: string): string => raw.replaceAll('\\', '/').replace(/^\.\//, '');
/** a/b.test.ts and a/b.ts have one stem. */
const pathStem = (path: string): string => path.replace(/(?:\.(?:test|spec))?\.[cm]?[jt]sx?$/, '');
const parentDir = (path: string): string => path.slice(0, Math.max(0, path.lastIndexOf('/')));

/** Laplace-smoothed, so a check with no history is neither certain to pass nor certain to fail. */
function failureRate(c: EigCandidate): number {
  const failures = c.failures ?? 0;
  return (failures + PRIOR_FAILURES) / (Math.max(c.runs ?? 0, failures) + PRIOR_FAILURES + PRIOR_PASSES);
}

/** The candidate is a changed file or its test, lives beside one, or says it touches one. */
function nearChange(c: EigCandidate, changed: readonly string[]): boolean {
  const stems = new Set(changed.map(pathStem));
  const id = normalizePath(c.id), dir = parentDir(id);
  return [id, ...(c.touchedFiles ?? []).map(normalizePath)].some((p) => stems.has(pathStem(p)))
    || (dir !== '' && changed.some((p) => parentDir(p) === dir));
}

/** Every candidate with its score, highest first; a tie goes to the shorter one, then by id. */
export function orderByEig<T extends EigCandidate>(
  candidates: readonly T[], changedFiles: readonly string[],
): readonly { readonly item: T; readonly eigPerMs: number }[] {
  const changed = changedFiles.map(normalizePath);
  return candidates
    .map((item) => ({ item, eigPerMs: (failureRate(item) * (nearChange(item, changed) ? CHANGED_BOOST : 1)) / item.durationMs }))
    .toSorted((a, b) => b.eigPerMs - a.eigPerMs || a.item.durationMs - b.item.durationMs || (a.item.id < b.item.id ? -1 : 1));
}
