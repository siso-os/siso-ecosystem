// Types and strict manifest parser for Audit OS (`siso audit live`).
// Zero external dependencies; fail-closed validation on unknown or malformed estate manifests.
import { isRecord } from '../contract/contract.api.ts';

export const LIVE_AUDIT_SCHEMA = 'siso.live-audit/1' as const;
export type AuditLayer = 1 | 2 | 3 | 4 | 5 | 6;
export type AuditSeverity = 'fail' | 'warn' | 'pass';
export type RagStatus = 'RED' | 'AMBER' | 'GREEN';

export interface ReleaseDirPolicy {
  readonly path: string;
  readonly maxCount?: number | undefined;
}

export interface TimerPolicy {
  readonly name: string;
  readonly userUnit?: boolean | undefined;
  readonly maxStaleHours?: number | undefined;
}

export interface PgExpectationSpec {
  readonly dbName: string;
  readonly sudoUser?: string | undefined;
  readonly pgUser?: string | undefined;
  readonly port?: number | undefined;
  readonly expectArchiveMode?: 'on' | 'always' | 'off' | undefined;
  readonly minMaxConnections?: number | undefined;
  readonly minSharedBuffersMb?: number | undefined;
  readonly maxIdleConnRatio?: number | undefined;
}

export interface BackupExpectationSpec {
  readonly backupUnit?: string | undefined;
  readonly doctorUnit?: string | undefined;
  readonly restoreDrillUnit?: string | undefined;
  readonly maxBackupAgeHours?: number | undefined;
  readonly maxRestoreDrillDays?: number | undefined;
  readonly requireDeadman?: boolean | undefined;
  readonly deadmanLogUnits?: readonly string[] | undefined;
  readonly userUnits?: boolean | undefined;
}

export interface EnvDistDriftSpec {
  readonly envPath: string;
  readonly distPath: string;
  readonly envMarker: string;
  readonly distMarker: string;
}

export interface SecurityExpectationSpec {
  readonly requireUfw?: boolean | undefined;
  readonly requireSshLimit?: boolean | undefined;
  readonly publicPorts?: readonly number[] | undefined;
  readonly lockFiles?: readonly string[] | undefined;
  readonly envDistDrift?: EnvDistDriftSpec | undefined;
}

export interface StockUnitSpec {
  readonly unit: string;
  readonly userUnit?: boolean | undefined;
  readonly stateFile?: string | undefined;
  readonly failPatterns: readonly string[];
  readonly label?: string | undefined;
}

export interface LogExpectationSpec {
  readonly units?: readonly string[] | undefined;
  readonly userUnits?: readonly string[] | undefined;
  readonly containers?: readonly string[] | undefined;
  readonly noiseThreshold24h?: number | undefined;
  readonly probeConfigPaths?: readonly string[] | undefined;
  readonly deadUpstreamUnits?: readonly string[] | undefined;
  readonly stockUnits?: readonly StockUnitSpec[] | undefined;
}

export interface HostTargetSpec {
  readonly name: string;
  /** SSH config alias (e.g. `core-eu`) or `env:VAR_NAME` resolved at runtime so no IPs are committed. */
  readonly sshTarget: string;
  readonly checkUserUnits?: boolean | undefined;
  readonly cgroupSlices?: readonly string[] | undefined;
  readonly maxCgroupRamRatio?: number | undefined;
  readonly maxIdleBrowserRamRatio?: number | undefined;
  readonly browserProcPattern?: string | undefined;
  readonly diskWarnPct?: number | undefined;
  readonly diskFailPct?: number | undefined;
  readonly swapFailPct?: number | undefined;
  readonly releaseDirs?: readonly ReleaseDirPolicy[] | undefined;
  readonly caddyDir?: string | undefined;
  readonly checkDocker?: boolean | undefined;
  readonly maxExitedContainers?: number | undefined;
  readonly timers?: readonly TimerPolicy[] | undefined;
  readonly pg?: PgExpectationSpec | undefined;
  readonly backups?: BackupExpectationSpec | undefined;
  readonly security?: SecurityExpectationSpec | undefined;
  readonly logs?: LogExpectationSpec | undefined;
}

