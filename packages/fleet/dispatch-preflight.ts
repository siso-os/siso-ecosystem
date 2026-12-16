// siso-dispatch-preflight: Zero-token deterministic sanity gate run BEFORE launching any Opus/Fable delegate.
// Hard-refuses blind dispatches where target repos/paths don't exist on the target host, commit HEAD mismatches,
// required binaries are missing, a brief bundles scratch double-work, a forbidden model/seat pair is requested, the canonical
// Disk OS (`siso-disk capacity --json`, default-on) holds the target, or a local_only tenant targets an off-host sink.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { field, parseJson, strings } from '../contract/contract.api.ts';

export interface ForbiddenModelSeatPair {
  readonly modelPattern: RegExp;
  readonly seatPattern: RegExp;
  readonly reason: string;
}

export interface DispatchCheckInput {
  readonly targetHost: string;
  readonly model: string;
  readonly requiredPaths: readonly string[];
  readonly requiredBins?: readonly string[];
  /** Peak usage per worker on the volume containing requiredPaths[0]; default-on, DEFAULT_CAPACITY when omitted. */
  readonly capacity?: { readonly jobs: number; readonly diskGiB: number; readonly ramGiB: number; readonly binary?: string };
  /** Emergency recovery dispatch only: skip the capacity check (the tenant boundary still applies). */
  readonly allowOverFloor?: boolean;
  /** Test seam: answers `siso-disk capacity ...` without spawning or ssh. */
  readonly capacityProbe?: (argv: readonly string[]) => { readonly status: number | null; readonly stdout: string };
  /** Vietnam PDPL (Decree 13/2023): a tenant that is not explicitly cloud_ok is local_only and may only offload on-host. */
  readonly tenant?: { readonly id: string; readonly residency: 'local_only' | 'cloud_ok' };
  readonly offloadSink?: { readonly host: string; readonly location: 'on_host' | 'cloud' };
  readonly expectedHead?: { readonly repoPath: string; readonly shaPrefix: string };
  readonly briefText: string;
  readonly allowScratch?: boolean;
  readonly forbiddenPairs?: readonly ForbiddenModelSeatPair[];
  readonly pathExists?: (path: string) => boolean;
  readonly binExists?: (bin: string) => boolean;
  readonly readHeadSha?: (repoPath: string) => string | null;
}

/** One modest worker: what a dispatch without an explicit budget is checked against by the canonical Disk OS. */
export const DEFAULT_CAPACITY = { jobs: 1, diskGiB: 5, ramGiB: 2 } as const;

export interface PreflightIssue {
  readonly code: string;
  readonly message: string;
  /** Capacity issues: the identifiers `siso-disk capacity --json` named (disk-floor, ram-budget, ...). */
  readonly reasons?: readonly string[];
}

export interface PreflightReport {
  readonly ok: boolean;
  readonly targetHost: string;
  readonly model: string;
  readonly issues: readonly PreflightIssue[];
}

/** POSIX single-quote escaping: neutralises $, backticks, quotes, spaces, and subshells on remote hosts. */
export function shellQuote(s: string): string {
  return `'${s.replace(/'/g, "'\\''")}'`;
}

function localBin(bin: string): boolean {
  return spawnSync('sh', ['-c', `command -v ${shellQuote(bin)} >/dev/null 2>&1`], { encoding: 'utf8' }).status === 0;
}

