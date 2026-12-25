// run-budget: deterministic hard-stop checks for unattended/overnight agent runs (time, steps, integer cost, checkpoint, wake).
// Pure: no I/O, no clock, no randomness.

export interface RunBudget {
  readonly maxWallMs: number;
  readonly maxSteps: number;
  /** Cost ceiling in integer minor units (for example US cents). Never a float. */
  readonly maxCostMinor: number;
  readonly stopOnCap: boolean;
  readonly checkpointPath: string;
  readonly pollingWithoutWake: boolean;
}

export interface RunBudgetFinding {
  readonly rule: 'missing-wall-cap' | 'missing-step-cap' | 'bad-cost-cap' | 'soft-cap' | 'no-checkpoint' | 'polling-without-wake';
  readonly message: string;
  readonly fix: string;
}

/** Validates that an unattended agent run has hard time, step and cost limits, a checkpoint path and reactive wake-up. */
export function checkRunBudget(budget: RunBudget): RunBudgetFinding[] {
  const findings: RunBudgetFinding[] = [];
  if (!Number.isSafeInteger(budget.maxWallMs) || budget.maxWallMs <= 0) {
    findings.push({
      rule: 'missing-wall-cap',
      message: `maxWallMs (${String(budget.maxWallMs)}) must be a positive integer`,
      fix: 'Set a hard wall-clock limit in milliseconds before starting the run.',
    });
  }
  if (!Number.isSafeInteger(budget.maxSteps) || budget.maxSteps <= 0) {
    findings.push({
      rule: 'missing-step-cap',
      message: `maxSteps (${String(budget.maxSteps)}) must be a positive integer`,
      fix: 'Set a hard step or tool-call ceiling before starting the run.',
    });
  }
  if (!Number.isSafeInteger(budget.maxCostMinor) || budget.maxCostMinor <= 0) {
    findings.push({
      rule: 'bad-cost-cap',
      message: `maxCostMinor (${String(budget.maxCostMinor)}) must be a positive integer in minor units`,
      fix: 'Set a positive integer spend cap in minor units (never a float or zero).',
    });
  }
  if (!budget.stopOnCap) {
    findings.push({
      rule: 'soft-cap',
      message: 'stopOnCap is false; hitting a limit will only warn instead of stopping the run',
      fix: 'Set stopOnCap: true so a script halts the run at the ceiling.',
    });
  }
  if (budget.checkpointPath.trim() === '') {
    findings.push({
      rule: 'no-checkpoint',
      message: 'no checkpointPath is configured for resuming after interruption',
      fix: 'Write progress to a durable checkpoint path after each completed item.',
    });
  }
  if (budget.pollingWithoutWake) {
    findings.push({
      rule: 'polling-without-wake',
      message: 'long run polls in a loop instead of waking on completion events',
      fix: 'Use a completion notification or reactive wake hook instead of polling.',
    });
  }
  return findings;
}
