// The truth package's door: the names other packages import. Reach nothing else past it.
export { markOwner, reapNaming, runCmd } from './lib/run.ts';
export type { RunResult } from './lib/run.ts';
export { DEFAULT_SKIP_COPY, fastClone, fastCloneSync, removeCopy, writeMutatedFile } from './lib/fast-clone.ts';
export type { FastCloneOptions } from './lib/fast-clone.ts';
export { buildSchemataPatch, canUseSchemata, schemataEnv, schemataSafety } from './lib/schemata-hook.ts';
export type { SchemataSafety } from './lib/schemata-hook.ts';
export { BASELINE_CACHE_SCHEMA, BaselineDeduper, baselineKey, buildEnvDigest } from './lib/baseline-dedup.ts';
export { normalizeBaselineCommand, readCachedBaseline, serializeCachedBaseline } from './lib/baseline-dedup.ts';
export type { BaselineKind, CachedBaseline, DeduperStats, EnvDigestInputs } from './lib/baseline-dedup.ts';
export { canonicalize, canonicalString, recordEffect, runHoldoutGate } from './holdout-gate.ts';
export type {
  CanonicalJson,
  EffectEvent,
  FsEffectEntry,
  HoldoutCase,
  HoldoutFailureCode,
  HoldoutFailureDetail,
  HoldoutGenerator,
  HoldoutLimits,
  HoldoutReport,
  HoldoutSpec,
  HoldoutTarget,
} from './holdout-gate.ts';
export { harnessVerdict, notEnded } from './lib/harness.ts';
export { greensFile } from './lib/greens.ts';
export type { CleanRun } from './lib/greens.ts';
export { LINKED, SKIP_COPY, treeSha } from './lib/tree.ts';
export { ASSERTION_FAILURE, failedOnAssertion, INFRA_FAILURE, killedByAssertion, ON_ASSERTION } from './lib/kill.ts';
export { proveCosts } from './lib/prove-cost.ts';
export { normalizeSource } from './lib/strip.ts';
export { globRx, inputsSha, matchesAny, sha256, walk } from './lib/inputs.ts';
export { ARID_RULES, changedLines, learnArid, planMutants, toMutantRows } from './lib/mutants-on-diff.ts';
export type { AridRule, DiffLine, Plan, PlannedMutant, PlanOptions } from './lib/mutants-on-diff.ts';
export { Experiment, fingerprint, firstDiff } from './lib/rewrite-parity.ts';
export type { ExperimentOptions, Mismatch, ParityReport } from './lib/rewrite-parity.ts';
export {
  assertDistinctShadowBinaries,
  assertNonVacuousMatch,
  buildConformanceLock,
  classifyTestTiers,
  isVacuous,
  nonVacuousMatch,
  scanProdStubs,
  verifyConformanceLock,
} from './reality-gates.ts';
export type { ParityVerdict, RealityFinding, ShadowTarget, TestTier, TestTierReport } from './reality-gates.ts';
export { inspect as inspectEveryTestRuns } from './bin/siso-every-test-runs.ts';
export type { Report as EveryTestRunsReport } from './bin/siso-every-test-runs.ts';
export { ledgerOf, LEDGER_STATUSES, MIN_RETIRE_WHY, probeKey } from './feature-parity.ts';
export type { Inventory, LedgerEntry, LedgerKind, LedgerReport, LedgerStatus, ProbeResult, RetiredWhy } from './feature-parity.ts';
export { evaluateMutantRun, judgeAnswer, negatedRefusal, probeAgrees } from './truth-rules.ts';
export type { MutantGateReport, MutantOutcome, TruthAnswerKind } from './truth-rules.ts';
export {
  EGRESS_TRAP_SCHEMA,
  EgressRefusedError,
  UNMAPPED_REFUSED,
  extractFetchTarget,
  extractHttpTarget,
  extractTlsTarget,
  installEgressTrap,
  isHostAllowed,
  isLoopbackHost,
  normalizeHost,
  withEgressTrap,
} from './egress-trap.ts';
export type {
  EgressAllowPolicy,
  EgressChannel,
  EgressEvent,
  EgressTrapHandle,
  EgressTrapOptions,
  EgressTrapSummary,
  ExtractedTarget,
} from './egress-trap.ts';
export { runEgressTrapCli } from './bin/siso-egress-trap.ts';
export type { EgressCliIo } from './bin/siso-egress-trap.ts';
export {
  CHAOS_REPORT_SCHEMA,
  ChaosFaultError,
  FAULT_PROFILES,
  createChaosClock,
  createFaultController,
  createLedgerChaosTarget,
  createResourceTracker,
  runChaosGate,
  stateHash,
} from './fault-injection.ts';
export type {
  BuiltinLedgerMode,
  ChaosClock,
  ChaosFaultCode,
  ChaosFaultErrorInit,
  ChaosGateOptions,
  ChaosOutcome,
  ChaosReport,
  ChaosResourceTracker,
  ChaosTarget,
  FaultController,
  FaultPoint,
  FaultProfileConfig,
  FaultProfileId,
  FaultRunResult,
  InvariantCheckResult,
  InvariantVerdict,
  LedgerTransferSpec,
  SteadyStateInvariantId,
} from './fault-injection.ts';
export {
  PRODUCT_GATE_DOMAINS,
  PRODUCT_INTEGRITY_SCHEMA,
  REGULATED_VERTICALS,
  auditAnalyticsContract,
  auditContentDistribution,
  auditLocalizationParity,
  auditProductIntegrity,
  auditRegulatedTrades,
  parseProductIntegrityInput,
  parseProductIntegrityJson,
} from './product-integrity.ts';
export type {
  AgeGateConfig,
  AgeVerificationMethod,
  AnalyticsContractInput,
  AnalyticsEventSample,
  AnalyticsEventSchema,
  AnalyticsFunnelSpec,
  AnalyticsPropertySpec,
  AnalyticsPropertyType,
  CheckoutPriceLine,
  CheckoutPricingConfig,
  ContentDistributionInput,
  ContentPageSpec,
  LicenseGateConfig,
  LocalizationParityInput,
  OpenGraphMeta,
  PriceLineKind,
  ProductDomainReport,
  ProductFinding,
  ProductFindingCode,
  ProductFindingSeverity,
  ProductGateDomain,
  ProductIntegrityInput,
  ProductIntegrityReport,
  ProductVerdict,
  RegulatedCatalogItem,
  RegulatedTradesInput,
  RegulatedVertical,
  UiSourceSnippet,
} from './product-integrity.ts';
