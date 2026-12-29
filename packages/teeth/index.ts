// The teeth front door: the enforcement locks, the anti-forge proof and the strict test runner's child env.
export { checkLocks, PLANE_PATHS } from './enforcement-locks.ts';
export { canonical, main as proveMain, readSigner, SIGNER_FILE, verifyEd25519 } from './prove-anti-forge.ts';
export { childEnv, tapFailures } from './strict-test-assert.ts';
export { LoopBudget, LoopBudgetError, rustTestArgs } from './rust-test-gate.ts';
export { compileSchemata, runWorkerSchemata } from './worker-schemata.ts';
export type { CompiledSchemata, Mutant, SchemataPlan, SchemataRun, SchemataVerdict } from './worker-schemata.ts';
export { runMutationGate } from './mutation-gate/index.ts';
export type { MutationLedger, MutationPlan } from './mutation-gate/index.ts';
export { main as ciSupplyMain, runCiSupplyGate } from './ci-supply-gate.ts';
export type { SupplyOptions, SupplyResult } from './ci-supply-gate.ts';

import { admitEvidence, canonicalWriteKey, guardWrite, solveVerification, verifyRecovery, verifyWrite } from './action-verification/index.ts';
import { runRustTestGate } from './rust-test-gate.ts';

export { runRustTestGate };

/** The execution gates can be passed together to a release or outbox worker. */
export const actionVerification = Object.freeze({ solveVerification, admitEvidence, verifyRecovery, verifyWrite, canonicalWriteKey, guardWrite });

if (import.meta.main) {
  const [command, cwd, ...pins] = process.argv.slice(2);
  if (command !== 'rust-test' || !cwd || !pins.length) {
    throw new Error('Usage: node packages/teeth/index.ts rust-test <workspace> <test-path>...');
  }
  const tests = runRustTestGate(cwd, pins);
  process.stdout.write(`Rust gate passed for ${tests.length} pinned tests\n`);
}
