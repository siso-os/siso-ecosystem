// The shadow door: the 3-way wire diff for shadow cutovers (baseline A, baseline B, candidate C), with noise learned
// from A vs B, sacred status/money/authorization/error-code leaves that are never masked, and the alpha-equivalence
// id bijection. A trace file for the CLI (bin/siso-shadow-diff.ts) is { "exchanges": [ Exchange, ... ] }.
export { flatten, isOpaqueId, isSacred, learnNoise, MONEY_KEY, shadowDiff, shapeOf } from './diff.ts'
export type { DiffFinding, DiffKind, Exchange, ShadowReport, WireResponse } from './diff.ts'
export { parseTrace } from './trace.ts'
// The wire-contract gate: oasdiff breaking-change check and the Schemathesis v2-vs-v3 differential (api-parity-gate.ts).
export { main as apiParityMain, runOasDiff, runSchemathesisDiff, runSchemathesisSingle } from './api-parity-gate.ts'
export type {
  GateResult as ApiParityResult,
  SchemathesisDiffOptions,
  SchemathesisSingleOptions,
} from './api-parity-gate.ts'
// Monotonic parity ratchet ledger (`siso.parity-ratchet/1`) for dual-boot / rewrite scorecards.
export {
  checkBaseline,
  compareParities,
  countParities,
  formatParityReport,
  loadParityLedger,
  PARITY_RATCHET_SCHEMA,
  parityRatchetMain,
  parseParityLedger,
} from './parity-ratchet.ts'
export type {
  ParityComparison,
  ParityCounts,
  ParityDeltas,
  ParityLedger,
  ParityStatus,
  ParityViolation,
  ParityViolationCode,
} from './parity-ratchet.ts'
// Replay a loopback request with two snapshot providers, optionally backed by PG16 template clones.
export {
  compareObservations, leftovers, runPgDiffOracle, snapshotDelta, withOracleSandbox, withOutboundDouble, withPg16,
} from './pg-diff-oracle.ts'
export type {
  Observation, OracleDatabase, OracleFinding, OracleProbe, OracleSandbox, OracleSide, OutboundCall, OutboundDouble,
  RowDelta, TableSnapshot,
} from './pg-diff-oracle.ts'
