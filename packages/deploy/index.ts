// The deploy door. Other packages import from here, never from the files behind it.
//   release gate     pure state machine with a three-level kill switch, held to the machine proved in formal/release-core
//   pull deploy      the $0 GitHub-Releases pull deploy: signed manifest, pinned SHA-256, blue/green swap, auto-rollback
//   sandbox, trace   bwrap sandbox (gcp spot fallback) and the ftrace-keyed test cache
//   shadow           read-only traffic mirror and its normalized money/schema diff
//   release receipt  may exactly this commit go live: one signed record of the test run, refused unless complete, fresh and real
//   action cache     one cache over slot, shared and signed remote tiers (ADR-012)
//   flight recorder  a bounded, redacted ring of runtime events, and the regression test it writes after a crash
//   media double     a loopback MediaMTX double (RTMP handshake + byte/hash accounting) or the real binary, fixtures replayed (U14)
export { activeLevels, broken, CONFIG_LIMITS, createGate, DRIFT_CAP, enabled, FORWARD, HB_LIMIT, initial, INVARIANTS, KILL_OFF, KINDS, killedFor, loadReleaseConfig, parseReleaseConfig, SAFE_CONFIG, SPEC_TARGET, step, syncKillSwitch, WAYS_BACK } from './release-gate.ts';
export type { ConfigLoad, Context, Event, Fault, Fence, Gate, KillSwitch, Kind, ReleaseConfig, State, Step, Target } from './release-gate.ts';
export { askReleaseCrashCore, decideReleaseCrash, isReleaseFrameValid, releaseFrameChecksum } from './release-crash.ts';
export type { ReleaseCrashAnswer, ReleaseCrashDiskState, ReleaseCrashInput } from './release-crash.ts';
export { fetchWithRetry, parseDeployConfig, pollOnce as pullDeploy, rollback as pullDeployRollback, withDeployEvent } from './pull-deploy.ts';
export type { DeployConfig, PollResult } from './pull-deploy.ts';
export { SANDBOX_NODE, bwrapAvailable, chooseSandbox, runInSandbox } from './bwrap-sandbox.ts';
export { inputsKey, parseTrace, runTraced } from './traced-cache.ts';
export { diffSamples, renderNginxMirror, renderShadowWorker, shadowDiff as shadowMirror } from './swarm-and-shadow.ts';
export { assertLoopback, checkFixture, fixtureOf, loadFixture, LOOPBACK, parseEvents, renderConfig, sha256Hex, SRT_PAYLOAD, summarize, syntheticRecording, validateConfigText } from './mediamtx-double.ts';
export type { DoubleConfig, EventType, Fixture, MediaEvent, Proto, Summary } from './mediamtx-double.ts';
export { findBinary, replayFixture, startHarness } from './mediamtx-loopback.ts';
export { evaluateReleaseReceipt, signReleaseRun } from './release-receipt.ts';
export type { ReleaseRun, ReleaseStep, ReleaseWanted, SignedRelease } from './release-receipt.ts';
export { admitOwnership, OwnershipLedger, signBornOnTarget, signDrainReceipt, transitionOwnership } from './cutover-ownership.ts';
export type { CutoverRequest, CutoverSide, CutoverState, DrainReceipt, OwnershipKeys, OwnershipRecord, TargetAttestation } from './cutover-ownership.ts';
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
export { runMultistreamGate } from '../scar-promote/vaccines/index.ts';
export type { MultistreamEvidence } from '../scar-promote/vaccines/index.ts';
export { EGRESS_TRAP_PATH, ORIGINAL_HOST_HEADER, normalizeProbeFindings, parseEgressLog, runProdBootProbe } from './prod-boot-probe.ts';
export type { ProbeConfig, ProbeEvent, ProbeFinding, ProbeResult, ProbeTransport } from './prod-boot-probe.ts';
export { validateScenario } from './toxiproxy-chaos.ts';
export {
  ACTION_CACHE_SCHEMA, computeActionKey, createActionCacheFabric, evictLru, fabricModeFromEnv, publishImmutable, signedRemoteTier,
} from './action-cache-fabric.ts';
export type {
  ActionCacheFabric, ActionSpec, EvictReport, FabricHit, FabricLookup, FabricMode, FabricOptions, FabricWrite, LinkFn, RemoteTier, SignedRemoteOptions,
  Tier, TierMiss,
} from './action-cache-fabric.ts';
export { createFlightRecorder, emitReplayTest, FLIGHT_BUNDLE_SCHEMA, FLIGHT_KINDS, parseFlightBundle, REDACTED, redactFlightData } from './flight-recorder.ts';
export type {
  FlightBundle, FlightEvent, FlightEventInput, FlightKind, FlightRecorder, FlightRecorderOptions, FlightRedactor, FlightValue, ReplayTestOptions,
} from './flight-recorder.ts';
export { evaluateBedrockLiveGuard, runBedrockLiveGuard } from './release-box-guard.ts';
export type {
  LiveGuardAction, LiveGuardBlastRadius, LiveGuardHostTelemetry, LiveGuardProbeAdapter, LiveGuardRequest, LiveGuardStatus,
  LiveGuardSurfacePolicy, LiveGuardVerdict,
} from './release-box-guard.ts';
export { evaluateRestoreDrill, evaluateWalkGate, oppositeSlot, planAtomicSlotSwitch, selectPrunableReleases } from './release-box.ts';
export type {
  AtomicSlotSwitchInput, AtomicSlotSwitchPlan, ReleaseBoxLockState, ReleaseSlot, RestoreDrillInput, RestoreDrillVerdict,
  StandbyHealthProbe, WalkGateInput, WalkGateVerdict, WalkJourneyStep,
} from './release-box.ts';
