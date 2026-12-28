// Front door for Rattle cores, contract comments proved for every input, and TLA models in TypeScript.
export { rattleCores } from './catalog.ts';
// Contract comments proved for every input (ts-prove + Z3).
export { contractFiles, everyInput, everyInputMain, fetchTools, proveFile } from './every-input.ts';
export type { Verdict } from './every-input.ts';

export {
  DEFAULT_MAX_STORED_VALUES, FORMAL_REPORT_SCHEMA, STEP_CAPPED_PRAGMA, checkFormalStatus, checkTlaFiles, classifyOutcome,
  inspectCompileSoundness, inspectTlaLicense, inspectTlaLicenseText, resolveTlaPackage, runFormalSelfTest, scanFormalTargets,
} from './tla-runner.ts';
export type {
  CheckTlaOptions, ExportCounts, FormalCandidate, FormalCheckReport, FormalExitCode, FormalFileResult, FormalFileStatus,
  FormalPolarity, FormalScanReport, FormalStatusReport, FormattedTraceStep, ResolvedTlaPackage, SelfTestCheck, SelfTestReport,
  SoundnessCheck, TlaCheckResultLike, TlaCompiledLike, TlaEngine, TlaLicenseInspection, TlaLicenseStatus, TlaModelConfigLike,
  TlaResolution, TlaTraceStepLike, UnresolvedTlaPackage,
} from './tla-runner.ts';
