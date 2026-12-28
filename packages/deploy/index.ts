// The deploy door. Other packages import from here, never from the files behind it.
//   release gate     pure state machine with a three-level kill switch, held to the machine proved in formal/release-core
//   pull deploy      the $0 GitHub-Releases pull deploy: signed manifest, pinned SHA-256, blue/green swap, auto-rollback
//   sandbox, trace   bwrap sandbox (gcp spot fallback) and the ftrace-keyed test cache
//   shadow           read-only traffic mirror and its normalized money/schema diff
//   release receipt  may exactly this commit go live: one signed record of the test run, refused unless complete, fresh and real
//   media double     a loopback MediaMTX double (RTMP handshake + byte/hash accounting) or the real binary, fixtures replayed (U14)
export { activeLevels, broken, CONFIG_LIMITS, createGate, DRIFT_CAP, enabled, FORWARD, HB_LIMIT, initial, INVARIANTS, KILL_OFF, KINDS, killedFor, loadReleaseConfig, parseReleaseConfig, SAFE_CONFIG, SPEC_TARGET, step, syncKillSwitch, WAYS_BACK } from './release-gate.ts';
export type { ConfigLoad, Context, Event, Fault, Fence, Gate, KillSwitch, Kind, ReleaseConfig, State, Step, Target } from './release-gate.ts';
export { askReleaseCrashCore, decideReleaseCrash, isReleaseFrameValid, releaseFrameChecksum } from './release-crash.ts';
export type { ReleaseCrashAnswer, ReleaseCrashDiskState, ReleaseCrashInput } from './release-crash.ts';
export { fetchWithRetry, parseDeployConfig, pollOnce as pullDeploy, rollback as pullDeployRollback, withDeployEvent } from './pull-deploy.ts';
export type { DeployConfig, PollResult } from './pull-deploy.ts';
export { SANDBOX_NODE, bwrapAvailable, chooseSandbox, runInSandbox } from './bwrap-sandbox.ts';
export { runTraced } from './traced-cache.ts';
export { diffSamples, renderNginxMirror, renderShadowWorker, shadowDiff as shadowMirror } from './swarm-and-shadow.ts';
export { assertLoopback, checkFixture, fixtureOf, loadFixture, LOOPBACK, parseEvents, renderConfig, sha256Hex, SRT_PAYLOAD, summarize, syntheticRecording, validateConfigText } from './mediamtx-double.ts';
export type { DoubleConfig, EventType, Fixture, MediaEvent, Proto, Summary } from './mediamtx-double.ts';
export { findBinary, replayFixture, startHarness } from './mediamtx-loopback.ts';
export { evaluateReleaseReceipt, signReleaseRun } from './release-receipt.ts';
export type { ReleaseRun, ReleaseStep, ReleaseWanted, SignedRelease } from './release-receipt.ts';
export { evaluateCutoverEvidence, evaluateRestartContinuity } from '../rewrite-gates/index.ts';
export type {
  CutoverInput,
  EntryClass,
  GateVerdict,
  ReceiverSample,
  RegistryEntry,
  RestartInput,
  SettingDisposition,
  StepReceipt,
} from '../rewrite-gates/index.ts';
export type { Harness as MediaHarness, HarnessOptions as MediaHarnessOptions, ReplayOptions as MediaReplayOptions, ReplayResult as MediaReplayResult, Stats as MediaStats } from './mediamtx-loopback.ts';
export { runMultistreamGate } from '../vaccines/index.ts';
export type { MultistreamEvidence } from '../vaccines/index.ts';
export { EGRESS_TRAP_PATH, ORIGINAL_HOST_HEADER, normalizeProbeFindings, parseEgressLog, runProdBootProbe } from './prod-boot-probe.ts';
export type { ProbeConfig, ProbeEvent, ProbeFinding, ProbeResult, ProbeTransport } from './prod-boot-probe.ts';
export {
  evaluateDeadmanIndependence,
  isProviderBodyOk,
  parseRetryAfterMs,
  planOutboxDeliveries,
} from './deadman-worker/delivery.core.ts';
export type {
  DeadmanConfig,
  DeadmanIndependenceReport,
  DeliveryAction,
  DeliveryPlan,
  LastDeliveryAttempt,
  OutboxItem,
  PlannerOptions,
} from './deadman-worker/delivery.core.ts';
export {
  computeKeysSha256,
  PROMOTION_RECEIPT_SCHEMA,
  verifyPromotionReceipt,
  verifyPromotionReceiptFile,
  writePromotionReceiptExclusive,
} from './promotion-receipt.ts';
export type {
  ExclusiveWriteResult,
  PromotionReceipt,
  PromotionReceiptExpectation,
  PromotionReceiptVerdict,
} from './promotion-receipt.ts';
export {
  evaluateBurnRateSlo,
  MULTI_WINDOW_BURN_SPECS,
  refuseQuietSlo,
  walLagSample,
} from './slo-engine.core.ts';
export type {
  BurnSeverity,
  BurnWindowId,
  BurnWindowObservation,
  BurnWindowSpec,
  BurnWindowVerdict,
  MultiWindowSloInput,
  MultiWindowSloReport,
  QuietSloRefusal,
  SloStatus,
  WalLagInput,
  WalLagSample,
  WindowCounts,
} from './slo-engine.core.ts';
