// Public entry point for TypeScript CI scripts that lint changes, run mutants and verify test evidence.
export { narrowTsgolint, type LintProject, type LintSource } from '../tsgolint/index.ts';
export { runMutationGate, type Mutant, type MutationLedger, type MutationPlan } from '../../teeth/mutation-gate/index.ts';
export { signEvidence, verifyEvidence, verifyInventory } from '../../truth/evidence-ledger/index.ts';
export type { EvidencePlan, InventoryCommand, Observation } from '../../truth/evidence-ledger/index.ts';
