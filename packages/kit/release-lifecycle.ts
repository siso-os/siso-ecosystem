// SPDX-License-Identifier: MIT
// Supply-Chain & Release Lifecycle Gate (`siso.release-lifecycle/1`, OS #8):
// 1. Feature-Flags & Kill-Switch Gate (`auditFeatureFlags`)
// 2. Fork-Upkeep & Upstream Divergence Gate (`auditForkUpkeep`)
// 3. Runtime & Dependency End-of-Life Gate (`auditRuntimeEol`)
// Zero-dependency pure TypeScript. Every check fails closed on missing or invalid inputs.

export const RELEASE_LIFECYCLE_SCHEMA = 'siso.release-lifecycle/1' as const;
export const DEFAULT_MAX_FLAG_AGE_DAYS = 90;
export const DEFAULT_MAX_COMMITS_BEHIND = 50;
export const DEFAULT_MAX_DAYS_STALE = 90;
export const DEFAULT_WARN_DAYS = 90;

export const DEFAULT_HIGH_RISK_DOMAINS: readonly string[] = [
  'payment',
  'payments',
  'auth',
  'external-write',
];

export const PERMISSIVE_SPDX_LICENSES: readonly string[] = [
  'MIT',
  'MIT-0',
  'Apache-2.0',
  'BSD-2-Clause',
  'BSD-3-Clause',
  'ISC',
  '0BSD',
  'Zlib',
  'Unlicense',
  'CC0-1.0',
  'BlueOak-1.0.0',
  'BSL-1.0',
];

export type LifecycleSeverity = 'error' | 'warning';
export type LifecycleDomain = 'feature-flags' | 'fork-upkeep' | 'runtime-eol';

export type LifecycleFindingCode =
  | 'FLAG_INVALID_CLOCK'
  | 'FLAG_DUPLICATE_NAME'
  | 'FLAG_MISSING_DEFAULT'
  | 'FLAG_MISSING_OWNER'
  | 'FLAG_INVALID_DATE'
  | 'FLAG_MISSING_LIFECYCLE_DATE'
  | 'FLAG_STALE_REMOVE_BY'
  | 'FLAG_STALE_MAX_AGE'
  | 'FLAG_UNDECLARED_IN_REGISTRY'
  | 'FLAG_MISSING_KILL_SWITCH'
  | 'FORK_INVALID_CLOCK'
  | 'FORK_DUPLICATE_NAME'
  | 'FORK_MISSING_UPSTREAM_SHA'
  | 'FORK_DISALLOWED_LICENSE'
  | 'FORK_SECURITY_PATCH_BEHIND'
  | 'FORK_COMMITS_BEHIND'
  | 'FORK_STALE_SYNC'
  | 'FORK_UNRECORDED_PATCHES'
  | 'EOL_INVALID_CLOCK'
  | 'EOL_INVALID_CALENDAR'
  | 'EOL_INVALID_CONFIG'
  | 'EOL_REACHED'
  | 'EOL_APPROACHING_NO_TICKET'
  | 'EOL_APPROACHING_WITH_TICKET'
  | 'EOL_UNKNOWN_VERSION';

export interface LifecycleFinding {
  readonly domain: LifecycleDomain;
  readonly code: LifecycleFindingCode;
  readonly severity: LifecycleSeverity;
  readonly subject: string;
  readonly message: string;
}

export interface LifecycleDomainResult {
  readonly domain: LifecycleDomain;
  readonly ok: boolean;
  readonly checked: number;
  readonly findings: readonly LifecycleFinding[];
  readonly warnings: readonly LifecycleFinding[];
}

export type FeatureFlagKind = 'release' | 'experiment' | 'ops' | 'kill-switch';
export type FeatureFlagRisk = 'low' | 'medium' | 'high';
export type FeatureFlagDomain = string;

export interface FeatureFlagSpec {
  readonly name: string;
  readonly kind?: FeatureFlagKind;
  readonly defaultValue?: boolean | string | number;
  readonly owner?: string;
  readonly createdAt?: string;
  readonly removeBy?: string;
  readonly risk?: FeatureFlagRisk;
  readonly domains?: readonly FeatureFlagDomain[];
  readonly killSwitch?: string;
}

export interface FeatureFlagReference {
  readonly flag: string;
  readonly file: string;
  readonly line?: number;
}

export interface FeatureFlagsInput {
  readonly flags: readonly FeatureFlagSpec[];
  readonly codeReferences?: readonly FeatureFlagReference[];
  readonly nowIso: string;
  readonly maxAgeDays?: number;
  readonly highRiskDomains?: readonly string[];
}

export interface ForkSpec {
  readonly name: string;
  readonly upstreamRepo?: string;
  readonly upstreamSha?: string;
  readonly spdx?: string;
  readonly commitsBehind?: number;
  readonly securityPatchesBehind?: number;
  readonly lastSyncedAt?: string;
  readonly daysSinceSync?: number;
  readonly patchCount?: number;
  readonly rationale?: string;
  readonly path?: string;
}

export interface ForkUpkeepInput {
  readonly forks: readonly ForkSpec[];
  readonly nowIso: string;
  readonly maxCommitsBehind?: number;
  readonly maxDaysStale?: number;
  readonly allowedSpdx?: readonly string[];
}

