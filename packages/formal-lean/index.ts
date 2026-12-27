// Lean proof checks.
export {
  ALLOWED_AXIOMS, auditAxiomReport, EXPECTED_THEOREMS, parseAxiomLines,
  scanForbiddenTokens, stripLeanComments, verifyLeanProject,
} from './verify.ts';
export type { TheoremAxioms, VerifyOptions, VerifyResult } from './verify.ts';