export interface EdgeTargetSpec {
  readonly hostname: string;
  readonly path?: string | undefined;
  readonly expectedStatus?: number | undefined;
  readonly expectedRedirectIncludes?: string | undefined;
  readonly requireHsts?: boolean | undefined;
  readonly requireHstsIncludeSubDomains?: boolean | undefined;
  readonly requireNosniff?: boolean | undefined;
  readonly requireReferrerPolicy?: boolean | undefined;
  readonly requireCsp?: boolean | undefined;
  readonly requireFrameOptions?: boolean | undefined;
  readonly certWarnDays?: number | undefined;
  readonly certFailDays?: number | undefined;
  readonly tlsOnly?: boolean | undefined;
}

export interface LiveAuditManifest {
  readonly schema: 'siso.live-estate/1';
  readonly estate: string;
  readonly hosts: readonly HostTargetSpec[];
  readonly edge: readonly EdgeTargetSpec[];
}

export interface SliceReading {
  readonly name: string;
  readonly memoryCurrentBytes: number | null;
  readonly memoryHighBytes: number | null;
  readonly memoryMaxBytes: number | null;
}

export interface TimerReading {
  readonly name: string;
  readonly activeState: string;
  readonly result: string;
  readonly ageHours: number | null;
}

export interface SocketListenerReading {
  readonly address: string;
  readonly port: number;
  readonly process: string;
}

export interface LogNoiseEntry {
  readonly source: string;
  readonly count: number;
  readonly sample: string;
}

export interface StockAlertHit {
  readonly unit: string;
  readonly label: string;
  readonly matchedPattern: string;
  readonly sample: string;
}

export interface HostProbeSnapshot {
  readonly name: string;
  readonly reachable: boolean;
  readonly error?: string | undefined;
  readonly elapsedMs: number;
  readonly hostRamBytes: number;
  readonly ramAvailableBytes: number;
  readonly diskUsedPct: number;
  readonly swapUsedPct: number;
  readonly zombieCount: number;
  readonly oomKills7d: number;
  readonly oomKills14d: number;
  readonly idleBrowserProcCount: number;
  readonly idleBrowserRssBytes: number;
  readonly slices: readonly SliceReading[];
  readonly failedSystemUnits: readonly string[];
  readonly failedUserUnits: readonly string[];
  readonly timers: readonly TimerReading[];
  readonly releaseDirCounts: Readonly<Record<string, number>>;
  readonly exitedContainers: number | null;
  readonly staleCaddyBackupCount: number | null;
  readonly pg?: {
    readonly ok: boolean;
    readonly error?: string | undefined;
    readonly archiveMode: string | null;
    readonly walLevel: string | null;
    readonly maxConnections: number | null;
    readonly sharedBuffersMb: number | null;
    readonly activeConnections: number | null;
    readonly idleConnections: number | null;
    readonly archiverFailedCount: number | null;
  } | undefined;
  readonly backups?: {
    readonly backupAgeHours: number | null;
    readonly backupResult: string | null;
    readonly doctorResult: string | null;
    readonly restoreDrillAgeDays: number | null;
    readonly restoreDrillResult: string | null;
    readonly deadmanStatus: 'configured' | 'not_configured' | 'unknown';
  } | undefined;
  readonly security?: {
    readonly ufwActive: boolean | null;
    readonly sshRateLimited: boolean | null;
    readonly sshPasswordAuth: boolean | null;
    readonly sshPermitRootLogin: string | null;
    readonly listeners: readonly SocketListenerReading[];
    readonly lockFiles: Readonly<Record<string, boolean>>;
    readonly envDistDrift: boolean | null;
  } | undefined;
  readonly logs?: {
    readonly topRepeatedLines24h: readonly LogNoiseEntry[];
    readonly intentional401Configs: readonly string[];
    readonly deadUpstreamHits: readonly LogNoiseEntry[];
    readonly stockHits: readonly StockAlertHit[];
  } | undefined;
}