export interface EolCalendarEntry {
  readonly runtime: string;
  readonly cycle: string;
  readonly eolDate: string;
}

export interface RuntimeObservation {
  readonly runtime: string;
  readonly cycle: string;
  readonly source: string;
  readonly rawSpec?: string;
  readonly migrationTicket?: string;
  readonly parseError?: string;
}

export interface RepoConfigFile {
  readonly path: string;
  readonly content: string;
}

export interface RuntimeEolInput {
  readonly nowIso: string;
  readonly observations?: readonly RuntimeObservation[];
  readonly files?: readonly RepoConfigFile[];
  readonly customCalendar?: readonly EolCalendarEntry[];
  readonly migrationTickets?: Readonly<Record<string, string>>;
  readonly warnDays?: number;
  readonly strictUnknown?: boolean;
}

export interface ReleaseLifecycleInput {
  readonly nowIso: string;
  readonly featureFlags?: Omit<FeatureFlagsInput, 'nowIso'>;
  readonly forkUpkeep?: Omit<ForkUpkeepInput, 'nowIso'>;
  readonly runtimeEol?: Omit<RuntimeEolInput, 'nowIso'>;
}

export interface ReleaseLifecycleReport {
  readonly schema: typeof RELEASE_LIFECYCLE_SCHEMA;
  readonly ok: boolean;
  readonly verdict: 'ALLOW' | 'BLOCK';
  readonly nowIso: string;
  readonly findings: readonly LifecycleFinding[];
  readonly warnings: readonly LifecycleFinding[];
  readonly summary: {
    readonly errors: number;
    readonly warnings: number;
    readonly featureFlagsChecked: number;
    readonly forksChecked: number;
    readonly runtimesChecked: number;
  };
}

/** Offline deterministic EOL calendar (UTC YYYY-MM-DD, official upstream schedules). */
export const DEFAULT_EOL_CALENDAR: readonly EolCalendarEntry[] = [
  // Node.js Release WG
  { runtime: 'node', cycle: '18', eolDate: '2025-04-30' },
  { runtime: 'node', cycle: '20', eolDate: '2026-04-30' },
  { runtime: 'node', cycle: '22', eolDate: '2027-04-30' },
  { runtime: 'node', cycle: '24', eolDate: '2028-04-30' },
  // Python Developer's Guide (PEPs 596, 619, 664, 693, 719, 745)
  { runtime: 'python', cycle: '3.9', eolDate: '2025-10-31' },
  { runtime: 'python', cycle: '3.10', eolDate: '2026-10-31' },
  { runtime: 'python', cycle: '3.11', eolDate: '2027-10-31' },
  { runtime: 'python', cycle: '3.12', eolDate: '2028-10-31' },
  { runtime: 'python', cycle: '3.13', eolDate: '2029-10-31' },
  { runtime: 'python', cycle: '3.14', eolDate: '2030-10-31' },
  // PostgreSQL Versioning Policy
  { runtime: 'postgres', cycle: '13', eolDate: '2025-11-13' },
  { runtime: 'postgres', cycle: '14', eolDate: '2026-11-12' },
  { runtime: 'postgres', cycle: '15', eolDate: '2027-11-11' },
  { runtime: 'postgres', cycle: '16', eolDate: '2028-11-09' },
  { runtime: 'postgres', cycle: '17', eolDate: '2029-11-08' },
  // Ubuntu LTS Standard Support
  { runtime: 'ubuntu', cycle: '20.04', eolDate: '2025-05-31' },
  { runtime: 'ubuntu', cycle: '22.04', eolDate: '2027-06-01' },
  { runtime: 'ubuntu', cycle: '24.04', eolDate: '2029-05-31' },
];

const MS_PER_DAY = 86_400_000;
const DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const SHA_HEX_RE = /^[0-9a-f]{7,64}$/i;

/** Parse an ISO date (`YYYY-MM-DD`) or ISO timestamp to UTC midnight day index (ms). Returns null if invalid. */
function parseUtcDayMs(raw: string): number | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  const dateOnly = DATE_ONLY_RE.exec(trimmed);
  if (dateOnly !== null) {
    const year = Number(dateOnly[1]);
    const month = Number(dateOnly[2]);
    const day = Number(dateOnly[3]);
    const ms = Date.UTC(year, month - 1, day);
    const check = new Date(ms);
    if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) {
      return null;
    }
    return ms;
  }
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(trimmed)) return null;
  const parsed = Date.parse(trimmed);
  if (!Number.isFinite(parsed)) return null;
  const d = new Date(parsed);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}

