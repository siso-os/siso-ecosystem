// Singleflight git fetch coalescing + grokmirror-style shared bare mirror planner.
// Pure: eliminates redundant clones/fetches across agents and timers (e.g. 2-min clone storms).
import type { MonotonicMs } from './types.core.ts';

export interface CoalesceEntry {
  readonly remoteKey: string;
  readonly refspec: string;
  readonly lastFetchedAt: MonotonicMs;
  readonly inFlight: boolean;
}

export interface CoalesceState {
  readonly entries: Readonly<Record<string, CoalesceEntry>>;
}

export interface CoalesceDecision {
  readonly action: 'fetch_now' | 'join_inflight' | 'skip_fresh';
  readonly key: string;
  readonly ageMs: number;
  readonly ttlRemainingMs: number;
  readonly state: CoalesceState;
}

export interface MirrorClonePlan {
  readonly mirrorFetchArgs: readonly string[];
  readonly cloneArgs: readonly string[];
}

export function normalizeRemoteUrl(raw: string): string {
  return raw
    .trim()
    .replace(/\.git\/?$/i, '')
    .replace(/^git@([^:]+):/i, 'https://$1/')
    .replace(/\/+$/, '')
    .toLowerCase();
}

export function coalesceKey(remote: string, refspec: string): string {
  return `${normalizeRemoteUrl(remote)}#${refspec.trim() || 'HEAD'}`;
}

export function createCoalesceState(): CoalesceState {
  return { entries: {} };
}

export function planGitFetch(
  state: CoalesceState,
  remote: string,
  refspec: string,
  now: MonotonicMs,
  freshnessTtlMs = 120_000,
): CoalesceDecision {
  const key = coalesceKey(remote, refspec);
  const existing = state.entries[key];

  if (existing !== undefined) {
    const ageMs = Math.max(0, now - existing.lastFetchedAt);
    if (existing.inFlight) {
      return {
        action: 'join_inflight',
        key,
        ageMs,
        ttlRemainingMs: Math.max(0, freshnessTtlMs - ageMs),
        state,
      };
    }
    if (ageMs < freshnessTtlMs) {
      return {
        action: 'skip_fresh',
        key,
        ageMs,
        ttlRemainingMs: freshnessTtlMs - ageMs,
        state,
      };
    }
  }

  const nextEntry: CoalesceEntry = {
    remoteKey: normalizeRemoteUrl(remote),
    refspec: refspec.trim() || 'HEAD',
    lastFetchedAt: now,
    inFlight: true,
  };
  return {
    action: 'fetch_now',
    key,
    ageMs: existing === undefined ? Number.POSITIVE_INFINITY : Math.max(0, now - existing.lastFetchedAt),
    ttlRemainingMs: 0,
    state: { entries: { ...state.entries, [key]: nextEntry } },
  };
}

export function completeGitFetch(
  state: CoalesceState,
  key: string,
  completedAt: MonotonicMs,
  succeeded: boolean,
): CoalesceState {
  const existing = state.entries[key];
  if (existing === undefined) return state;
  if (!succeeded) {
    const rest: Record<string, CoalesceEntry> = {};
    for (const [k, v] of Object.entries(state.entries)) {
      if (k !== key) rest[k] = v;
    }
    return { entries: rest };
  }
  return {
    entries: {
      ...state.entries,
      [key]: { ...existing, lastFetchedAt: completedAt, inFlight: false },
    },
  };
}

export function buildMirrorClonePlan(
  remoteUrl: string,
  mirrorPath: string,
  targetPath: string,
  branch?: string,
): MirrorClonePlan {
  const mirrorFetchArgs: string[] = [
    '-C',
    mirrorPath,
    '-c',
    'protocol.version=2',
    '-c',
    'fetch.negotiationAlgorithm=skipping',
    '-c',
    'fetch.writeCommitGraph=true',
    'fetch',
    '--prune',
    '--no-tags',
    'origin',
  ];
  const cloneArgs: string[] = [
    '-c',
    'protocol.version=2',
    'clone',
    '--filter=blob:none',
    '--reference-if-able',
    mirrorPath,
    '--dissociate',
  ];
  if (branch !== undefined && branch.trim() !== '') {
    cloneArgs.push('--branch', branch.trim(), '--single-branch');
  }
  cloneArgs.push(remoteUrl, targetPath);
  return { mirrorFetchArgs, cloneArgs };
}
