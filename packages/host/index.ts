// The host door: read-only probes of the machine a check runs on. Tool lookup and version probes (a missing or
// broken tool is a status, never a silent pass), git reads that never write the index or run hooks, and a light
// TypeScript source walk (strip comments and strings, exports, imports, closures) shared by the lint and mutant tools.
export { askOnce, findHostTool, findOnPath, formatProbe, probeTool } from './tool-probe.ts';
export type { MiseInstall, ToolProbe, ToolStatus } from './tool-probe.ts';
export { keptRun, upwards } from './kept-run.ts';
export type { Said } from './kept-run.ts';
export { askGitHub, type Ask } from './github.ts';
export { checkoutTree, gitRead, revParseCommit, safeRepoPath } from './git-read.ts';
export { importClosures, isSourceTs, lineAt, moduleInfo, stripCode, TEST_FILE, walkTs } from './ts-source.ts';
export type { ModuleInfo } from './ts-source.ts';
export { assertSafeSandboxProject, BOX_PROFILES, buildCloudBoxPlan } from './cloud-box.ts';
export type { BoxPlan, BoxPlanOptions, BoxProfile, BoxSize } from './cloud-box.ts';
export {
  DiskInvariantError, INVARIANTS as DISK_INVARIANTS, executeCleanup, isActiveLock, isSensitiveFile,
  parseCleanupPolicy, planCleanup, systemGit,
} from './disk-invariants.ts';
export type {
  CandidateVerdict, CleanupPolicy, DryRunReceipt, ExecutionReceipt, GitResult, GitRunner,
  InvariantId as DiskInvariantId, PlanOptions, Refusal,
} from './disk-invariants.ts';
export { canonicalDiskFloor, FALLBACK_FLOOR_GIB, probeDisk } from './disk-probe.ts';
export type { DiskFloor, DiskProbe, DiskRun, DiskRunner } from './disk-probe.ts';
export { main as diskMain } from './bin/siso-disk.ts';