function diffUtcDays(fromDayMs: number, toDayMs: number): number {
  return Math.round((toDayMs - fromDayMs) / MS_PER_DAY);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isSafeNonNegativeInt(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

function isValidSafeDefault(value: unknown): value is boolean | string | number {
  if (typeof value === 'boolean') return true;
  if (typeof value === 'string') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  return false;
}

function normalizePath(path: string): string {
  return path.replaceAll('\\', '/').replace(/^\.\//, '');
}

// ---------------------------------------------------------------------------
// 1. Feature-Flags & Kill-Switch Gate
// ---------------------------------------------------------------------------

function isHighRiskFlag(flag: FeatureFlagSpec, riskDomains: ReadonlySet<string>): boolean {
  if (flag.risk === 'high') return true;
  for (const domain of flag.domains ?? []) {
    if (riskDomains.has(domain.trim().toLowerCase())) return true;
  }
  return false;
}

export function auditFeatureFlags(input: FeatureFlagsInput): LifecycleDomainResult {
  const findings: LifecycleFinding[] = [];
  const warnings: LifecycleFinding[] = [];
  const add = (
    code: LifecycleFindingCode,
    subject: string,
    message: string,
    severity: LifecycleSeverity = 'error',
  ): void => {
    const item: LifecycleFinding = { domain: 'feature-flags', code, severity, subject, message };
    if (severity === 'warning') warnings.push(item);
    else findings.push(item);
  };

  const nowDayMs = parseUtcDayMs(input.nowIso);
  if (nowDayMs === null) {
    add('FLAG_INVALID_CLOCK', 'nowIso', `invalid nowIso "${input.nowIso}"; pass ISO-8601 date or timestamp`);
    return { domain: 'feature-flags', ok: false, checked: input.flags.length, findings, warnings };
  }

  const maxAgeDays = input.maxAgeDays ?? DEFAULT_MAX_FLAG_AGE_DAYS;
  if (!Number.isFinite(maxAgeDays) || maxAgeDays < 0) {
    add('FLAG_INVALID_CLOCK', 'maxAgeDays', `invalid maxAgeDays ${String(maxAgeDays)}; expected non-negative number`);
    return { domain: 'feature-flags', ok: false, checked: input.flags.length, findings, warnings };
  }

  const riskDomains = new Set(
    (input.highRiskDomains ?? DEFAULT_HIGH_RISK_DOMAINS).map((d) => d.trim().toLowerCase()).filter((d) => d.length > 0),
  );

  const registry = new Map<string, FeatureFlagSpec>();
  for (const flag of input.flags) {
    const name = flag.name.trim();
    if (name.length === 0) {
      add('FLAG_DUPLICATE_NAME', '<empty>', 'feature flag entry has an empty name');
      continue;
    }
    if (registry.has(name)) {
      add('FLAG_DUPLICATE_NAME', name, `duplicate feature flag "${name}" in registry`);
      continue;
    }
    registry.set(name, flag);
  }

  for (const [name, flag] of registry) {
    const kind: FeatureFlagKind = flag.kind ?? 'release';
    if (!isValidSafeDefault(flag.defaultValue)) {
      add('FLAG_MISSING_DEFAULT', name, `flag "${name}" must declare a deterministic defaultValue`);
    }
    if (flag.owner === undefined || flag.owner.trim().length === 0) {
      add('FLAG_MISSING_OWNER', name, `flag "${name}" must declare a non-empty owner`);
    }

    if (kind !== 'kill-switch') {
      const hasRemoveBy = flag.removeBy !== undefined && flag.removeBy.trim().length > 0;
      const hasCreatedAt = flag.createdAt !== undefined && flag.createdAt.trim().length > 0;

      if (!hasRemoveBy && !hasCreatedAt) {
        add(
          'FLAG_MISSING_LIFECYCLE_DATE',
          name,
          `non-kill-switch flag "${name}" must declare createdAt or removeBy so staleness can be enforced`,
        );
      }

      if (hasRemoveBy && flag.removeBy !== undefined) {
        const removeByMs = parseUtcDayMs(flag.removeBy);
        if (removeByMs === null) {
          add('FLAG_INVALID_DATE', name, `flag "${name}" has invalid removeBy date "${flag.removeBy}"`);
        } else if (diffUtcDays(removeByMs, nowDayMs) > 0) {
          add(
            'FLAG_STALE_REMOVE_BY',
            name,
            `flag "${name}" passed removeBy ${flag.removeBy} (now=${input.nowIso}); remove flag or make permanent kill-switch`,
          );
        }
      }

      if (hasCreatedAt && flag.createdAt !== undefined) {
        const createdMs = parseUtcDayMs(flag.createdAt);
        if (createdMs === null) {
          add('FLAG_INVALID_DATE', name, `flag "${name}" has invalid createdAt date "${flag.createdAt}"`);
        } else {
          const ageDays = diffUtcDays(createdMs, nowDayMs);
          if (ageDays > maxAgeDays) {
            add(
              'FLAG_STALE_MAX_AGE',
              name,
              `flag "${name}" is ${String(ageDays)}d old (maxAgeDays=${String(maxAgeDays)}); clean up or promote to kill-switch`,
            );
          }
        }
      }

      if (isHighRiskFlag(flag, riskDomains)) {
        const ksName = flag.killSwitch?.trim() ?? '';
        const ksEntry = ksName.length > 0 ? registry.get(ksName) : undefined;
        if (ksEntry === undefined || ksEntry.kind !== 'kill-switch') {
          add(
            'FLAG_MISSING_KILL_SWITCH',
            name,
            `high-risk flag "${name}" requires a declared killSwitch of kind "kill-switch"`,
          );
        }
      }
    }
  }

  for (const ref of input.codeReferences ?? []) {
    const flagName = ref.flag.trim();
    if (flagName.length === 0 || !registry.has(flagName)) {
      const loc = ref.line !== undefined ? `${normalizePath(ref.file)}:${String(ref.line)}` : normalizePath(ref.file);
      add(
        'FLAG_UNDECLARED_IN_REGISTRY',
        flagName.length > 0 ? flagName : loc,
        `code reference at ${loc} uses undeclared flag "${flagName}"`,
      );
    }
  }

  return {
    domain: 'feature-flags',
    ok: findings.length === 0,
    checked: registry.size + (input.codeReferences?.length ?? 0),
    findings,
    warnings,
  };
}

const FLAG_CALL_PATTERNS: readonly RegExp[] = [
  /\b(?:isFeatureEnabled|getFeatureFlag|featureFlag|useFeatureFlag|isFlagEnabled|checkFlag)\s*\(\s*['"]([a-zA-Z0-9_.:/-]+)['"]/g,
  /\bflags?\.(?:isEnabled|get|enabled)\s*\(\s*['"]([a-zA-Z0-9_.:/-]+)['"]/g,
];

/** Pure scanner extracting feature flag references from source files. */
export function extractFlagReferencesFromSource(files: readonly RepoConfigFile[]): readonly FeatureFlagReference[] {
  const refs: FeatureFlagReference[] = [];
  for (const file of files) {
    const lines = file.content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i] ?? '';
      if (/^\s*(?:\/\/|#|\*)/.test(line)) continue;
      for (const pattern of FLAG_CALL_PATTERNS) {
        pattern.lastIndex = 0;
        let match = pattern.exec(line);
        while (match !== null) {
          const flag = match[1];
          if (flag !== undefined && flag.length > 0) {
            refs.push({ flag, file: normalizePath(file.path), line: i + 1 });
          }
          match = pattern.exec(line);
        }
      }
    }
  }
  return refs;
}

// ---------------------------------------------------------------------------
// 2. Fork-Upkeep & Upstream Divergence Gate
// ---------------------------------------------------------------------------

function isPermissiveSpdxExpression(spdxRaw: string, allowed: ReadonlySet<string>): boolean {
  const cleaned = spdxRaw.trim().replaceAll('(', '').replaceAll(')', '');
  if (cleaned.length === 0) return false;
  const orBranches = cleaned.split(/\s+OR\s+/);
  for (const branch of orBranches) {
    const andParts = branch.split(/\s+AND\s+/).map((p) => p.trim()).filter((p) => p.length > 0);
    if (andParts.length > 0 && andParts.every((part) => allowed.has(part.toLowerCase()))) {
      return true;
    }
  }
  return false;
}

export function auditForkUpkeep(input: ForkUpkeepInput): LifecycleDomainResult {
  const findings: LifecycleFinding[] = [];
  const warnings: LifecycleFinding[] = [];
  const add = (
    code: LifecycleFindingCode,
    subject: string,
    message: string,
    severity: LifecycleSeverity = 'error',
  ): void => {
    const item: LifecycleFinding = { domain: 'fork-upkeep', code, severity, subject, message };
    if (severity === 'warning') warnings.push(item);
    else findings.push(item);
  };

  const nowDayMs = parseUtcDayMs(input.nowIso);
  if (nowDayMs === null) {
    add('FORK_INVALID_CLOCK', 'nowIso', `invalid nowIso "${input.nowIso}"; pass ISO-8601 date or timestamp`);
    return { domain: 'fork-upkeep', ok: false, checked: input.forks.length, findings, warnings };
  }

  const maxCommitsBehind = input.maxCommitsBehind ?? DEFAULT_MAX_COMMITS_BEHIND;
  const maxDaysStale = input.maxDaysStale ?? DEFAULT_MAX_DAYS_STALE;
  if (!isSafeNonNegativeInt(maxCommitsBehind) || !Number.isFinite(maxDaysStale) || maxDaysStale < 0) {
    add('FORK_INVALID_CLOCK', 'thresholds', 'maxCommitsBehind and maxDaysStale must be non-negative');
    return { domain: 'fork-upkeep', ok: false, checked: input.forks.length, findings, warnings };
  }

  const allowedSpdx = new Set(
    (input.allowedSpdx ?? PERMISSIVE_SPDX_LICENSES).map((l) => l.trim().toLowerCase()).filter((l) => l.length > 0),
  );

  const seen = new Set<string>();
  for (const fork of input.forks) {
    const name = fork.name.trim();
    if (name.length === 0) {
      add('FORK_DUPLICATE_NAME', '<empty>', 'fork entry has an empty name');
      continue;
    }
    if (seen.has(name)) {
      add('FORK_DUPLICATE_NAME', name, `duplicate fork "${name}" in manifest`);
      continue;
    }
    seen.add(name);

    const sha = fork.upstreamSha?.trim() ?? '';
    if (!SHA_HEX_RE.test(sha)) {
      add('FORK_MISSING_UPSTREAM_SHA', name, `fork "${name}" lacks a valid recorded upstreamSha`);
    }

    const spdx = fork.spdx?.trim() ?? '';
    if (!isPermissiveSpdxExpression(spdx, allowedSpdx)) {
      add(
        'FORK_DISALLOWED_LICENSE',
        name,
        `fork "${name}" has missing or non-permissive SPDX license "${spdx || 'NONE'}"`,
      );
    }

    if (fork.securityPatchesBehind !== undefined) {
      if (!isSafeNonNegativeInt(fork.securityPatchesBehind) || fork.securityPatchesBehind > 0) {
        add(
          'FORK_SECURITY_PATCH_BEHIND',
          name,
          `fork "${name}" is ${String(fork.securityPatchesBehind)} upstream security patch(es) behind`,
        );
      }
    }

    if (fork.commitsBehind !== undefined) {
      if (!isSafeNonNegativeInt(fork.commitsBehind)) {
        add('FORK_COMMITS_BEHIND', name, `fork "${name}" has invalid commitsBehind=${String(fork.commitsBehind)}`);
      } else if (fork.commitsBehind > maxCommitsBehind) {
        add(
          'FORK_COMMITS_BEHIND',
          name,
          `fork "${name}" is ${String(fork.commitsBehind)} commits behind upstream (max=${String(maxCommitsBehind)})`,
        );
      }
    }

    let staleDays: number | null = null;
    if (fork.lastSyncedAt !== undefined && fork.lastSyncedAt.trim().length > 0) {
      const syncedMs = parseUtcDayMs(fork.lastSyncedAt);
      if (syncedMs === null) {
        add('FORK_STALE_SYNC', name, `fork "${name}" has invalid lastSyncedAt "${fork.lastSyncedAt}"`);
      } else {
        staleDays = diffUtcDays(syncedMs, nowDayMs);
      }
    } else if (fork.daysSinceSync !== undefined) {
      if (!Number.isFinite(fork.daysSinceSync) || fork.daysSinceSync < 0) {
        add('FORK_STALE_SYNC', name, `fork "${name}" has invalid daysSinceSync=${String(fork.daysSinceSync)}`);
      } else {
        staleDays = fork.daysSinceSync;
      }
    } else {
      add('FORK_STALE_SYNC', name, `fork "${name}" must record lastSyncedAt or daysSinceSync`);
    }

    if (staleDays !== null && staleDays > maxDaysStale) {
      add(
        'FORK_STALE_SYNC',
        name,
        `fork "${name}" is ${String(staleDays)}d since last upstream sync (maxDaysStale=${String(maxDaysStale)})`,
      );
    }

    if (fork.patchCount !== undefined) {
      if (!isSafeNonNegativeInt(fork.patchCount)) {
        add('FORK_UNRECORDED_PATCHES', name, `fork "${name}" has invalid patchCount=${String(fork.patchCount)}`);
      } else if (fork.patchCount > 0 && (fork.rationale === undefined || fork.rationale.trim().length === 0)) {
        add(
          'FORK_UNRECORDED_PATCHES',
          name,
          `fork "${name}" carries ${String(fork.patchCount)} local patch(es) without a recorded rationale`,
        );
      }
    }
  }

  return {
    domain: 'fork-upkeep',
    ok: findings.length === 0,
    checked: seen.size,
    findings,
    warnings,
  };
}

function readOptionalString(rec: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const val = rec[key];
    if (typeof val === 'string') return val;
  }
  return undefined;
}

function readOptionalNumber(rec: Record<string, unknown>, keys: readonly string[]): number | undefined {
  for (const key of keys) {
    const val = rec[key];
    if (typeof val === 'number') return val;
  }
  return undefined;
}

/** Parse `fork.json` or `SOURCES.json` style JSON text into `ForkSpec[]`. Throws on malformed JSON or shape. */
export function parseForkManifest(jsonText: string): readonly ForkSpec[] {
  const parsed: unknown = JSON.parse(jsonText);
  let rows: unknown[];
  if (Array.isArray(parsed)) {
    rows = parsed;
  } else if (isPlainRecord(parsed) && Array.isArray(parsed['forks'])) {
    rows = parsed['forks'];
  } else if (isPlainRecord(parsed) && Array.isArray(parsed['sources'])) {
    rows = parsed['sources'];
  } else {
    throw new Error('fork manifest must be a JSON array or an object with a "forks" or "sources" array');
  }

  const out: ForkSpec[] = [];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (!isPlainRecord(row)) {
      throw new Error(`fork manifest entry[${String(i)}] must be an object`);
    }
    const name = readOptionalString(row, ['name', 'id', 'repo']) ?? '';
    const upstreamRepo = readOptionalString(row, ['upstreamRepo', 'upstream', 'repoUrl']);
    const upstreamSha = readOptionalString(row, ['upstreamSha', 'sha', 'commit', 'upstreamCommit']);
    const spdx = readOptionalString(row, ['spdx', 'license']);
    const commitsBehind = readOptionalNumber(row, ['commitsBehind']);
    const securityPatchesBehind = readOptionalNumber(row, ['securityPatchesBehind']);
    const lastSyncedAt = readOptionalString(row, ['lastSyncedAt', 'syncedAt', 'updatedAt']);
    const daysSinceSync = readOptionalNumber(row, ['daysSinceSync']);
    const patchCount = readOptionalNumber(row, ['patchCount', 'localPatches']);
    const rationale = readOptionalString(row, ['rationale', 'patchRationale', 'reason']);
    const path = readOptionalString(row, ['path', 'targetPath']);

    out.push({
      name,
      ...(upstreamRepo !== undefined ? { upstreamRepo } : {}),
      ...(upstreamSha !== undefined ? { upstreamSha } : {}),
      ...(spdx !== undefined ? { spdx } : {}),
      ...(commitsBehind !== undefined ? { commitsBehind } : {}),
      ...(securityPatchesBehind !== undefined ? { securityPatchesBehind } : {}),
      ...(lastSyncedAt !== undefined ? { lastSyncedAt } : {}),
      ...(daysSinceSync !== undefined ? { daysSinceSync } : {}),
      ...(patchCount !== undefined ? { patchCount } : {}),
      ...(rationale !== undefined ? { rationale } : {}),
      ...(path !== undefined ? { path } : {}),
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// 3. Runtime & Dependency End-of-Life Gate
// ---------------------------------------------------------------------------

function normalizeRuntimeName(raw: string): string {
  const lower = raw.trim().toLowerCase();
  if (lower === 'nodejs' || lower === 'node.js') return 'node';
  if (lower === 'postgresql' || lower === 'pg') return 'postgres';
  if (lower === 'py' || lower === 'python3') return 'python';
  return lower;
}

/** Extract major version cycles (e.g. `18`, `22`) from a Node/Postgres version expression, skipping upper bounds. */
function extractMajorCycles(spec: string): readonly string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  for (const branch of spec.split('||')) {
    const tokens = branch.trim().split(/[\s,]+/).filter((t) => t.length > 0);
    for (const token of tokens) {
      if (token.startsWith('<') || token.startsWith('!=')) continue;
      const m = /^(?:>=|~|\^|==|=)?v?(\d+)(?:\.\d+|\.x|\.\*)*/i.exec(token);
      if (m !== null && m[1] !== undefined && !seen.has(m[1])) {
        seen.add(m[1]);
        found.push(m[1]);
      }
    }
  }
  return found;
}

/** Extract `major.minor` cycles (e.g. `3.9`, `3.14`) from a Python version expression, skipping upper bounds. */
function extractMinorCycles(spec: string): readonly string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  for (const branch of spec.split('||')) {
    const tokens = branch.trim().split(/[\s,]+/).filter((t) => t.length > 0);
    for (const token of tokens) {
      if (token.startsWith('<') || token.startsWith('!=')) continue;
      const m = /^(?:>=|~=|\^|==|=)?v?(\d+\.\d+)/i.exec(token);
      if (m !== null && m[1] !== undefined && !seen.has(m[1])) {
        seen.add(m[1]);
        found.push(m[1]);
      }
    }
  }
  return found;
}

function parseWorkflowYamlRuntimes(path: string, content: string, out: RuntimeObservation[]): void {
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    if (/^\s*#/.test(line)) continue;
    const loc = `${path}:${String(i + 1)}`;

    const nodeVer = /\bnode-version\s*:\s*(.+)$/.exec(line);
    if (nodeVer !== null && nodeVer[1] !== undefined) {
      const raw = nodeVer[1].replace(/#.*$/, '').trim();
      if (!raw.includes('${{')) {
        const cleaned = raw.replaceAll('[', '').replaceAll(']', '').replaceAll("'", '').replaceAll('"', '');
        for (const part of cleaned.split(',')) {
          for (const cycle of extractMajorCycles(part)) {
            out.push({ runtime: 'node', cycle, source: loc, rawSpec: part.trim() });
          }
        }
      }
    }

    const pyVer = /\bpython-version\s*:\s*(.+)$/.exec(line);
    if (pyVer !== null && pyVer[1] !== undefined) {
      const raw = pyVer[1].replace(/#.*$/, '').trim();
      if (!raw.includes('${{')) {
        const cleaned = raw.replaceAll('[', '').replaceAll(']', '').replaceAll("'", '').replaceAll('"', '');
        for (const part of cleaned.split(',')) {
          for (const cycle of extractMinorCycles(part)) {
            out.push({ runtime: 'python', cycle, source: loc, rawSpec: part.trim() });
          }
        }
      }
    }

    const pgImage = /\bpostgres(?:ql)?[:@](?:pg)?(\d+)(?:\.\d+)?/i.exec(line);
    if (pgImage !== null && pgImage[1] !== undefined) {
      out.push({ runtime: 'postgres', cycle: pgImage[1], source: loc, rawSpec: pgImage[0] });
    }

    const ubuntuRun = /\bubuntu[-:](\d{2}\.\d{2})\b/i.exec(line);
    if (ubuntuRun !== null && ubuntuRun[1] !== undefined) {
      out.push({ runtime: 'ubuntu', cycle: ubuntuRun[1], source: loc, rawSpec: ubuntuRun[0] });
    }
  }
}

function parseContainerRuntimes(path: string, content: string, out: RuntimeObservation[]): void {
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    if (/^\s*#/.test(line)) continue;
    const loc = `${path}:${String(i + 1)}`;

    const pgMatch = /\b(?:postgres|pgvector\/pgvector):(?:pg)?(\d+)/i.exec(line);
    if (pgMatch !== null && pgMatch[1] !== undefined) {
      out.push({ runtime: 'postgres', cycle: pgMatch[1], source: loc, rawSpec: pgMatch[0] });
    }
    const nodeMatch = /\bnode:(\d+)(?:\.\d+)?/i.exec(line);
    if (nodeMatch !== null && nodeMatch[1] !== undefined) {
      out.push({ runtime: 'node', cycle: nodeMatch[1], source: loc, rawSpec: nodeMatch[0] });
    }
    const pyMatch = /\bpython:(\d+\.\d+)/i.exec(line);
    if (pyMatch !== null && pyMatch[1] !== undefined) {
      out.push({ runtime: 'python', cycle: pyMatch[1], source: loc, rawSpec: pyMatch[0] });
    }
    const ubuntuMatch = /\bubuntu:(\d{2}\.\d{2})/i.exec(line);
    if (ubuntuMatch !== null && ubuntuMatch[1] !== undefined) {
      out.push({ runtime: 'ubuntu', cycle: ubuntuMatch[1], source: loc, rawSpec: ubuntuMatch[0] });
    }
  }
}

function parseJsonResult(raw: string): { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly error: string } {
  try {
    return { ok: true, value: JSON.parse(raw) };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/** Pure extractor that scans repo config files (`package.json`, `.nvmrc`, `pyproject.toml`, workflows, containers). */
export function extractRuntimeObservationsFromFiles(
  files: readonly RepoConfigFile[],
): readonly RuntimeObservation[] {
  const out: RuntimeObservation[] = [];
  for (const file of files) {
    const path = normalizePath(file.path);
    const base = path.split('/').at(-1) ?? path;

    if (base === 'package.json') {
      const parsed = parseJsonResult(file.content);
      if (!parsed.ok) {
        out.push({
          runtime: 'node',
          cycle: 'invalid-json',
          source: path,
          parseError: `malformed JSON in ${path}: ${parsed.error}`,
        });
      } else if (isPlainRecord(parsed.value) && isPlainRecord(parsed.value['engines'])) {
        const nodeSpec = parsed.value['engines']['node'];
        if (typeof nodeSpec === 'string') {
          for (const cycle of extractMajorCycles(nodeSpec)) {
            out.push({ runtime: 'node', cycle, source: `${path}#engines.node`, rawSpec: nodeSpec });
          }
        }
      }
      continue;
    }

    if (base === '.nvmrc' || base === '.node-version') {
      const raw = file.content.trim().split(/\r?\n/)[0]?.trim() ?? '';
      for (const cycle of extractMajorCycles(raw)) {
        out.push({ runtime: 'node', cycle, source: path, rawSpec: raw });
      }
      continue;
    }

    if (base === '.python-version') {
      const raw = file.content.trim().split(/\r?\n/)[0]?.trim() ?? '';
      for (const cycle of extractMinorCycles(raw)) {
        out.push({ runtime: 'python', cycle, source: path, rawSpec: raw });
      }
      continue;
    }

    if (base === 'pyproject.toml') {
      const reqMatch = /\brequires-python\s*=\s*['"]([^'"]+)['"]/.exec(file.content);
      if (reqMatch !== null && reqMatch[1] !== undefined) {
        for (const cycle of extractMinorCycles(reqMatch[1])) {
          out.push({ runtime: 'python', cycle, source: `${path}#requires-python`, rawSpec: reqMatch[1] });
        }
      }
      continue;
    }

    if (path.includes('.github/workflows/') && /\.ya?ml$/i.test(base)) {
      parseWorkflowYamlRuntimes(path, file.content, out);
      continue;
    }

    if (/^Dockerfile(?:\..+)?$/i.test(base) || /^(?:docker-)?compose.*\.ya?ml$/i.test(base)) {
      parseContainerRuntimes(path, file.content, out);
    }
  }
  return out;
}

export function auditRuntimeEol(input: RuntimeEolInput): LifecycleDomainResult {
  const findings: LifecycleFinding[] = [];
  const warnings: LifecycleFinding[] = [];
  const add = (
    code: LifecycleFindingCode,
    subject: string,
    message: string,
    severity: LifecycleSeverity = 'error',
  ): void => {
    const item: LifecycleFinding = { domain: 'runtime-eol', code, severity, subject, message };
    if (severity === 'warning') warnings.push(item);
    else findings.push(item);
  };

  const nowDayMs = parseUtcDayMs(input.nowIso);
  if (nowDayMs === null) {
    add('EOL_INVALID_CLOCK', 'nowIso', `invalid nowIso "${input.nowIso}"; pass ISO-8601 date or timestamp`);
    return { domain: 'runtime-eol', ok: false, checked: 0, findings, warnings };
  }

  const warnDays = input.warnDays ?? DEFAULT_WARN_DAYS;
  if (!Number.isFinite(warnDays) || warnDays < 0) {
    add('EOL_INVALID_CLOCK', 'warnDays', `invalid warnDays ${String(warnDays)}; expected non-negative number`);
    return { domain: 'runtime-eol', ok: false, checked: 0, findings, warnings };
  }

  const calendar = new Map<string, { readonly eolDate: string; readonly eolDayMs: number }>();
  const allEntries = [...DEFAULT_EOL_CALENDAR, ...(input.customCalendar ?? [])];
  for (const entry of allEntries) {
    const runtime = normalizeRuntimeName(entry.runtime);
    const cycle = entry.cycle.trim();
    const eolDayMs = parseUtcDayMs(entry.eolDate);
    if (runtime.length === 0 || cycle.length === 0 || eolDayMs === null) {
      add(
        'EOL_INVALID_CALENDAR',
        `${runtime}:${cycle}`,
        `invalid EOL calendar entry (${entry.runtime}@${entry.cycle} -> ${entry.eolDate})`,
      );
      continue;
    }
    calendar.set(`${runtime}:${cycle}`, { eolDate: entry.eolDate, eolDayMs });
  }

  const ticketMap = new Map<string, string>();
  for (const [k, v] of Object.entries(input.migrationTickets ?? {})) {
    const [rawRt = '', rawCycle = ''] = k.split(':');
    const key = `${normalizeRuntimeName(rawRt)}:${rawCycle.trim()}`;
    if (v.trim().length > 0) ticketMap.set(key, v.trim());
  }

  const observations: readonly RuntimeObservation[] = [
    ...(input.observations ?? []),
    ...(input.files !== undefined ? extractRuntimeObservationsFromFiles(input.files) : []),
  ];

  for (const obs of observations) {
    if (obs.parseError !== undefined) {
      add('EOL_INVALID_CONFIG', obs.source, obs.parseError);
      continue;
    }
    const runtime = normalizeRuntimeName(obs.runtime);
    const cycle = obs.cycle.trim();
    const key = `${runtime}:${cycle}`;
    const entry = calendar.get(key);

    if (entry === undefined) {
      if (input.strictUnknown === true) {
        add(
          'EOL_UNKNOWN_VERSION',
          `${key} (${obs.source})`,
          `runtime "${key}" from ${obs.source} is not in the EOL calendar`,
        );
      }
      continue;
    }

    const daysRemaining = diffUtcDays(nowDayMs, entry.eolDayMs);
    const ticket = (obs.migrationTicket?.trim() ?? '') || (ticketMap.get(key) ?? '');

    if (daysRemaining <= 0) {
      add(
        'EOL_REACHED',
        `${key} (${obs.source})`,
        `${runtime} ${cycle} in ${obs.source} reached EOL on ${entry.eolDate} (${String(-daysRemaining)}d ago)`,
      );
    } else if (daysRemaining <= warnDays) {
      if (ticket.length === 0) {
        add(
          'EOL_APPROACHING_NO_TICKET',
          `${key} (${obs.source})`,
          `${runtime} ${cycle} in ${obs.source} reaches EOL on ${entry.eolDate} ` +
            `(${String(daysRemaining)}d left <= ${String(warnDays)}d) without a migration ticket`,
        );
      } else {
        add(
          'EOL_APPROACHING_WITH_TICKET',
          `${key} (${obs.source})`,
          `${runtime} ${cycle} in ${obs.source} reaches EOL on ${entry.eolDate} ` +
            `(${String(daysRemaining)}d left); tracked by migration ticket ${ticket}`,
          'warning',
        );
      }
    }
  }

  return {
    domain: 'runtime-eol',
    ok: findings.length === 0,
    checked: observations.length,
    findings,
    warnings,
  };
}

// ---------------------------------------------------------------------------
// Combined Release Lifecycle Orchestrator
// ---------------------------------------------------------------------------

export function auditReleaseLifecycle(input: ReleaseLifecycleInput): ReleaseLifecycleReport {
  const findings: LifecycleFinding[] = [];
  const warnings: LifecycleFinding[] = [];
  let featureFlagsChecked = 0;
  let forksChecked = 0;
  let runtimesChecked = 0;

  if (input.featureFlags !== undefined) {
    const res = auditFeatureFlags({ ...input.featureFlags, nowIso: input.nowIso });
    featureFlagsChecked = res.checked;
    findings.push(...res.findings);
    warnings.push(...res.warnings);
  }

  if (input.forkUpkeep !== undefined) {
    const res = auditForkUpkeep({ ...input.forkUpkeep, nowIso: input.nowIso });
    forksChecked = res.checked;
    findings.push(...res.findings);
    warnings.push(...res.warnings);
  }

  if (input.runtimeEol !== undefined) {
    const res = auditRuntimeEol({ ...input.runtimeEol, nowIso: input.nowIso });
    runtimesChecked = res.checked;
    findings.push(...res.findings);
    warnings.push(...res.warnings);
  }

  const ok = findings.length === 0;
  return {
    schema: RELEASE_LIFECYCLE_SCHEMA,
    ok,
    verdict: ok ? 'ALLOW' : 'BLOCK',
    nowIso: input.nowIso,
    findings,
    warnings,
    summary: {
      errors: findings.length,
      warnings: warnings.length,
      featureFlagsChecked,
      forksChecked,
      runtimesChecked,
    },
  };
}
