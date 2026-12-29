// SPDX-License-Identifier: MIT
// Public door for the Competitor Killer Arena engine (siso.arena-receipt/1).
export {
  ARENA_RECEIPT_SCHEMA,
  DEFAULT_MAX_REGRESSION_FACTOR,
  PERMISSIVE_LICENCES,
  checkRatchet,
  computeArenaReceiptSha256,
  isPermissiveLicence,
  validateArenaReceipt,
  validateContenderLicence,
} from './schema.ts';
export type {
  ArenaContender,
  ArenaContenderKind,
  ArenaContenderResult,
  ArenaHostInfo,
  ArenaMetric,
  ArenaReceipt,
  ArenaSuite,
  ArenaVerdict,
  RatchetComparison,
  RatchetFailure,
  RatchetResult,
} from './schema.ts';
export { buildInterleavedSchedule, computePercentile, runArenaSuite } from './runner.ts';
export type { RoundEvent, RunArenaOptions } from './runner.ts';
export {
  createBedrockSelfSuite,
  runBedrockRatchetSelfTest,
  runBedrockSelfSuite,
} from './suites/bedrock-self.ts';
export type { BedrockSelfOptions, RatchetSelfTestResult } from './suites/bedrock-self.ts';
export { createSecretScanSuite } from './suites/secret-scan.ts';
export type { CaseResult, SecretScanSuite } from './suites/secret-scan.ts';