export interface EdgeProbeSnapshot {
  readonly hostname: string;
  readonly path: string;
  readonly dnsResolved: boolean;
  readonly dnsRecordCount: number;
  readonly dnsError?: string | undefined;
  readonly tlsOk: boolean;
  readonly certDaysRemaining: number | null;
  readonly certIssuer: string | null;
  readonly tlsError?: string | undefined;
  readonly httpStatus: number | null;
  readonly latencyMs: number | null;
  readonly location: string | null;
  readonly headers: Readonly<Record<string, string>>;
  readonly httpError?: string | undefined;
}

export interface AuditFinding {
  readonly id: string;
  readonly target: string;
  readonly layer: AuditLayer;
  readonly severity: Exclude<AuditSeverity, 'pass'>;
  readonly code: string;
  readonly detail: string;
}

export interface LayerSummary {
  readonly layer: AuditLayer;
  readonly name: string;
  readonly status: RagStatus;
  readonly failCount: number;
  readonly warnCount: number;
}

export interface HostAuditResult {
  readonly name: string;
  readonly reachable: boolean;
  readonly status: RagStatus;
  readonly elapsedMs: number;
  readonly layers: readonly LayerSummary[];
  readonly findings: readonly AuditFinding[];
  readonly metrics: {
    readonly diskUsedPct: number;
    readonly swapUsedPct: number;
    readonly oomKills7d: number;
    readonly oomKills14d: number;
    readonly failedSystemUnits: number;
    readonly failedUserUnits: number;
    readonly exitedContainers: number | null;
    readonly pgArchiveMode: string | null;
  };
}

export interface EdgeAuditResult {
  readonly hostname: string;
  readonly status: RagStatus;
  readonly httpStatus: number | null;
  readonly certDaysRemaining: number | null;
  readonly latencyMs: number | null;
  readonly findings: readonly AuditFinding[];
}

export interface LiveAuditReceipt {
  readonly schema: typeof LIVE_AUDIT_SCHEMA;
  readonly estate: string;
  readonly auditedAt: string;
  readonly status: RagStatus;
  readonly unreachableHosts: readonly string[];
  readonly summary: {
    readonly hostsChecked: number;
    readonly edgeChecked: number;
    readonly failCount: number;
    readonly warnCount: number;
  };
  readonly hosts: readonly HostAuditResult[];
  readonly edge: readonly EdgeAuditResult[];
  readonly findings: readonly AuditFinding[];
  readonly digestSha256: string;
}

export interface LiveAuditDiff {
  readonly schema: 'siso.live-audit-diff/1';
  readonly previousAuditedAt: string;
  readonly currentAuditedAt: string;
  readonly previousStatus: RagStatus;
  readonly currentStatus: RagStatus;
  readonly newFailures: readonly AuditFinding[];
  readonly resolvedFailures: readonly AuditFinding[];
  readonly newWarnings: readonly AuditFinding[];
  readonly resolvedWarnings: readonly AuditFinding[];
  readonly unchangedCount: number;
}

function asString(value: unknown, fieldName: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`manifest: ${fieldName} must be a non-empty string`);
  return value.trim();
}

function optString(value: unknown, fieldName: string): string | undefined {
  if (value === undefined) return undefined;
  return asString(value, fieldName);
}

function optBool(value: unknown, fieldName: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') throw new Error(`manifest: ${fieldName} must be a boolean`);
  return value;
}

function optNum(value: unknown, fieldName: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(`manifest: ${fieldName} must be a finite number`);
  return value;
}

function optStrings(value: unknown, fieldName: string): readonly string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new Error(`manifest: ${fieldName} must be an array of strings`);
  return value.map((item, idx) => asString(item, `${fieldName}[${idx}]`));
}

function optNumbers(value: unknown, fieldName: string): readonly number[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new Error(`manifest: ${fieldName} must be an array of numbers`);
  return value.map((item, idx) => {
    const n = optNum(item, `${fieldName}[${idx}]`);
    if (n === undefined) throw new Error(`manifest: ${fieldName}[${idx}] must be a number`);
    return n;
  });
}

