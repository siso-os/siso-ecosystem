// Front door for formal verification gates: bounded exhaustive Quint (Apalache) vs honest simulation-only labelling.
export { APALACHE_VERSION, classifyQuintArgs, main as quintVerifyMain, runQuintVerify, simulateArgs, verifyArgs } from './quint-verify-gate.ts';
export type { QuintResult, QuintStrength, QuintVerdict, QuintVerifyOptions } from './quint-verify-gate.ts';
