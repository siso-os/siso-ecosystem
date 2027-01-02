// Front door for UI verification gates: dev-fuzz-guard (origin safety), Bombadil, odiff, CSP lint, and agent-browser.
export { loadAuthHeaders, parseHeaderSpec, readCookieFileLines } from './auth-headers.ts';
export type { ParsedHeader } from './auth-headers.ts';
export { assertDrillOrigin, assertLoopbackOrigin as assertGuardLoopbackOrigin, buildCommand, classifyOrigin } from './dev-fuzz-guard.ts';
export type { OriginKind, Plan as FuzzPlan, Verdict as OriginVerdict } from './dev-fuzz-guard.ts';
export { exportOpenApi, s as openApiSchema, schemathesisCommand, validateOpenApi } from './openapi-export.ts';
export type {
  ExportInput as OpenApiExportInput, Method as OpenApiMethod, RouteDef as OpenApiRouteDef,
  Routes as OpenApiRoutes, Schema as OpenApiSchema,
} from './openapi-export.ts';
export { formatDoorReport, runDoorTester, sendLoopback } from './door-tester.ts';
export type {
  DoorActorSpec, DoorFault, DoorRecordSpec, DoorReport, DoorRoleSpec, DoorSpoiledAuth, DoorTargetSpec, ExactRequest,
  NotMeasuredRoute,
} from './door-tester.ts';
export { LeakScanner } from './door-payloads.ts';
export type { AttackFamily, DoorPayload, HttpAnswer, LeakHit, Outcome as DoorOutcome, Severity as DoorSeverity } from './door-payloads.ts';
export { runDoorTesterCli } from './bin/siso-door-tester.ts';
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
export { isWaiting } from './cut-off.core.ts';
export { formatCutReport, mayVisit, runCutOff, type Cut, type CutFinding, type CutReport } from './cut-off.ts';
export { openChrome } from './chrome.ts';
export type { Browser, CdpFields, CdpPage, Page, PageRequest, PageSize } from './chrome.ts';
export {
  applyFaultToCdpPage, assertLoopbackUpstream, BROWSER_FAULTS_SCHEMA, buildCdpFailRequest, buildCdpFaultCommands,
  buildCdpFulfill503, buildCdpRestoreCommands, buildDeviceRevokedInitScript, createBrowserFaultProxy,
  createFaultController, faultMatchesUrl, parseFaultSpec, resolveBusy503Response, runBrowserFaultsCli, runLoopbackSelfTest,
} from '../testloop/browser-faults.api.ts';
export type {
  BrowserFault, BrowserFaultController, BrowserFaultProxy, BrowserFaultProxyOptions, BrowserFaultsIo, Busy503Fault,
  CdpCommand, CdpFaultFields, CdpFaultPage, CutNetworkFault, CutNetworkMode, DeviceRevokedFault, DeviceRevokedReason,
  FaultEvent, FaultEvidence, RevokableDevice, SlowLinkFault,
} from '../testloop/browser-faults.api.ts';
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
  checkBlankGuard, checkBlankGuardPair, DEFAULT_BLANK_THRESHOLD, DOM_ATTESTED_BLANK_THRESHOLD, hasDomAttestation, measureDominantColor,
} from './blank-guard.ts';
export type {
  BlankGuardImageStats, BlankGuardOptions, BlankGuardPairResult, BlankGuardSide, BlankGuardSideResult, DomAttestation,
} from './blank-guard.ts';
export {
  extractAnimationNames, extractImportTargets, extractSelectorTokens, extractVarRefs, hasVendorPseudo,
  isLayerOrderStatement, parseCss, splitSelectorList,
} from './css-parse.ts';
export type {
  CssAtRuleNode, CssDeclarationNode, CssNode, CssRuleNode, CssSelectorSpan, CssStylesheet, SelectorTokens,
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
export {
  crc32,
  createPixelWorker,
  decodePng,
  diffImages,
  dominantShare,
  encodePng,
  forceNativeEnabled,
  NATIVE_CRC_THRESHOLD,
  NATIVE_PIXEL_THRESHOLD,
  nativeCrc32,
  nativeDiffImages,
  nativeDominantShare,
  nativeFilterRgba,
  nativeUnfilterToRgba,
  PIXEL_DIFF_CRATE_DIR,
  PNG_FILTERS,
  PngError,
  resetPixelDiffNativeCache,
  resolvePixelDiffBinary,
  vacuity,
} from './pixel-diff.ts';
export type {
  DiffOptions,
  DiffResult,
  NativeDiffResult,
  NativeUnfilterResult,
  PixelBox,
  PixelDiffResolveOptions,
  PixelRefusal,
  PixelWorker,
  PngFilter,
  RgbaImage,
} from './pixel-diff.ts';
export {
  BLANK_SHARE,
  blankVerdict,
  DEFAULT_THRESHOLD_PCT,
  EMPTY_LAYOUT_PROBE,
  EMPTY_PAGE_EVENTS,
  findOffLoopbackUrls,
  formatPixelJudgement,
  healthIssues,
  judgePixels,
  landmarkDiffs,
  LAYOUT_PROBE_SCRIPT,
  makeJudgeSide,
  pairBlankShare,
  parseJudgeProbePayload,
  parseLayoutProbe,
  pixelSha256,
  SPARSE_BLANK_SHARE,
} from './pixel-judge.ts';
export type {
  BlankVerdict,
  HealthIssueCode,
  JudgeSide,
  JudgeSideInput,
  LandmarkIssueCode,
  LayoutLandmark,
  LayoutProbe,
  PageHealthEvents,
  PixelJudgement,
  PixelJudgeFinding,
  PixelJudgeIssue,
  PixelJudgeOptions,
  PixelJudgeReasonCode,
  PixelJudgeVerdict,
} from './pixel-judge.ts';
export {
  analyzeUiImpact,
  assertLoopbackOrigin,
  blockReason,
  classifyAccepted,
  classifyPageImpact,
  comparePress,
  compareShots,
  compareVerdict,
  contentSha256,
  cut,
  DEFAULT_BLOCKED_WORDS,
  DEFAULT_LIMITS,
  DEFAULT_VIEWPORTS,
  determinismInitScript,
  ESCAPE,
  EVERY_LIMITS,
  explorePage,
  FILL,
  formatPressReport,
  frameOf,
  hashEntryMap,
  isLoopbackRequestUrl,
  isUiInputPath,
  NetIdle,
  normalizePages,
  pageWords,
  pressAll,
  PressPage,
  readAccepted,
  signedOut,
  spot,
  stepName,
  thingFor,
  told,
  walkTo,
} from './press/index.ts';
export type {
  AcceptedDifference,
  AcceptedRow,
  AnalyzeUiImpactOptions,
  ClassifyPageImpactInput,
  ComparePressOptions,
  ComparePressReport,
  CompareVerdict,
  CutoffIssue,
  DialogState,
  DiffRow,
  DomSummary,
  FailedRequest,
  Found,
  ImpactRule,
  Limits,
  NotMeasuredPage,
  OmittedControl,
  OmittedReason,
  PageCoverageStatus,
  PagePressReport,
  PageTarget,
  PressAllOptions,
  PressBlockPolicy,
  PressEffect,
  PressFault,
  PressFaultCode,
  PressPageOptions,
  PressReport,
  PressViewport,
  Screen,
  SeenStep,
  Shot,
  Slice,
  Step,
  Target,
  UiImpactReport,
  Visitor,
} from './press/index.ts';
