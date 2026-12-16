// The teeth front door: the enforcement locks, the anti-forge proof and the strict test runner's child env.
export { checkLocks, PLANE_PATHS } from './enforcement-locks.ts';
export { canonical, main as proveMain, readSigner, SIGNER_FILE, verifyEd25519 } from './prove-anti-forge.ts';
export { childEnv, tapFailures } from './strict-test-assert.ts';
export { main as ciSupplyMain, runCiSupplyGate } from './ci-supply-gate.ts';
export type { SupplyOptions, SupplyResult } from './ci-supply-gate.ts';
