// Shared vocabulary for the 3-tier (global -> client -> slice) agent kit; reuses rewrite-gates report shape.
export type { Finding, GateReport } from '../rewrite-gates/index.ts';
export type RepoVisibility = 'private' | 'public-mit';
export const REPO_VISIBILITIES: readonly RepoVisibility[] = ['private', 'public-mit'];
export type AdapterPolicy = 'adopted' | 'optional' | 'forbidden';
export type AdapterId = 'beads' | 'entire' | 'git-ai' | 'openspec' | 'claude-mem' | 'familiar';
export const ADAPTER_IDS: readonly AdapterId[] = ['beads', 'entire', 'git-ai', 'openspec', 'claude-mem', 'familiar'];
export type HarnessTarget = 'claude' | 'codex' | 'antigravity' | 't3';
export const HARNESS_TARGETS: readonly HarnessTarget[] = ['claude', 'codex', 'antigravity', 't3'];
export type KitLayer = 'global' | 'client' | 'slice';
export const KIT_LAYERS: readonly KitLayer[] = ['global', 'client', 'slice'];

export interface AdapterSpec {
  readonly id: AdapterId; readonly upstream: string; readonly license: string; readonly cli: string; readonly probeArgs: readonly string[]
  readonly artifacts: readonly string[]; readonly policy: AdapterPolicy; readonly rejectionReason?: string; readonly privateRepoOnly: boolean
  readonly privateLocalOnly: boolean; readonly purpose: string
}
export interface AgentKitLock {
  readonly schema: typeof LOCK_SCHEMA; readonly kitVersion: string; readonly ref: string; readonly previousVersion?: string
  readonly clientPrefix?: string
  readonly layers: readonly KitLayer[]; readonly harnessTargets: readonly HarnessTarget[]; readonly repoVisibility: RepoVisibility
  readonly enabledAdapters: readonly AdapterId[]; readonly files: Readonly<Record<string, string>>
}

export const LOCK_SCHEMA = 'siso.agent-kit-lock/1';
export const LOCK_FILE = 'agent-kit.lock';
export const MANIFEST_SCHEMA = 'siso.agent-kit-manifest/1';
export const T3_MANIFEST = '.siso/agent-kit-manifest.json';
export const SNAPSHOT_ROOT = '.out/agent-kit-snapshots';
export const SNAPSHOT_SCHEMA = 'siso.agent-kit-snapshot/1';
export const HARVEST_MANIFEST = 'harvest.json';
export const HARVEST_SCHEMA = 'siso.harvest-bundle/1';
export const GLOBAL_PREFIX = 'global-';
export const WORKFLOW_ROOT = '.t3/workflows';
export const FAMILIAR_POLICY_REL = '.familiar/policy.json';

export interface Io { readonly out: (s: string) => void; readonly err: (s: string) => void }
export const isOneOf = <T extends string>(all: readonly T[], v: unknown): v is T => typeof v === 'string' && all.some((x) => x === v);