function parsePg(raw: unknown, prefix: string): PgExpectationSpec | undefined {
  if (raw === undefined) return undefined;
  if (!isRecord(raw)) throw new Error(`manifest: ${prefix}.pg must be an object`);
  const archive = raw['expectArchiveMode'];
  if (archive !== undefined && archive !== 'on' && archive !== 'always' && archive !== 'off') {
    throw new Error(`manifest: ${prefix}.pg.expectArchiveMode must be on|always|off`);
  }
  return {
    dbName: asString(raw['dbName'], `${prefix}.pg.dbName`),
    sudoUser: optString(raw['sudoUser'], `${prefix}.pg.sudoUser`),
    pgUser: optString(raw['pgUser'], `${prefix}.pg.pgUser`),
    port: optNum(raw['port'], `${prefix}.pg.port`),
    expectArchiveMode: archive,
    minMaxConnections: optNum(raw['minMaxConnections'], `${prefix}.pg.minMaxConnections`),
    minSharedBuffersMb: optNum(raw['minSharedBuffersMb'], `${prefix}.pg.minSharedBuffersMb`),
    maxIdleConnRatio: optNum(raw['maxIdleConnRatio'], `${prefix}.pg.maxIdleConnRatio`),
  };
}

function parseHost(raw: unknown, idx: number): HostTargetSpec {
  const prefix = `hosts[${idx}]`;
  if (!isRecord(raw)) throw new Error(`manifest: ${prefix} must be an object`);
  const releaseDirs = raw['releaseDirs'] === undefined
    ? undefined
    : Array.isArray(raw['releaseDirs'])
      ? raw['releaseDirs'].map((r, rIdx) => {
          if (!isRecord(r)) throw new Error(`manifest: ${prefix}.releaseDirs[${rIdx}] must be an object`);
          return {
            path: asString(r['path'], `${prefix}.releaseDirs[${rIdx}].path`),
            maxCount: optNum(r['maxCount'], `${prefix}.releaseDirs[${rIdx}].maxCount`),
          };
        })
      : (() => { throw new Error(`manifest: ${prefix}.releaseDirs must be an array`); })();

  const timers = raw['timers'] === undefined
    ? undefined
    : Array.isArray(raw['timers'])
      ? raw['timers'].map((t, tIdx) => {
          if (!isRecord(t)) throw new Error(`manifest: ${prefix}.timers[${tIdx}] must be an object`);
          return {
            name: asString(t['name'], `${prefix}.timers[${tIdx}].name`),
            userUnit: optBool(t['userUnit'], `${prefix}.timers[${tIdx}].userUnit`),
            maxStaleHours: optNum(t['maxStaleHours'], `${prefix}.timers[${tIdx}].maxStaleHours`),
          };
        })
      : (() => { throw new Error(`manifest: ${prefix}.timers must be an array`); })();

  const backupsRaw = raw['backups'];
  const backups: BackupExpectationSpec | undefined = backupsRaw === undefined
    ? undefined
    : isRecord(backupsRaw)
      ? {
          backupUnit: optString(backupsRaw['backupUnit'], `${prefix}.backups.backupUnit`),
          doctorUnit: optString(backupsRaw['doctorUnit'], `${prefix}.backups.doctorUnit`),
          restoreDrillUnit: optString(backupsRaw['restoreDrillUnit'], `${prefix}.backups.restoreDrillUnit`),
          maxBackupAgeHours: optNum(backupsRaw['maxBackupAgeHours'], `${prefix}.backups.maxBackupAgeHours`),
          maxRestoreDrillDays: optNum(backupsRaw['maxRestoreDrillDays'], `${prefix}.backups.maxRestoreDrillDays`),
          requireDeadman: optBool(backupsRaw['requireDeadman'], `${prefix}.backups.requireDeadman`),
          deadmanLogUnits: optStrings(backupsRaw['deadmanLogUnits'], `${prefix}.backups.deadmanLogUnits`),
          userUnits: optBool(backupsRaw['userUnits'], `${prefix}.backups.userUnits`),
        }
      : (() => { throw new Error(`manifest: ${prefix}.backups must be an object`); })();

  const secRaw = raw['security'];
  const security: SecurityExpectationSpec | undefined = secRaw === undefined
    ? undefined
    : isRecord(secRaw)
      ? {
          requireUfw: optBool(secRaw['requireUfw'], `${prefix}.security.requireUfw`),
          requireSshLimit: optBool(secRaw['requireSshLimit'], `${prefix}.security.requireSshLimit`),
          publicPorts: optNumbers(secRaw['publicPorts'], `${prefix}.security.publicPorts`),
          lockFiles: optStrings(secRaw['lockFiles'], `${prefix}.security.lockFiles`),
          envDistDrift: secRaw['envDistDrift'] === undefined
            ? undefined
            : isRecord(secRaw['envDistDrift'])
              ? {
                  envPath: asString(secRaw['envDistDrift']['envPath'], `${prefix}.security.envDistDrift.envPath`),
                  distPath: asString(secRaw['envDistDrift']['distPath'], `${prefix}.security.envDistDrift.distPath`),
                  envMarker: asString(secRaw['envDistDrift']['envMarker'], `${prefix}.security.envDistDrift.envMarker`),
                  distMarker: asString(secRaw['envDistDrift']['distMarker'], `${prefix}.security.envDistDrift.distMarker`),
                }
              : (() => { throw new Error(`manifest: ${prefix}.security.envDistDrift must be an object`); })(),
        }
      : (() => { throw new Error(`manifest: ${prefix}.security must be an object`); })();

  const logsRaw = raw['logs'];
  const logs: LogExpectationSpec | undefined = logsRaw === undefined
    ? undefined
    : isRecord(logsRaw)
      ? {
          units: optStrings(logsRaw['units'], `${prefix}.logs.units`),
          userUnits: optStrings(logsRaw['userUnits'], `${prefix}.logs.userUnits`),
          containers: optStrings(logsRaw['containers'], `${prefix}.logs.containers`),
          noiseThreshold24h: optNum(logsRaw['noiseThreshold24h'], `${prefix}.logs.noiseThreshold24h`),
          probeConfigPaths: optStrings(logsRaw['probeConfigPaths'], `${prefix}.logs.probeConfigPaths`),
          deadUpstreamUnits: optStrings(logsRaw['deadUpstreamUnits'], `${prefix}.logs.deadUpstreamUnits`),
          stockUnits: logsRaw['stockUnits'] === undefined
            ? undefined
            : Array.isArray(logsRaw['stockUnits'])
              ? logsRaw['stockUnits'].map((su, sIdx) => {
                  if (!isRecord(su)) throw new Error(`manifest: ${prefix}.logs.stockUnits[${sIdx}] must be an object`);
                  const pats = optStrings(su['failPatterns'], `${prefix}.logs.stockUnits[${sIdx}].failPatterns`);
                  if (!pats || pats.length === 0) {
                    throw new Error(`manifest: ${prefix}.logs.stockUnits[${sIdx}].failPatterns must be non-empty`);
                  }
                  return {
                    unit: asString(su['unit'], `${prefix}.logs.stockUnits[${sIdx}].unit`),
                    userUnit: optBool(su['userUnit'], `${prefix}.logs.stockUnits[${sIdx}].userUnit`),
                    stateFile: optString(su['stateFile'], `${prefix}.logs.stockUnits[${sIdx}].stateFile`),
                    failPatterns: pats,
                    label: optString(su['label'], `${prefix}.logs.stockUnits[${sIdx}].label`),
                  };
                })
              : (() => { throw new Error(`manifest: ${prefix}.logs.stockUnits must be an array`); })(),
        }
      : (() => { throw new Error(`manifest: ${prefix}.logs must be an object`); })();

  return {
    name: asString(raw['name'], `${prefix}.name`),
    sshTarget: asString(raw['sshTarget'], `${prefix}.sshTarget`),
    checkUserUnits: optBool(raw['checkUserUnits'], `${prefix}.checkUserUnits`),
    cgroupSlices: optStrings(raw['cgroupSlices'], `${prefix}.cgroupSlices`),
    maxCgroupRamRatio: optNum(raw['maxCgroupRamRatio'], `${prefix}.maxCgroupRamRatio`),
    maxIdleBrowserRamRatio: optNum(raw['maxIdleBrowserRamRatio'], `${prefix}.maxIdleBrowserRamRatio`),
    browserProcPattern: optString(raw['browserProcPattern'], `${prefix}.browserProcPattern`),
    diskWarnPct: optNum(raw['diskWarnPct'], `${prefix}.diskWarnPct`),
    diskFailPct: optNum(raw['diskFailPct'], `${prefix}.diskFailPct`),
    swapFailPct: optNum(raw['swapFailPct'], `${prefix}.swapFailPct`),
    releaseDirs,
    caddyDir: optString(raw['caddyDir'], `${prefix}.caddyDir`),
    checkDocker: optBool(raw['checkDocker'], `${prefix}.checkDocker`),
    maxExitedContainers: optNum(raw['maxExitedContainers'], `${prefix}.maxExitedContainers`),
    timers,
    pg: parsePg(raw['pg'], prefix),
    backups,
    security,
    logs,
  };
}

