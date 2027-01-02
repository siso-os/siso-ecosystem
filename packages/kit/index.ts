// The kit's front door: stamp a repo from siso-bedrock (init, sync), hold it to the kit (doctor, verify) and the five
// federated laws. bin/siso-kit.ts is the command line; .agents/siso-kit.ts (stamped) launches it from a consumer repo.
// ratchet-codemod: a new lint rule enters a client repo as a baseline that only shrinks, with its regex codemod (U22).
export { doctor, init, KIT_ROOT, kitFiles, kitFindings, lint, LOCK, LOCK_SCHEMA, main, readLock, seedFiles, sync, typecheck, verify } from './kit.ts';
export type { DoctorOptions, KitLock, KitParams, RepoKind, Stamp, SyncReport, VerifyOptions, VerifyResult } from './kit.ts';
export { BOOT_FILES, checkLaws, LIMITS, repoFiles, ROLES, shardOf } from './laws.ts';
export type { LawFinding, Role } from './laws.ts';
export { adoptRule, BASELINE_FILE, checkRatchet, countViolations, parseBaseline, planCodemod, readTree, runSync as ratchetSync, serializeBaseline, shrinkBaseline, syncFiles, treeDigest, validateRules, writeInside } from './ratchet-codemod.ts';
export type { Baseline as RatchetBaseline, Counts as RatchetCounts, Edit as CodemodEdit, Regression as RatchetRegression, Rule as RatchetRule, SyncInput, SyncResult } from './ratchet-codemod.ts';
export { addGraftModule, GRAFT_LOCK, GRAFT_SCHEMA, GRAFTABLE_MODULES, offerGraftEdits, scanBrownfieldRepo, upgradeGraftModules } from './adopt.ts';
export type { AdoptScanReport, GraftConflict, GraftFrom, GraftLockFile, GraftModuleSpec, GraftUpgrade, ScanCounts } from './adopt.ts';
export { checkUpdates, deliverEdge, deliverMain, edgeRef } from './auto-update.ts';
export type { CheckReport, DeliverOptions, DeliverResult, EdgeRef, UpdateFinding, UpdateOptions } from './auto-update.ts';
export { installMachineGuard, machineGuardDir } from './machine-guard.ts';
export type { MachineGuard } from './machine-guard.ts';
export { upgradeModulesByPr } from './module-pr.ts';
export type { ModulePr } from './module-pr.ts';
export { main as autoupdateMain } from './bin/siso-autoupdate.ts';
export { runCrater } from './crater.ts';
export type { CraterCheck, CraterResult } from './crater.ts';
export { readGoldConfig, runGoldGate, runStaticGoldChecks } from './gold-gate.ts';
export type { GoldConfig, GoldReport, GoldRunOptions } from './gold-gate.ts';
export { TOOLCHAIN, defaultProbe, installHint, main as toolchainMain, probeToolchain, requireTools, toolchainReport } from './toolchain.ts';
export type { LicenseFence, ProbeResult, ToolProbeFn, ToolSpec, ToolStatus, ToolchainTrack } from './toolchain.ts';
export {
  PATCH_SCHEMA, applyPatchesToDisposableCopy, buildReturnPathPacket, parseHomeSums,
  reconcilePatchesWithHomeSums, sha256Bytes, validatePatchManifest, verifyAndApplyPatchContent,
} from './patch-rail.ts';
export type {
  AppliedPatch, ApplyOptions, HomeSum, PatchError, PatchErrorCode, PatchFailure, PatchManifest,
  PatchOutcome, PatchReceipt, Reconciliation, Replacement, ReturnPathHit, ReturnPathOptions,
  ReturnPathPacket, ReturnPathResult,
} from './patch-rail.ts';
export { checkBrandAllowRatchet, evaluateReleaseAudience, parsePartnerLedger } from './provenance-gate.ts';
export type {
  PartnerLedger, PartnerPair, ProvenanceClass, RatchetVerdict, ReleaseCode, ReleaseFile,
  ReleaseFinding, ReleaseInput, ReleaseVerdict,
} from './provenance-gate.ts';
export {
  LEASHES, SlotValidationError, createSlotRegistry, evaluatePolicy, mergeAccessTable, validateHostSlots,
} from './extension-slots.ts';
export type {
  AccessExtensionSlot, AccessRow, AccessTable, AgentBudgetSlot, AskProviderSlot, AtlasPanelSlot,
  AuthAppSlot, ErpColumn, HostSlotRegistry, HostSlotsConfig, HostSlotsOptions, HostTestSuiteSlot,
  Leash, PolicyHooksSlot, PolicyQuestion, RegionConfigSlot, RoleAgentSlot, SlotContext,
  SlotFinding, SlotFindingCode, WebhookSlot,
} from './extension-slots.ts';
export {
  DEFAULT_EOL_CALENDAR,
  DEFAULT_HIGH_RISK_DOMAINS,
  DEFAULT_MAX_COMMITS_BEHIND,
  DEFAULT_MAX_DAYS_STALE,
  DEFAULT_MAX_FLAG_AGE_DAYS,
  DEFAULT_WARN_DAYS,
  PERMISSIVE_SPDX_LICENSES,
  RELEASE_LIFECYCLE_SCHEMA,
  auditFeatureFlags,
  auditForkUpkeep,
  auditReleaseLifecycle,
  auditRuntimeEol,
  extractFlagReferencesFromSource,
  extractRuntimeObservationsFromFiles,
  parseForkManifest,
} from './release-lifecycle.ts';
export type {
  EolCalendarEntry,
  FeatureFlagDomain,
  FeatureFlagKind,
  FeatureFlagReference,
  FeatureFlagRisk,
  FeatureFlagSpec,
  FeatureFlagsInput,
  ForkSpec,
  ForkUpkeepInput,
  LifecycleDomain,
  LifecycleDomainResult,
  LifecycleFinding,
  LifecycleFindingCode,
  LifecycleSeverity,
  ReleaseLifecycleInput,
  ReleaseLifecycleReport,
  RepoConfigFile,
  RuntimeEolInput,
  RuntimeObservation,
} from './release-lifecycle.ts';
export { applyUpgradeHeld, mayHoldOnUpgrade, UPGRADE_HELD } from './upgrade-held.ts';
