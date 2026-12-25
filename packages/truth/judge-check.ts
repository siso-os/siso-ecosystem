// judge-check: deterministic checks for LLM-as-a-judge evaluation runs (arXiv:2306.05685, arXiv:2404.13076, S19-061).
// Pure: no I/O, no clock, no randomness.

export interface JudgeRun {
  readonly authorFamily: string;
  readonly judgeFamily: string;
  readonly pairwise: boolean;
  readonly orderSwapped: boolean;
  readonly batchSize: number;
  readonly humanLabelCount: number;
  readonly humanAgreement: number;
  readonly includesNegativeControl: boolean;
}

export interface JudgeFinding {
  readonly rule: 'same-family' | 'no-order-swap' | 'batched-judging' | 'uncalibrated-count' | 'low-agreement' | 'no-negative-control';
  readonly message: string;
  readonly fix: string;
}

export interface JudgeCheckOptions {
  readonly minHumanLabels?: number;
  readonly minAgreement?: number;
}

const DEFAULT_MIN_LABELS = 20;
const DEFAULT_MIN_AGREEMENT = 0.8;

/** Checks an LLM-judge run for self-bias, position bias, batch fatigue, missing calibration and missing fake controls. */
export function checkJudgeRun(run: JudgeRun, opts: JudgeCheckOptions = {}): JudgeFinding[] {
  const minLabels = opts.minHumanLabels ?? DEFAULT_MIN_LABELS;
  const minAgreement = opts.minAgreement ?? DEFAULT_MIN_AGREEMENT;
  const findings: JudgeFinding[] = [];
  const author = run.authorFamily.trim().toLowerCase();
  const judge = run.judgeFamily.trim().toLowerCase();

  if (author !== '' && author === judge) {
    findings.push({
      rule: 'same-family',
      message: `judge family "${run.judgeFamily}" matches author family "${run.authorFamily}" (self-preference bias)`,
      fix: 'Use a judge from a different model family than the author.',
    });
  }
  if (run.pairwise && !run.orderSwapped) {
    findings.push({
      rule: 'no-order-swap',
      message: 'pairwise comparison was scored in only one order (position bias)',
      fix: 'Show each pair twice with A and B swapped, and count only agreements.',
    });
  }
  if (!Number.isSafeInteger(run.batchSize) || run.batchSize !== 1) {
    findings.push({
      rule: 'batched-judging',
      message: `batchSize is ${String(run.batchSize)}; scoring multiple items together degrades late-item accuracy`,
      fix: 'Send one item per judge call (batchSize: 1).',
    });
  }
  if (!Number.isSafeInteger(run.humanLabelCount) || run.humanLabelCount < minLabels) {
    findings.push({
      rule: 'uncalibrated-count',
      message: `only ${String(run.humanLabelCount)} human-labelled items (minimum ${String(minLabels)})`,
      fix: `Compare the judge against at least ${String(minLabels)} human-labelled items first.`,
    });
  }
  if (!Number.isFinite(run.humanAgreement) || run.humanAgreement < minAgreement) {
    findings.push({
      rule: 'low-agreement',
      message: `human agreement ${String(run.humanAgreement)} is below ${String(minAgreement)}`,
      fix: 'Revise the rubric or switch judges until agreement meets the threshold on held-out human labels.',
    });
  }
  if (!run.includesNegativeControl) {
    findings.push({
      rule: 'no-negative-control',
      message: 'judge run includes no planted fake or broken control item',
      fix: 'Include at least one known-bad control item that the judge must fail.',
    });
  }
  return findings;
}
