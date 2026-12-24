// The order in which siso-ach-mutate starts its runs. What is begun last is waited for alone, so the heavy and the long go first.

/** Commands known to be heavy: they start before the rest, whatever their measured cost. */
const HEAVY = ['quint', 'pull-deploy', 'lint-and-diff', 'oss-check', 'locks', 'gates', 'sql-typegen', 'route-har', 'format-check',
  'wave2b', 'curator', 'kit-8of8', 'survivors-and-locks', 'siso-kit', 'siso-check', 'sql-safety-gate', 'siso-test'];

export type Job = { kind: 'baseline'; cmd: string; weight: number; cost: number } | { kind: 'mutant'; i: number; weight: number; cost: number };
export interface Work {
  readonly baselines: readonly { readonly cmd: string; readonly pure: boolean }[];
  /** Each mutant's test command, or null when its verdict is already known. */
  readonly mutants: readonly (string | null)[];
  /** Whether that mutant runs in memory. */
  readonly pure: readonly boolean[];
  readonly cost: (cmd: string) => number;
}

/** Every baseline and mutant once: by weight (a baseline above a mutant of its kind), and among equals the longest first. */
export function startQueue({ baselines, mutants, pure, cost }: Work): Job[] {
  const weightOf = (cmd: string, inMemory: boolean): number => (HEAVY.some((h) => cmd.includes(h)) ? 3 : inMemory ? 0 : 1);
  const jobs: Job[] = baselines.map((b) => ({ kind: 'baseline', cmd: b.cmd, weight: weightOf(b.cmd, b.pure) + 1, cost: cost(b.cmd) }));
  for (const [i, cmd] of mutants.entries()) {
    jobs.push(cmd === null ? { kind: 'mutant', i, weight: -1, cost: 0 } : { kind: 'mutant', i, weight: weightOf(cmd, pure[i] === true), cost: cost(cmd) });
  }
  return jobs.toSorted((a, b) => b.weight - a.weight || b.cost - a.cost);
}