function parseEdge(raw: unknown, idx: number): EdgeTargetSpec {
  const prefix = `edge[${idx}]`;
  if (!isRecord(raw)) throw new Error(`manifest: ${prefix} must be an object`);
  return {
    hostname: asString(raw['hostname'], `${prefix}.hostname`),
    path: optString(raw['path'], `${prefix}.path`),
    expectedStatus: optNum(raw['expectedStatus'], `${prefix}.expectedStatus`),
    expectedRedirectIncludes: optString(raw['expectedRedirectIncludes'], `${prefix}.expectedRedirectIncludes`),
    requireHsts: optBool(raw['requireHsts'], `${prefix}.requireHsts`),
    requireHstsIncludeSubDomains: optBool(raw['requireHstsIncludeSubDomains'], `${prefix}.requireHstsIncludeSubDomains`),
    requireNosniff: optBool(raw['requireNosniff'], `${prefix}.requireNosniff`),
    requireReferrerPolicy: optBool(raw['requireReferrerPolicy'], `${prefix}.requireReferrerPolicy`),
    requireCsp: optBool(raw['requireCsp'], `${prefix}.requireCsp`),
    requireFrameOptions: optBool(raw['requireFrameOptions'], `${prefix}.requireFrameOptions`),
    certWarnDays: optNum(raw['certWarnDays'], `${prefix}.certWarnDays`),
    certFailDays: optNum(raw['certFailDays'], `${prefix}.certFailDays`),
    tlsOnly: optBool(raw['tlsOnly'], `${prefix}.tlsOnly`),
  };
}

