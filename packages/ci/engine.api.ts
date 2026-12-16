// The host supplies a trusted planner explicitly. A request must never name code to load.
export interface CiSelection {
  readonly mode: 'affected' | 'full';
  readonly tests: readonly string[];
  readonly shadow: readonly string[];
  readonly reasons: readonly string[];
}
export interface CiGraph {
  readonly files: readonly string[];
  readonly tests: readonly string[];
  /** Missing literal targets observed by the scanner. Editing one is an unknown-path barrier. */
  readonly unresolvedInputs?: readonly string[];
  /** Directed pairs [consumer, input]. */
  readonly edges: readonly (readonly [string, string])[];
}
export interface CiPlanner {
  plan(changed: readonly string[], seed: string, base?: string): CiSelection;
  graph(): CiGraph;
}
export type CiMode = 'plan' | 'focus' | 'audit' | 'pr' | 'graph';
export interface CiInput {
  readonly root: string;
  readonly base: string;
  readonly head: string;
  readonly mode: 'focus' | 'audit' | 'pr';
  readonly selection: CiSelection;
}
export interface CiCommand {
  readonly args: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
}
export interface CiAdapter {
  createPlanner(root: string): CiPlanner;
  /** Node arguments only. The host runs commands directly with no shell. */
  command(input: CiInput): CiCommand;
}
