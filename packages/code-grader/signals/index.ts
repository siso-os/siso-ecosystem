// All 100 signals in layer order (14, 15, 14, 15, 14, 14, 14 per layer, fixed by test) and gradeRepo, which
// composes them with kit: one walk of the repo, every signal, the ceilings, the report.
import { collectFacts, scoreFacts } from '../kit/index.ts';
import type { Facts, GradeReport, Signal } from '../kit/index.ts';
import { withAdvice } from './advice.ts';
import { LAYER1 } from './layer1-types.ts';
import { LAYER2 } from './layer2-ast.ts';
import { LAYER3 } from './layer3-arch.ts';
import { LAYER4A } from './layer4-schema.ts';
import { LAYER4B } from './layer4-wire.ts';
import { LAYER5 } from './layer5-sim.ts';
import { LAYER6 } from './layer6-proof.ts';
import { LAYER7 } from './layer7-vault.ts';

export const SIGNALS: readonly Signal[] = [...LAYER1, ...LAYER2, ...LAYER3, ...LAYER4A, ...LAYER4B, ...LAYER5, ...LAYER6, ...LAYER7]
  .map(withAdvice);

export interface Graded {
  readonly report: GradeReport;
  /** The walked repo the report was scored from; agent output reads hit lines from it rather than re-reading disk. */
  readonly facts: Facts;
}

export function gradeRepoWithFacts(repo: string): Graded {
  const facts = collectFacts(repo);
  return { report: scoreFacts(facts, SIGNALS), facts };
}

export function gradeRepo(repo: string): GradeReport {
  return gradeRepoWithFacts(repo).report;
}