export function parseLiveAuditManifest(raw: unknown): LiveAuditManifest {
  if (!isRecord(raw)) throw new Error('manifest must be a JSON object');
  if (raw['schema'] !== 'siso.live-estate/1') {
    throw new Error(`manifest: expected schema "siso.live-estate/1", got "${String(raw['schema'])}"`);
  }
  const estate = asString(raw['estate'], 'estate');
  const hostsRaw = raw['hosts'] ?? [];
  const edgeRaw = raw['edge'] ?? [];
  if (!Array.isArray(hostsRaw)) throw new Error('manifest: hosts must be an array');
  if (!Array.isArray(edgeRaw)) throw new Error('manifest: edge must be an array');
  const hosts = hostsRaw.map((h, i) => parseHost(h, i));
  const edge = edgeRaw.map((e, i) => parseEdge(e, i));
  if (hosts.length === 0 && edge.length === 0) {
    throw new Error('manifest: declare at least one host or edge target');
  }
  return { schema: 'siso.live-estate/1', estate, hosts, edge };
}

/** Resolve an `sshTarget` entry: plain SSH alias or `env:VAR_NAME` (fail-closed if unset). */
export function resolveSshTarget(
  sshTarget: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  if (!sshTarget.startsWith('env:')) return sshTarget;
  const varName = sshTarget.slice(4).trim();
  if (!/^[A-Z_][A-Z0-9_]*$/.test(varName)) {
    throw new Error(`invalid env sshTarget "${sshTarget}"`);
  }
  const val = env[varName]?.trim() ?? '';
  if (!val) throw new Error(`required SSH target env var ${varName} is unset`);
  return val;
}
