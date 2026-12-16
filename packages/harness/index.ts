// The harness door: what an agent harness proves about itself, offline.
//   compaction canary  the pinned invariants a context compaction must keep, re-injected and verified after it (U04)
//   trace replay       a recorded tool-call trace replayed against a harness policy; a policy change that lets through
//                      what the old one blocked is a regression (U05)
export { assertManifest, DEFAULT_PINNED, describeVerdict, manifestDigest, reinject, renderCanary, validateManifest, verifyPostCompaction } from './compaction-canary.ts';
export type { DigestStatus, Finding as CanaryFinding, PinnedRule, Severity, Verdict as CanaryVerdict } from './compaction-canary.ts';
export { assertNoRegressions, assertPolicy, decide, diffPolicies, parseTrace, pathProtected, replay, replayJsonl } from './trace-replay.ts';
export type { Decision, EventKind, HarnessPolicy, Regression as TraceRegression, RegressionKind, Report, ReplayOptions as TraceReplayOptions, TraceEvent, Totals, Verdict as TraceVerdict, Wall } from './trace-replay.ts';
