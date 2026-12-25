// Front door for UI verification gates: dev-fuzz-guard (origin safety), Bombadil, odiff, CSP lint, and agent-browser.
export { loadAuthHeaders, parseHeaderSpec, readCookieFileLines } from './auth-headers.ts';
export type { ParsedHeader } from './auth-headers.ts';
export { assertDrillOrigin, buildCommand, classifyOrigin } from './dev-fuzz-guard.ts';
export type { OriginKind, Plan as FuzzPlan, Verdict as OriginVerdict } from './dev-fuzz-guard.ts';
export { bombadilArgs, lintCsp, main as uiGateMain, runBombadil, runOdiff } from './ui-gate.ts';
export type { BombadilRunOptions, GateExit as UiGateExit, UiGateResult } from './ui-gate.ts';
export { createAgentBrowserDriver, parseAgentBrowserRefs, probeAgentBrowser } from './agent-browser-driver.ts';
export type { AgentBrowserDriver, AgentBrowserDriverOptions, AgentBrowserRef, AgentBrowserRunner } from './agent-browser-driver.ts';
export { ariaSnapshot, runCli as sisoUiCli } from './siso-ui.ts';
export {
  DEFAULT_SMOKE_VIEWPORTS,
  formatSmokeReport,
  isDestructiveLabel,
  parseRoutes,
  parseViewports,
  runSmoke,
} from './smoke.ts';
export type { SmokeDriver, SmokeFinding, SmokeOptions, SmokeReport, SmokeViewport } from './smoke.ts';
export { formatCutReport, mayVisit, runCutOff } from './cut-off.ts';
export type { Cut, CutFinding, CutReport } from './cut-off.ts';
export { openChrome } from './chrome.ts';
export type { Browser, Page, PageRequest } from './chrome.ts';
export { auditHtmlLayerOrder, auditResetCascadeRegression } from './css-layer-order-guard.ts';
export type {
  ComputedControlSample,
  ControlStyleRole,
  CssFileInput,
  HtmlLayerOrderOptions,
  LayerOrderAuditResult,
  LayerOrderViolation,
  LayerOrderViolationCode,
  ResetRegressionAuditResult,
  ResetRegressionViolation,
  ResetRegressionViolationCode,
} from './css-layer-order-guard.ts';
export {
  assertMatrixTrace,
  auditViewportLayout,
  MIN_MOBILE_TAP_TARGET_PX,
  REQUIRED_THEMES,
  REQUIRED_VIEWPORTS,
  requireCleanMatrixTrace,
  scanApexLiveHostBypass,
  scanHostGatedFlags,
  VIEWPORT_DIMENSIONS,
} from './embed-shell-matrix.ts';
export type {
  KnownViewport,
  LayoutFailure,
  LayoutFailureCode,
  MatrixCheckpoint,
  MatrixFailure,
  MatrixFailureCode,
  MatrixTrace,
  MatrixTraceOptions,
  MatrixTraceResult,
  OffscreenClipMeasurement,
  RequiredTheme,
  RequiredViewport,
  StaticScanFinding,
  StaticScanResult,
  StaticScanRule,
  StaticSourceFile,
  SurfaceMode,
  TapTargetMeasurement,
  ViewportLayoutAuditResult,
  ViewportLayoutSample,
} from './embed-shell-matrix.ts';
export {
  auditMatrixReceiptFile,
  auditRepoUi,
  createCleanUiParityState,
  runStaticUiParityVaccines,
  runUiParityVaccines,
  scanUiParityState,
  UI_PARITY_VACCINES,
} from './ui-parity-vaccines.ts';
export type {
  MatrixBundleReport,
  RepoUiAuditReport,
  UiParityHtmlFile,
  UiParityVaccineState,
} from './ui-parity-vaccines.ts';
export {
  BLOODSHOT_RELEASE,
  bloodshotDiffArgs,
  bloodshotLintArgs,
  bloodshotSequenceArgs,
  bloodshotTargetKey,
  decodeRgbaPng,
  oklabDeltaE,
  parseBloodshotDiffOutput,
  parseBloodshotLintOutput,
  parseBloodshotSequenceOutput,
  resolveBloodshotBinary,
  runBloodshotDiff,
  runBloodshotLint,
  runBloodshotSequence,
  wcagContrastRatio,
} from './bloodshot-adapter.ts';
export type {
  BloodshotBinaryLookup,
  BloodshotBox,
  BloodshotDiffOptions,
  BloodshotDiffReport,
  BloodshotGateResult,
  BloodshotLintFinding,
  BloodshotLintOptions,
  BloodshotLintReport,
  BloodshotLookupOptions,
  BloodshotMask,
  BloodshotReleaseAsset,
  BloodshotReleaseManifest,
  BloodshotSequenceFinding,
  BloodshotSequenceOptions,
  BloodshotSequenceReport,
  BloodshotTarget,
  DecodedRgbaPng,
} from './bloodshot-adapter.ts';
export {
  MOTION_JUDGE_RELEASE,
  motionJudgeAnalyzeArgs,
  motionJudgeCompareArgs,
  motionJudgeTargetKey,
  parseMotionJudgeCompareReport,
  parseMotionJudgeReport,
  resolveMotionJudgeBinary,
  runMotionJudge,
  runMotionJudgeCompare,
} from './motion-judge-adapter.ts';
export type {
  MotionJudgeAnalyzeOptions,
  MotionJudgeBinaryLookup,
  MotionJudgeCompareOptions,
  MotionJudgeCompareReport,
  MotionJudgeDifference,
  MotionJudgeEvent,
  MotionJudgeGateResult,
  MotionJudgeInPlaceBox,
  MotionJudgeLookupOptions,
  MotionJudgeNote,
  MotionJudgeReleaseAsset,
  MotionJudgeReleaseManifest,
  MotionJudgeReport,
  MotionJudgeSeverity,
  MotionJudgeTarget,
  MotionJudgeVideoReport,
} from './motion-judge-adapter.ts';
