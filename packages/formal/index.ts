// Front door for formal verification gates: bounded exhaustive Quint (Apalache) vs honest simulation-only labelling.
export { APALACHE_VERSION, classifyQuintArgs, main as quintVerifyMain, runQuintVerify, simulateArgs, verifyArgs } from './quint-verify-gate.ts';
export type { QuintResult, QuintStrength, QuintVerdict, QuintVerifyOptions } from './quint-verify-gate.ts';

export {
  DEFAULT_MAX_STORED_VALUES,
  FORMAL_REPORT_SCHEMA,
  STEP_CAPPED_PRAGMA,
  checkFormalStatus,
  checkTlaFiles,
  classifyOutcome,
  inspectCompileSoundness,
  inspectTlaLicense,
  inspectTlaLicenseText,
  resolveTlaPackage,
  runFormalSelfTest,
  scanFormalTargets,
} from './tla-runner.ts';
export type {
  CheckTlaOptions,
  ExportCounts,
  FormalCandidate,
  FormalCheckReport,
  FormalExitCode,
  FormalFileResult,
  FormalFileStatus,
  FormalPolarity,
  FormalScanReport,
  FormalStatusReport,
  FormattedTraceStep,
  ResolvedTlaPackage,
  SelfTestCheck,
  SelfTestReport,
  SoundnessCheck,
  TlaCheckResultLike,
  TlaCompiledLike,
  TlaEngine,
  TlaLicenseInspection,
  TlaLicenseStatus,
  TlaModelConfigLike,
  TlaResolution,
  TlaTraceStepLike,
  UnresolvedTlaPackage,
} from './tla-runner.ts';
export {
  LEDGER_BUDGET,
  LEDGER_MAIN,
  LEDGER_MAX_KEYS,
  LEDGER_SPEC,
  LEDGER_WITNESSES,
  readTrace,
  replayLedger,
} from './ledger-trace-replay.ts';
export type { ReplayLedger } from './ledger-trace-replay.ts';
export {
  MAIN,
  PREFLIGHT,
  SPEC,
  SPEC_KILLED_DEF,
  WITNESS_STEP,
  WITNESSES,
  decode,
  enabledUnder,
  probeConfigs,
  replay,
} from './release-trace-replay.ts';
export type { Json, Mismatch, Replay } from './release-trace-replay.ts';