function localHeadSha(repoPath: string): string | null {
  const r = spawnSync('git', ['-C', repoPath, 'rev-parse', 'HEAD'], { encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim() : null;
}

function capacityArgs(input: DispatchCheckInput, issues: PreflightIssue[]): string[] {
  if (input.allowOverFloor === true) return [];
  const c = input.capacity ?? DEFAULT_CAPACITY;
  const path = input.requiredPaths[0], binary = input.capacity?.binary ?? 'siso-disk';
  if (!path && input.capacity === undefined) return []; // BLIND_DISPATCH_NO_PATHS already refuses
  if (binary !== 'siso-disk' && !(binary.startsWith('/') && binary.endsWith('/siso-disk') && !binary.includes('\0'))) {
    issues.push({ code: 'CAPACITY_INVALID', message: 'Use siso-disk or its absolute path on the target.' });
    return [];
  }
  if (!path || !Number.isSafeInteger(c.jobs) || c.jobs < 1 || c.jobs > 65536 || ![c.diskGiB, c.ramGiB].every((n) => Number.isFinite(n) && n > 0)) {
    issues.push({ code: 'CAPACITY_INVALID', message: 'Supply a target path, 1..65536 jobs and positive diskGiB and ramGiB per worker.' });
    return [];
  }
  return [binary, 'capacity', `--path=${path}`, '--jobs', String(c.jobs), '--disk-gib', String(c.diskGiB), '--ram-gib', String(c.ramGiB), '--json'];
}

/** Structured reasons from `siso-disk capacity --json` (data.reasons); only short identifiers survive, never raw remote text. */
function capacityReasons(stdout: string): string[] {
  try {
    const reasons = strings(field(field(parseJson(stdout), 'data'), 'reasons'));
    return reasons.filter((r) => /^[a-z0-9_-]{1,40}$/i.test(r)).slice(0, 8);
  } catch { return []; }
}

interface CapacityOutcome { readonly status: number | null; readonly stdout: string }

/** Keep the capacity decision on the target, in the same trip as the path, binary and revision checks. */
function probeRemoteBatch(input: DispatchCheckInput, args: string[]): Set<string> {
  const lines: string[] = [];
  for (const [i, p] of input.requiredPaths.entries()) lines.push(`test -e ${shellQuote(p)} && echo P:${i} || :`);
  for (const [i, b] of (input.requiredBins ?? []).entries()) lines.push(`command -v ${shellQuote(b)} >/dev/null 2>&1 && echo B:${i} || :`);
  if (input.expectedHead) lines.push(`H=$(git -C ${shellQuote(input.expectedHead.repoPath)} rev-parse HEAD 2>/dev/null || true); echo "H:$H"`);
  if (args.length) lines.push(`OUT=$(${args.map(shellQuote).join(' ')} 2>/dev/null); echo "C:$?"; echo "J:$(printf %s "$OUT" | tr -d '\\n')"`);
  const ssh = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5', '--', input.targetHost, lines.join('; ')];
  const r = spawnSync('ssh', ssh, { encoding: 'utf8', timeout: 10_000 });
  return new Set(r.status === 0 ? r.stdout.trim().split(/\r?\n/) : []);
}

export function checkDispatchPreflight(input: DispatchCheckInput): PreflightReport {
  const issues: PreflightIssue[] = [];
  const bins = input.requiredBins ?? [];
  const args = capacityArgs(input, issues);
  const local = input.targetHost === 'local';
  const needRemote = !local && ((args.length && !input.capacityProbe) || !input.pathExists || !input.binExists || (input.expectedHead && !input.readHeadSha));
  const remote = needRemote ? probeRemoteBatch(input, args) : new Set<string>();
  const valid = (items: readonly string[], kind: string) => new Set(items.filter((_, i) => remote.has(`${kind}:${i}`)));
  const pathsOk = valid(input.requiredPaths, 'P'), binsOk = valid(bins, 'B');
  const hasPath = input.pathExists ?? (local ? existsSync : (p: string) => pathsOk.has(p));
  const hasBin = input.binExists ?? (local ? localBin : (b: string) => binsOk.has(b));
  const getHead = input.readHeadSha ?? (local ? localHeadSha : () => [...remote].find((line) => /^H:[a-f0-9]{7,64}$/.test(line))?.slice(2) ?? null);
  const [binary, ...flags] = args;
  if (binary) {
    const statuses = [...remote].filter((line) => /^C:\d{1,3}$/.test(line));
    const seen = (): CapacityOutcome => local
      ? ((r) => ({ status: r.status, stdout: r.stdout ?? '' }))(spawnSync(binary, flags, { timeout: 3000, encoding: 'utf8' }))
      : { status: statuses.length === 1 ? Number((statuses[0] ?? '').slice(2)) : null, stdout: [...remote].find((l) => l.startsWith('J:'))?.slice(2) ?? '' };
    const { status, stdout } = input.capacityProbe?.(args) ?? seen();
    const reasons = capacityReasons(stdout), why = reasons.length > 0 ? ` (${reasons.join(', ')})` : '';
    const host = input.targetHost;
    if (status === 3) issues.push({ code: 'CAPACITY_HOLD', message: `Reduce concurrency or defer${why}. Recheck disk and RAM on ${host}.`, reasons });
    else if (status !== 0) {
      const message = `Check siso-disk capacity on ${host} before dispatch; allowOverFloor is for emergency recovery only.`;
      issues.push({ code: 'CAPACITY_UNAVAILABLE', message, reasons });
    }
  }
  if (input.tenant !== undefined && input.tenant.residency !== 'cloud_ok' && input.offloadSink !== undefined && input.offloadSink.location !== 'on_host') {
    issues.push({
      code: 'TENANT_LOCAL_ONLY_CLOUD_SINK',
      message: `tenant "${input.tenant.id}" is local_only (Vietnam PDPL, Decree 13/2023): refusing off-host offload sink "${input.offloadSink.host}"`,
    });
  }

  if (input.requiredPaths.length === 0) {
    issues.push({
      code: 'BLIND_DISPATCH_NO_PATHS',
      message: `refusing to spawn ${input.model} without at least one verified target repo/path on ${input.targetHost}`,
    });
  }
  for (const p of input.requiredPaths) {
    if (!hasPath(p)) {
      issues.push({
        code: 'TARGET_PATH_MISSING_ON_HOST',
        message: `path "${p}" does NOT exist on host "${input.targetHost}" — mirror/sync the repo BEFORE burning ${input.model} tokens`,
      });
    }
  }
  if (input.expectedHead) {
    const actual = getHead(input.expectedHead.repoPath);
    if (!actual || !actual.startsWith(input.expectedHead.shaPrefix)) {
      issues.push({
        code: 'TARGET_HEAD_SHA_MISMATCH',
        message: `repo "${input.expectedHead.repoPath}" on "${input.targetHost}" is at ${actual ?? 'unreadable'}, expected ${input.expectedHead.shaPrefix}`,
      });
    }
  }
  for (const b of bins) {
    if (!hasBin(b)) {
      issues.push({ code: 'REQUIRED_BIN_MISSING', message: `binary "${b}" is missing on host "${input.targetHost}"` });
    }
  }
  if (!input.allowScratch && /_data\/scratch\//.test(input.briefText) && /\b(?:build|implement|write packages\/|create packages\/)\b/i.test(input.briefText)) {
    issues.push({
      code: 'SCRATCH_DOUBLE_WORK_REFUSED',
      message: 'brief instructs building repo code inside _data/scratch/ (causes 2x double-work); spawn a disjoint repo git worktree instead',
    });
  }
  for (const pair of input.forbiddenPairs ?? []) {
    if (pair.modelPattern.test(input.model) && pair.seatPattern.test(input.briefText)) {
      issues.push({ code: 'FORBIDDEN_MODEL_SEAT_PAIR', message: pair.reason });
    }
  }
  return { ok: issues.length === 0, targetHost: input.targetHost, model: input.model, issues };
}
