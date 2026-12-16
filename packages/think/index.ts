// Front door for Bedrock's Living Problem Graph, Prompting IR & Dispatch Guard, Reasoning Protocols, and GQ-023 Meter.
export { evaluateGraph, extractTaskSlice, lintGraph, simulateWhatIf, topBottlenecks } from './problem-graph.core.ts';
export type {
  AmplifiesEdge,
  ConflictsEdge,
  Criterion,
  DataBinding,
  DependsOnEdge,
  Grade,
  Level,
  LintFinding,
  DerivedNodeState,
  ProblemNode,
  TaskSlice,
  WhatIfResult,
} from './problem-graph.core.ts';
export { canonicalJson, compilePrompt, estimateTokens, evaluateDispatchGuard, promptGuardCli, sha256Hex, verifyAgentClaims } from './prompt-infra.ts';
export { checkRepoGuards } from './prompt-infra.ts';
export type { RepoGuardFinding } from './prompt-infra.ts';
export type {
  AgentReport,
  ArchetypeId,
  Claim,
  ClaimVerificationResult,
  CompiledPrompt,
  ContextSlice,
  DonePredicate,
  Effort,
  GuardDecision,
  GuardFacts,
  HostManifest,
  ModelFamily,
  PromptIR,
  TombstoneEntry,
} from './prompt-infra.ts';
export {
  validateCompetingHypotheses,
  validateCrossProviderReview,
  validateMuskCut,
  validatePhysicalFloor,
  validateProblemDecomposition,
} from './reasoning.core.ts';
export type {
  AchCell,
  CompetingHypothesesBody,
  CrossProviderReviewBody,
  MuskCutBody,
  PhysicalFloorBody,
  ProblemDecompositionBody,
  ProtocolFinding,
  ProtocolId,
} from './reasoning.core.ts';
export { gq023Cli, isMetaOnlyPath, measureGq023 } from './gq023-meter.ts';
export type { Gq023Report } from './gq023-meter.ts';
export { buildCorpusSlices, compileCorpusBrief, formatCorpusBrief, resolveCorpusDir } from './corpus-reasoner.ts';
export type { CorpusBrief, CorpusBriefOptions, CorpusHitItem } from './corpus-reasoner.ts';
export {
  EMPTY_LEDGER, LedgerError, appendDailyUsage, computeUtilisation, costPerAcceptedChange,
  isCalendarDay, isAccepted, parseChangeReceipts, parseLedgerJsonl, renderLedgerJsonl, shadowCostMinor,
} from './token-ledger.ts';
export type {
  AppendOutcome, AppendResult, ChangeReceipt, Correction, CostPerChangeOptions, CostPerChangeReport,
  DaySnapshot, LedgerErrorCode, LedgerRow, ModelRate, PriceCard, TokenLedger, UsageRow,
  UtilisationOptions, UtilisationReport, Window,
} from './token-ledger.ts';
export {
  ABSENCE_REASONS, REQUIRED_EVIDENCE, TRUTH_LEVELS, TRUTH_RANK, TruthUpgradeError,
  assertNoSilentTruthUpgrade, auditCatalogAbsence, auditDerivedVerdicts, auditTruthHeader,
  checkTruthTransition, deriveVerdict, isLocatorRef, isTruthLevel, locatorProblems,
  makeLocatorRef, normalizeBands, parseLocatorRef, sha256Hex as locatorSha256Hex,
  verifyAbsenceReceipt, verifyLocatorMember, verifyLocatorSlice, verifyRangeBytes,
} from './locator.ts';
export type {
  AbsenceCode, AbsenceFinding, AbsenceReason, AbsenceReceipt, AbsenceVerdict,
  AuditCode, AuditFinding, AuditOptions, AuditReport, Band, CatalogAbsenceCode,
  CatalogAbsenceFinding, ClaimFinding, EvidenceKind, LocatorCode, LocatorRef,
  LocatorVerdict, MemberRef, TruthClaim, TruthCode, TruthEvidence, TruthFinding,
  TruthLevel, TruthVerdict, VerdictItem,
} from './locator.ts';
export { discoverKvLintTargets, formatKvCacheReport, lintKvPrefixContent, lintKvPrefixRepo } from './kv-cache-lint.ts';
export type { KvCacheFinding, KvCacheLintOptions, KvCacheLintReport, KvKillerKind } from './kv-cache-lint.ts';
