// The test loop's door: the names bin/siso-test.ts and the tests import. Reach nothing else past it.
export { drop, HOST, lookup, runnerHash, saltOf, store } from './cache.ts';
export type { Platform, SaltParts } from './cache.ts';
export { affected, changedFiles, changedPaths, metadataGroup, MANIFESTS, siblingTests } from './changed.ts';
export { classify } from './classify.ts';
export type { Classified, Isolation } from './classify.ts';
export { attribute, childEnv, COMPILE_CACHE, FAST_START, invoke, isolationFlag, startFast, startFlags } from './exec.ts';
export type { FileResult, Invocation } from './exec.ts';
export { DEFAULT_GLOBS, discover, globRx } from './glob.ts';
export { makeGraph } from './graph.ts';
export { manifestCore, parseEvents, parseMemory, testGlobs } from './parse.ts';
export { lpt, plan, pool } from './plan.ts';
export { shardFiles, TEST_COSTS, testCosts } from './shard.ts';
export { formatHuman, slowest } from './report.ts';
export {
  CI_TELEMETRY_SCHEMA,
  estimateCompactTokens,
  formatCiTelemetry,
  formatSuiteTelemetry,
  formatCompactCheckResult,
  formatCompactTestResult,
  isCompactMode,
  telemetryFromCheck,
  telemetryFromSuite,
} from './compact-out.ts';
export type { CheckStepLike, CiTelemetry } from './compact-out.ts';
export { eventLine } from './reporter.ts';
export { loadMemory, saveMemory } from './memory.ts';
export { select } from './select.ts';
export { listTree, treeKey } from './tree-key.ts';
export type { TreeKey } from './tree-key.ts';
export { editedDuringRun, settle } from './settle.ts';
export { runSuite, sharesProcess, UsageError } from './suite.ts';
export type { FileReport, SuiteOptions, SuiteResult } from './suite.ts';
export { openHashes } from './state.ts';
export { findFtraceSource, nestedTracer, parseTrace, prepareTracer } from './trace.ts';
export { findWarpClockSource, parseWarpDebug, prepareWarpClock, warpClockEnv } from './warpclock.ts';
export type { WarpClock, WarpEnvOptions, WarpStats } from './warpclock.ts';
export { warpTest } from './warpclock-runner.ts';
export { default as ndjsonReporter } from './reporter.ts';
export { getArtifact, getSignedProof, normalizeKey, putArtifact, putSignedProof, readRemoteCacheEnv, signSigV4 } from './remote-cache.ts';
export type { RemoteCacheConfig, SignedRequest } from './remote-cache.ts';
export {
  canPublishProof,
  CI_PROOF_SCHEMA,
  CI_SIGNER_SCHEMA,
  keygenCiSigner,
  readCiSigner,
  readCiSigningKey,
  signProofEnvelope,
  verifyProofEnvelope,
} from './proof-envelope.ts';
export type { CiProofEnvelope, CiProofPayload, CiSigner } from './proof-envelope.ts';
export { localProofStore, r2ProofStore, readProofStore } from './proof-store.ts';
export type { ProofStore } from './proof-store.ts';
export { signManifest, verifyManifest, CI_MANIFEST_SCHEMA } from './manifest.ts';
export type { ProofAction, ProofActions, ManifestLookup } from './manifest.ts';
export { assessCacheability, VOLATILITY_CLASSES } from './volatility.ts';
export type { CacheabilityAssessment, VolatilityClass } from './volatility.ts';
export { CI_MANIFEST_V2_SCHEMA, mintManifestV2, signManifestV2, verifyManifestV2 } from './manifest.ts';
export type { ManifestContext, ManifestPlan, ManifestV2, InputSpec, TracedAction } from './manifest.ts';
export { publishTrunkManifest, requireTrunkSigner } from './trunk.ts';
export { inputDigester, manifestContext } from './cache.ts';
export { oldTools } from './old-tools.ts';
export {
  ALL_REQUIRED_CHECKS_MASK,
  CHECK_BITS,
  CI_PROOF_V2_SCHEMA,
  evaluateCheckRunV2,
  findSelfEditLockout,
  hashVerdicts,
  isValidUtcDay,
  receiptKeyV2,
  verifyCiProofV2,
} from './ci-proof-v2.ts';
export type {
  CiProofV2Envelope,
  CiProofV2Expectation,
  CiProofV2Payload,
  GitHubCheckRunPayload,
  VerifyV2FailureReason,
  VerifyV2Result,
} from './ci-proof-v2.ts';
export {
  buildNamingQuery,
  diskReader,
  FACT_INDEX_SOURCES,
  filesNaming,
  filesNamingJs,
  filesNamingNative,
  findFactIndexBin,
  isFactCodeFile,
  isFactTestFile,
  isNativeBinFresh,
  testsNamingRows,
} from './fact-index.ts';
export type {
  ClosureRow,
  NamingChange,
  NamingQuery,
  NativeFactOptions,
  RootedReader,
} from './fact-index.ts';
export {
  buildSymbolMap,
  executedLines,
  explicitChanges,
  gitBaseShas,
  gitChanges,
  hunkLines,
  parseUnifiedDiff,
  readSymbolMap,
  repoRoot,
  selectSymbolTests,
  SYMBOL_MAP_SCHEMA,
  symbolCacheDir,
  toRanges,
  writeSymbolMap,
} from './symbol-select.ts';
export type {
  BuildOptions,
  BuildRun,
  Change,
  CoverEntry,
  LineRange,
  SelectInput,
  SymbolMap,
  SymbolSelection,
  TestEntry,
} from './symbol-select.ts';
export { TEST_VALUE_SCHEMA, rankAndPruneTests } from './test-value.ts';
export type {
  TestValueInvariants,
  TestValueOptions,
  TestValueRecord,
  TestValueReport,
  TestValueScore,
} from './test-value.ts';
export { runTestValueCli } from './bin/siso-test-value.ts';
export type { TestValueCliIo } from './bin/siso-test-value.ts';
export { runPureBatch } from './pure-batch.ts';
export type { PureBatchOptions, PureBatchResult } from './pure-batch.ts';
export { scanPurity } from './pure-scan.ts';
export type { Purity } from './pure-scan.ts';
export { runIsolated } from './module-isolator.ts';
export type { SharedOptions } from './module-isolator.ts';
export { warmPool } from './zygote-worker.ts';
export type { WarmPool, WarmPoolOptions } from './zygote-worker.ts';
export {
  DEFAULT_SHADOW_BPS, judgeShadow, SHADOW_CANARY_DIVISOR, shadowCanary, shadowSample,
} from './selection-audit.ts';
export type { ShadowRun, ShadowSplit, ShadowVerdict } from './selection-audit.ts';
export {
  aggregate, envDigest, lookupReceipt, manifestHolds, OBSERVE_HOOK, observerEnv, parseObsLog, prekeyOf, readObsLogs, recordReceipt,
} from './observed-cas.api.ts';
export type { HoldsOptions, Manifest as ObservedManifest, ObsLog, Observed } from './observed-cas.api.ts';
export {
  askedTests, browserRegistration, definePartition, partsBelowFloor, shortParts, surfaceTestsFor, surfaceUses,
} from './screen-impact.ts';
export type { Partition, SurfaceConfig, SurfaceUses } from './screen-impact.ts';
export {
  applyFaultToCdpPage, assertLoopbackUpstream, BROWSER_FAULTS_SCHEMA, buildCdpFailRequest, buildCdpFaultCommands,
  buildCdpFulfill503, buildCdpRestoreCommands, buildDeviceRevokedInitScript, createBrowserFaultProxy,
  createFaultController, faultMatchesUrl, parseFaultSpec, resolveBusy503Response, runBrowserFaultsCli, runLoopbackSelfTest,
} from './browser-faults.api.ts';
export type {
  BrowserFault, BrowserFaultController, BrowserFaultProxy, BrowserFaultProxyOptions, BrowserFaultsIo, Busy503Fault,
  CdpCommand, CdpFaultFields, CdpFaultPage, CutNetworkFault, CutNetworkMode, DeviceRevokedFault, DeviceRevokedReason,
  FaultEvent, FaultEvidence, RevokableDevice, SlowLinkFault,
} from './browser-faults.api.ts';
