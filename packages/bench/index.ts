// The bench pillar's front door: budgets in, timings and token weights out, breaches named by ID.
export {
  BenchUsageError, appendLedger, evaluateBudgets, loadBudgets, parseBudgets, percentile, runBenchmarks, tokensOf, treeSha, wordTokensOf,
} from './runner.ts';
export type { BenchResult, Budget, LedgerLine, Metric, Regression, RunOptions } from './runner.ts';
export { main as benchMain } from './bin/siso-bench.ts';
// v2 organism: auto-discovered probes across ten categories, measured readings, an append-only history and coverage.
export { generate as generateBenchManifest, sourceFiles as benchSourceFiles } from './auto-gen.ts';
export {
  allCategories as benchAllCategories, allCategoryIds as benchAllCategoryIds, categories as benchCategories,
  categoryIds as benchCategoryIds, higher, infraCategories as benchInfraCategories, isCategory, isRatchetCategory, lower,
  units as benchUnits,
} from './categories.ts';
export type {
  Category, InfraCategory, Manifest, Polarity, Probe, RatchetCategory, RatchetRecipe, Reading, Recipe, TelemetryRecipe,
  TelemetrySource, Unit,
} from './categories.ts';
export {
  RATCHET_SCHEMA, compareRatchet, evaluateRatchet, formatRatchetTable, loadRatchetRegistry, loadTelemetryMetrics,
  parseRatchetRegistry, probeRepoMetrics, saveRatchetRegistry, updateRatchet,
} from './ratchet.ts';
export type {
  MonolithProbe, PatternCountProbe, PatternCountTarget, RatchetDirection, RatchetEntry, RatchetEvaluation,
  RatchetMetricStatus, RatchetMode, RatchetRegistry, RatchetStatus, RegexNumberProbe, RepoProbeConfig, TriggerProbe,
} from './ratchet.ts';
export { coverage as benchCoverage } from './coverage.ts';
export { appendSnapshot, comparable, context as benchContext, multiplier, readHistory, sameMetric } from './history.ts';
export type { Context as BenchContext, Snapshot } from './history.ts';
export { measure as measureBench } from './measure.ts';
export { cli as benchMatrixCli, main as benchMatrixMain } from './matrix-cli.ts';
export { buildAudit, compareAudits, diagnoseItem, diagnoseText, formatAudit, parseTimingLog, SPEED_AUDIT_SCHEMA, speedAuditMain } from './speed-audit.ts';
export type { AuditedItem, CauseFinding, CauseId, SpeedAuditReport, SpeedDiffRow } from './speed-audit.ts';
export { formatSuiteScan, scanSuite, SUITE_SCAN_SCHEMA } from './scan-suite.ts';
export type { SuiteBucket, SuiteFinding, SuiteScanReport } from './scan-suite.ts';
export { buildBadges, emitBadges, formatAgentNdjson, formatHumanScorecard, parseUnifiedBenchArgs } from './unified.ts';
export { runUnifiedBench, UNIFIED_AGENT_SCHEMA, UNIFIED_BENCH_SCHEMA, unifiedBenchMain } from './unified.ts';
export type { AgentFixItem, BenchBadges, BenchHit, BenchMode, CeilingHit, DimensionFinding, DimensionId } from './unified.ts';
export type { DimensionScore, DimensionStatus, PartnerMetric, ShieldsBadge } from './unified.ts';
export type { UnifiedBenchArgs, UnifiedBenchOptions, UnifiedBenchScorecard } from './unified.ts';
export { ciBench, type CiBenchOptions, type CiBenchReport } from './ci-bench.ts';
export { ciBenchHtml, compareCiBench, ciBenchMarkdown, exportCiEval, fleetText, powerText, type FleetSections } from './ci-bench/report.ts';
export { computePowerScore, type PowerScore, type PowerScoreInput } from './ci-bench/power-score.ts';
export { ciCoverage, type Coverage } from './ci-bench/coverage.ts';
export { compareToOss, type VsOss } from './ci-bench/vs-oss.ts';
export { auditTestValue, type TestValueOptions } from './test-value.ts';
export {
  DEFAULT_COST_TABLE,
  DEFAULT_UNKNOWN_MS,
  discoverRepoTests,
  loadCostTable,
  mergeCosts,
  normalizeTestPath,
  parseTimings,
  predictLptSkew,
  resolveCostTablePath,
  updateCostsTable,
  type MergeCostsOptions,
  type MergeMode,
  type ShardSkewReport,
  type UpdateCostsOptions,
  type UpdateCostsResult,
} from './ci-costs.ts';
