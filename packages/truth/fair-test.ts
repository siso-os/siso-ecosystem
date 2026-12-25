// fair-test: deterministic checks for paired A/B evaluations (anti-peeking, A/A null check, sample size, pinned seed).
// Pure: no I/O, no clock, no randomness.

export interface FairTestPlan {
  readonly aaNullPassed: boolean;
  readonly metricDeclaredBeforeRun: boolean;
  readonly controlTasks: readonly string[];
  readonly treatmentTasks: readonly string[];
  readonly seed: number | null;
  readonly stoppedEarly: boolean;
}

export interface FairTestFinding {
  readonly rule: 'aa-null-failed' | 'metric-not-declared' | 'unpaired-tasks' | 'too-few-tasks' | 'unpinned-seed' | 'early-stop';
  readonly message: string;
  readonly fix: string;
}

export interface FairTestOptions {
  readonly minTasks?: number;
}

const DEFAULT_MIN_TASKS = 10;

/** Validates that a comparison between two approaches is paired, seeded, pre-declared and calibrated by an A/A null check. */
export function checkFairTest(plan: FairTestPlan, opts: FairTestOptions = {}): FairTestFinding[] {
  const minTasks = opts.minTasks ?? DEFAULT_MIN_TASKS;
  const findings: FairTestFinding[] = [];

  if (!plan.aaNullPassed) {
    findings.push({
      rule: 'aa-null-failed',
      message: 'baseline-vs-baseline A/A null check has not passed',
      fix: 'Compare the baseline against itself first and confirm the harness reports no difference.',
    });
  }
  if (!plan.metricDeclaredBeforeRun) {
    findings.push({
      rule: 'metric-not-declared',
      message: 'primary metric was not declared before the run started',
      fix: 'Write down the deciding metric and win threshold before running either arm.',
    });
  }
  const control = [...new Set(plan.controlTasks)].toSorted();
  const treatment = [...new Set(plan.treatmentTasks)].toSorted();
  const paired = control.length === treatment.length && control.every((id, i) => id === treatment[i]);
  if (!paired) {
    findings.push({
      rule: 'unpaired-tasks',
      message: 'control and treatment arms do not cover the exact same set of tasks',
      fix: 'Run both arms on the exact same task IDs.',
    });
  }
  if (Math.min(control.length, treatment.length) < minTasks) {
    findings.push({
      rule: 'too-few-tasks',
      message: `comparison has fewer than ${String(minTasks)} unique paired tasks`,
      fix: `Include at least ${String(minTasks)} unique paired tasks before drawing a conclusion.`,
    });
  }
  if (plan.seed === null || !Number.isSafeInteger(plan.seed)) {
    findings.push({
      rule: 'unpinned-seed',
      message: 'comparison does not pin an integer seed',
      fix: 'Pin an integer seed so the run order and sampling can be reproduced.',
    });
  }
  if (plan.stoppedEarly) {
    findings.push({
      rule: 'early-stop',
      message: 'run stopped early after peeking at intermediate results',
      fix: 'Finish the pre-declared sample size before reading the verdict.',
    });
  }
  return findings;
}
