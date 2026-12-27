// Formal Lean 4.16 verifier front door: static forbidden-token scan, lake build, and zero-sorryAx / zero-ofReduceBool axiom gate.
export {
  ALLOWED_AXIOMS, auditAxiomReport, EXPECTED_THEOREMS, parseAxiomLines,
  scanForbiddenTokens, stripLeanComments, verifyLeanProject,
} from './verify.ts';
export type { TheoremAxioms, VerifyOptions, VerifyResult } from './verify.ts';
