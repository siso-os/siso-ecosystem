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
export {
  assertPageSettled,
  buildQuietFramesScript,
  DEFAULT_MAX_FRAMES,
  DEFAULT_MAX_ROUNDS,
  DEFAULT_QUIET_FRAMES,
  DEFAULT_SETTLE_TIMEOUT_MS,
  SettleError,
  settlePage,
} from './settle.ts';
export type {
  QuietFramesOutcome,
  SettleDriver,
  SettleFailureCode,
  SettleOptions,
  SettleResult,
} from './settle.ts';
export {
  checkBlankGuard,
  checkBlankGuardPair,
  DEFAULT_BLANK_THRESHOLD,
  DOM_ATTESTED_BLANK_THRESHOLD,
  hasDomAttestation,
  measureDominantColor,
} from './blank-guard.ts';
export type {
  BlankGuardImageStats,
  BlankGuardOptions,
  BlankGuardPairResult,
  BlankGuardSide,
  BlankGuardSideResult,
  DomAttestation,
} from './blank-guard.ts';
export {
  extractAnimationNames,
  extractImportTargets,
  extractSelectorTokens,
  extractVarRefs,
  hasVendorPseudo,
  isLayerOrderStatement,
  parseCss,
  splitSelectorList,
} from './css-parse.ts';
export type {
  CssAtRuleNode,
  CssDeclarationNode,
  CssNode,
  CssRuleNode,
  CssSelectorSpan,
  CssStylesheet,
  SelectorTokens,
} from './css-parse.ts';
export { buildCssUsageIndex, runCssCensus } from './css-census.ts';
export type {
  CssCensusConfig,
  CssCensusFile,
  CssCensusFinding,
  CssCensusFindingKind,
  CssCensusFixedFile,
  CssCensusReport,
  CssSourceFile,
  CssUsageIndex,
} from './css-census.ts';
export { lintUiLawFile, lintUiLaws, UI_LAW_RULES } from './ui-law-lint.ts';
export type {
  UiLawFile,
  UiLawFinding,
  UiLawOptions,
  UiLawReport,
  UiLawRuleId,
} from './ui-law-lint.ts';
