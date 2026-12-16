// kit-drift-guard: a client repo pins the kit it was stamped with in `kit.lock`. When the upstream kit graduates a new
// verify gate, a client pinned several minors back never runs it, and its tier stays green against a rulebook that has
// moved on. This guard compares the lock to the local upstream (version and commit), fails closed when the client is
// more than `maxMinorBehind` minors behind or on another major, and lists every graduated gate the client skips.
// It also refuses machine-specific absolute paths in the lock (a lock must be portable across machines and CI).
import { finding, isRecord, report, stringField } from './types.ts';
import type { Finding, GateReport } from './types.ts';

const GATE = 'kit-drift';

export interface SemVer {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
}

export interface KitLock {
  readonly kitVersion: string;
  readonly ref: string;
  readonly enabledGates: readonly string[];
  readonly waivedGates: Readonly<Record<string, string>>;
  readonly absolutePaths: readonly string[];
}

export interface GraduatedGate {
  readonly id: string;
  /** The upstream version that graduated this gate into the default verify set. */
  readonly since: string;
}

export interface UpstreamKit {
  readonly version: string;
  readonly ref: string;
  readonly graduated: readonly GraduatedGate[];
}

export interface DriftPolicy {
  readonly maxMinorBehind?: number;
}

export function parseSemver(text: string): SemVer | undefined {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(text.trim());
  if (m === null) return undefined;
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]) };
}

export function compareSemver(a: SemVer, b: SemVer): number {
  return a.major - b.major || a.minor - b.minor || a.patch - b.patch;
}

const ABSOLUTE_PATH = /^(?:\/|[A-Za-z]:[\\/]|~[\\/])/;

function collectAbsolutePaths(value: unknown, at: string, out: string[]): void {
  if (typeof value === 'string') {
    if (ABSOLUTE_PATH.test(value)) out.push(at);
  } else if (Array.isArray(value)) {
    for (const [i, v] of value.entries()) collectAbsolutePaths(v, `${at}[${i}]`, out);
  } else if (isRecord(value)) {
    for (const [k, v] of Object.entries(value)) collectAbsolutePaths(v, at === '' ? k : `${at}.${k}`, out);
  }
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v: unknown): v is string => typeof v === 'string') : [];
}

/** Reads a kit.lock JSON value. Accepts `bedrockRef` or `ref`, and `gates` or `enabledGates`. */
export function parseKitLock(json: unknown): KitLock | undefined {
  if (!isRecord(json)) return undefined;
  const kitVersion = stringField(json, 'kitVersion');
  if (kitVersion === undefined) return undefined;
  const waivedRaw = json['waivedGates'];
  const waivedGates: Record<string, string> = {};
  if (isRecord(waivedRaw)) {
    for (const [k, v] of Object.entries(waivedRaw)) if (typeof v === 'string') waivedGates[k] = v;
  }
  const absolutePaths: string[] = [];
  collectAbsolutePaths(json, '', absolutePaths);
  return {
    kitVersion,
    ref: stringField(json, 'bedrockRef') ?? stringField(json, 'ref') ?? '',
    enabledGates: stringList(json['enabledGates'] ?? json['gates']),
    waivedGates,
    absolutePaths,
  };
}

export function checkDrift(lockJson: unknown, upstream: UpstreamKit, policy: DriftPolicy = {}): GateReport {
  const findings: Finding[] = [];
  const maxBehind = policy.maxMinorBehind ?? 1;
  const lock = parseKitLock(lockJson);
  if (lock === undefined) {
    findings.push(finding(GATE, 'LOCK_INVALID', 'hard', 'kit.lock', 'lock is not an object with a string kitVersion'));
    return report(GATE, findings, { minorsBehind: -1, skippedGates: 0 });
  }
  const pinned = parseSemver(lock.kitVersion);
  const current = parseSemver(upstream.version);
  if (pinned === undefined) findings.push(finding(GATE, 'LOCK_BAD_VERSION', 'hard', 'kit.lock', `"${lock.kitVersion}" is not semver`));
  if (current === undefined) findings.push(finding(GATE, 'UPSTREAM_BAD_VERSION', 'hard', 'upstream', `"${upstream.version}" is not semver`));
  for (const at of lock.absolutePaths) {
    findings.push(finding(GATE, 'LOCK_ABSOLUTE_PATH', 'hard', `kit.lock:${at}`, 'machine-specific absolute path; use a relative path'));
  }
  let minorsBehind = -1;
  if (pinned !== undefined && current !== undefined) {
    const order = compareSemver(pinned, current);
    if (pinned.major !== current.major) {
      findings.push(finding(GATE, order < 0 ? 'MAJOR_BEHIND' : 'MAJOR_AHEAD', 'hard', 'kit.lock',
        `pinned ${lock.kitVersion}, upstream ${upstream.version}: re-stamp across the major`));
    } else {
      minorsBehind = Math.max(0, current.minor - pinned.minor);
      if (minorsBehind > maxBehind) {
        findings.push(finding(GATE, 'MINOR_DRIFT', 'hard', 'kit.lock',
          `pinned ${lock.kitVersion} is ${minorsBehind} minors behind ${upstream.version} (max ${maxBehind})`));
      }
      if (order > 0) findings.push(finding(GATE, 'LOCK_AHEAD', 'hard', 'kit.lock', 'lock names a version newer than upstream'));
    }
    if (order === 0 && lock.ref !== '' && upstream.ref !== '' && lock.ref !== upstream.ref) {
      findings.push(finding(GATE, 'REF_MISMATCH', 'soft', 'kit.lock', 'same version, different upstream commit; re-stamp'));
    }
  }
  if (lock.ref === '') findings.push(finding(GATE, 'LOCK_NO_REF', 'soft', 'kit.lock', 'lock pins no upstream commit'));
  let skipped = 0;
  const enabled = new Set(lock.enabledGates);
  for (const gate of upstream.graduated) {
    const since = parseSemver(gate.since);
    if (since === undefined || current === undefined || compareSemver(since, current) > 0) continue;
    if (enabled.has(gate.id)) continue;
    const waiver = lock.waivedGates[gate.id];
    if (waiver !== undefined && waiver.trim().length >= 8) continue;
    skipped += 1;
    findings.push(finding(GATE, 'GRADUATED_GATE_SKIPPED', 'hard', gate.id,
      `graduated in ${gate.since}; client does not run it (enable it or waive it with a reason)`));
  }
  return report(GATE, findings, { minorsBehind, skippedGates: skipped });
}
