// T4-REALITY Anti-Fake Gates (5 Lauren Tan Reality Checks, generalized MIT zero-dep module):
//   1. no-prod-stubs             refuses closed*/NO_*/stub*/fake*/NOT_WIRED/503 stubs in prod entrypoints (0 files = FAIL)
//   2. conformance-immutability  verifies SHA-256 lock on external specs/conformance/ so rewrite lanes cannot edit their oracle
//   3. real-io-ratio             classifies test suites into Tier A (real metal), Tier B (loopback twin), Tier C (in-memory)
//   4. non-vacuous-parity        rejects double-failure `a === b` false passes (null, [], {}, error, ok:false, status >= 400)
//   5. cross-binary-shadow-diff  enforces distinct pid, distinct binaryPath, and distinct baseUrl between primary and shadow
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { isRecord } from '../contract/contract.api.ts';

export interface RealityFinding {
  readonly gate: 'no-prod-stubs' | 'conformance-lock' | 'real-io-ratio' | 'non-vacuous-parity' | 'cross-binary-shadow';
  readonly file: string;
  readonly line: number;
  readonly code: string;
  readonly message: string;
}

const STUB_IDENT_RE = new RegExp(
  '\\b(NO_[A-Z][A-Z0-9_]*|closed[A-Z][A-Za-z0-9]*|NOT_WIRED|'
  + '(?:stub|fake|noop)(?:Client|Adapter|Port|Driver|Service|Relay|Mail|Vault|Store|Db|Handler|Provider|Api|Server|Backend)[A-Za-z0-9]*)\\b',
  'g',
);
const STUB_BODY_SIGNALS: readonly (readonly [RegExp, string])[] = [
  [/\bconfigured\s*:\s*false\b/, 'configured: false'],
  [/\blive\s*:\s*false\b/, 'live: false'],
  [/\bunavailable\s*\(/, '503 unavailable() factory'],
  [/new\s+ApiError\s*\(\s*503\b/, 'ApiError(503) factory'],
  [/['"`][^'"`]*\b(?:not (?:configured|connected|wired)|not_implemented)\b/i, 'not-wired refusal text'],
];

function stripLineComments(src: string): string {
  return src.split('\n').map((l) => (l.trimStart().startsWith('//') ? '' : l)).join('\n');
}

function lineNumberAt(src: string, index: number): number {
  return src.slice(0, index).split('\n').length;
}

/** Gate 1: Refuse stubs wired into declared production entrypoints. Scanning 0 files fails closed. */
export function scanProdStubs(
  repoRoot: string,
  entrypointRelPaths: readonly string[],
  allow: readonly { readonly file: string; readonly symbol: string; readonly why: string }[] = [],
): readonly RealityFinding[] {
  const findings: RealityFinding[] = [];
  if (entrypointRelPaths.length === 0) {
    return [{
      gate: 'no-prod-stubs', file: '<config>', line: 1, code: 'NO_ENTRYPOINTS',
      message: 'No prod entrypoints declared; a gate scanning 0 files never passes.',
    }];
  }
  for (const rel of entrypointRelPaths) {
    const abs = resolve(repoRoot, rel);
    if (!existsSync(abs)) {
      findings.push({ gate: 'no-prod-stubs', file: rel, line: 1, code: 'MISSING_ENTRYPOINT', message: `Declared prod entrypoint missing: ${rel}` });
      continue;
    }
    const code = stripLineComments(readFileSync(abs, 'utf8'));
    for (const m of code.matchAll(STUB_IDENT_RE)) {
      const sym = m[1] ?? '';
      const isAllowed = allow.some((a) => a.file === rel && a.symbol === sym && a.why.trim().length >= 10);
      if (isAllowed) continue;
      findings.push({
        gate: 'no-prod-stubs', file: rel, line: lineNumberAt(code, m.index ?? 0),
        code: 'PROD_STUB_SYMBOL', message: `Prod entrypoint references stub symbol "${sym}". Wire real I/O or document an allow exception.`,
      });
    }
    for (const [re, label] of STUB_BODY_SIGNALS) {
      const hit = re.exec(code);
      if (hit) {
        findings.push({
          gate: 'no-prod-stubs', file: rel, line: lineNumberAt(code, hit.index),
          code: 'PROD_STUB_SIGNAL', message: `Prod entrypoint contains stub signal (${label}).`,
        });
      }
    }
  }
  return findings;
}

/** Gate 2: Verify SHA-256 immutability lock on external conformance specs so rewrite lanes cannot edit their oracle. */
export function verifyConformanceLock(
  repoRoot: string,
  lock: Readonly<Record<string, string>>,
): readonly RealityFinding[] {
  const entries = Object.entries(lock);
  if (entries.length === 0) {
    return [{ gate: 'conformance-lock', file: 'specs/conformance', line: 1, code: 'EMPTY_CONFORMANCE_LOCK', message: 'Conformance lock has 0 files.' }];
  }
  const findings: RealityFinding[] = [];
  for (const [rel, expectedSha] of entries) {
    const abs = resolve(repoRoot, rel);
    if (!existsSync(abs)) {
      findings.push({ gate: 'conformance-lock', file: rel, line: 1, code: 'CONFORMANCE_MISSING', message: `Locked conformance file missing: ${rel}` });
      continue;
    }
    const gotSha = createHash('sha256').update(readFileSync(abs)).digest('hex');
    if (gotSha !== expectedSha) {
      findings.push({
        gate: 'conformance-lock', file: rel, line: 1, code: 'CONFORMANCE_TAMPERED',
        message: `Locked conformance file modified (expected ${expectedSha.slice(0, 12)}, got ${gotSha.slice(0, 12)}).`,
      });
    }
  }
  return findings;
}

export type TestTier = 'A-real-metal' | 'B-loopback-twin' | 'C-in-memory';
export interface TestTierReport {
  readonly total: number;
  readonly tierA: number;
  readonly tierB: number;
  readonly tierC: number;
  readonly realIoRatio: number;
  readonly files: readonly { readonly file: string; readonly tier: TestTier }[];
  readonly findings: readonly RealityFinding[];
}

const TIER_A_RE = /\b(initdb|postgres|pg_ctl|psql|chromium|playwright|cdp|ffmpeg|127\.0\.0\.1|localhost:\d+|spawnSync|execFileSync)\b/i;
const TIER_B_RE = /\b(createServer|http\.request|fetch\(|loopback|twin|wireDiff|shadow)\b/i;
const SUPERUSER_PG_RE = /postgres:\/\/postgres[:@]|-U\s+postgres\b|user:\s*['"]postgres['"]/;
const RESTRICTED_ROLE_RE = /\b(SET\s+ROLE|CREATE\s+ROLE|app_user|restricted_role|GRANT\s+)/i;

/** Gate 3: Classify test files into Tier A / B / C so mock-only suites cannot masquerade as production reality. */
export function classifyTestTiers(
  repoRoot: string,
  testRelPaths: readonly string[],
  opts: { readonly minTierA?: number } = {},
): TestTierReport {
  const minTierA = opts.minTierA ?? 1;
  const files: Array<{ file: string; tier: TestTier }> = [];
  const findings: RealityFinding[] = [];
  let tierA = 0;
  let tierB = 0;
  let tierC = 0;
  for (const rel of testRelPaths) {
    const abs = resolve(repoRoot, rel);
    if (!existsSync(abs)) continue;
    const src = readFileSync(abs, 'utf8');
    let tier: TestTier = 'C-in-memory';
    if (TIER_A_RE.test(src)) { tier = 'A-real-metal'; tierA++; }
    else if (TIER_B_RE.test(src)) { tier = 'B-loopback-twin'; tierB++; }
    else { tierC++; }
    files.push({ file: rel, tier });
    if (SUPERUSER_PG_RE.test(src) && !RESTRICTED_ROLE_RE.test(src)) {
      findings.push({
        gate: 'real-io-ratio', file: rel, line: 1, code: 'PG_SUPERUSER_ONLY',
        message: 'DB test connects as postgres superuser without verifying a restricted app role (hides missing GRANTs/RLS).',
      });
    }
  }
  const total = files.length;
  if (tierA < minTierA) {
    findings.push({
      gate: 'real-io-ratio', file: '<tests>', line: 1, code: 'INSUFFICIENT_TIER_A',
      message: `Only ${tierA} Tier-A real-metal test file(s) found (minimum ${minTierA} required for T4-REALITY).`,
    });
  }
  return {
    total, tierA, tierB, tierC,
    realIoRatio: total === 0 ? 0 : Number(((tierA + tierB) / total).toFixed(3)),
    files, findings,
  };
}

/** Gate 4: Detect vacuous answers (null, empty, false, error envelope, 4xx/5xx) so double-failure parity never passes. */
export function isVacuous(v: unknown): boolean {
  if (v === null || v === undefined || v === '' || v === false || (typeof v === 'number' && Number.isNaN(v))) return true;
  if (Array.isArray(v)) return v.every(isVacuous);
  if (!isRecord(v)) return false;
  if (v['ok'] === false || 'error' in v || (typeof v['status'] === 'number' && v['status'] >= 400)) return true;
  if ('data' in v && Object.keys(v).length <= 2) return isVacuous(v['data']);
  return Object.values(v).every(isVacuous);
}

export type ParityVerdict = 'PASS' | 'DIFF' | 'VACUOUS';

export function nonVacuousMatch(a: unknown, b: unknown): { readonly verdict: ParityVerdict; readonly why: string } {
  if (JSON.stringify(a) !== JSON.stringify(b)) return { verdict: 'DIFF', why: 'primary and shadow outputs differ' };
  if (isVacuous(a) || isVacuous(b)) return { verdict: 'VACUOUS', why: 'both sides returned vacuous/failed output; equal because both did nothing' };
  return { verdict: 'PASS', why: 'equal and non-vacuous' };
}

export function assertNonVacuousMatch(a: unknown, b: unknown, label = 'parity'): void {
  const res = nonVacuousMatch(a, b);
  if (res.verdict !== 'PASS') throw new Error(`${label}: ${res.verdict}: ${res.why}`);
}

export interface ShadowTarget {
  readonly label: string;
  readonly pid: number;
  readonly binaryPath: string;
  readonly baseUrl: string;
}

/** Gate 5: Refuse self-comparing shadow diffs by requiring distinct PID, distinct binaryPath, and distinct baseUrl. */
export function assertDistinctShadowBinaries(primary: ShadowTarget, shadow: ShadowTarget): readonly RealityFinding[] {
  const findings: RealityFinding[] = [];
  if (!Number.isInteger(primary.pid) || !Number.isInteger(shadow.pid) || primary.pid <= 0 || shadow.pid <= 0) {
    findings.push({
      gate: 'cross-binary-shadow', file: '<shadow>', line: 1, code: 'INVALID_PID',
      message: 'Both primary and shadow must report positive OS PIDs.',
    });
  } else if (primary.pid === shadow.pid) {
    findings.push({
      gate: 'cross-binary-shadow', file: '<shadow>', line: 1, code: 'SAME_PID',
      message: `Self-comparison blocked: primary and shadow share PID ${primary.pid}.`,
    });
  }
  if (resolve(primary.binaryPath) === resolve(shadow.binaryPath)) {
    findings.push({
      gate: 'cross-binary-shadow', file: primary.binaryPath, line: 1, code: 'SAME_BINARY',
      message: `Self-comparison blocked: primary and shadow share binaryPath ${primary.binaryPath}.`,
    });
  }
  if (primary.baseUrl.replace(/\/+$/, '') === shadow.baseUrl.replace(/\/+$/, '')) {
    findings.push({
      gate: 'cross-binary-shadow', file: '<shadow>', line: 1, code: 'SAME_BASE_URL',
      message: `Self-comparison blocked: primary and shadow share baseUrl ${primary.baseUrl}.`,
    });
  }
  return findings;
}

/** Hash helper for generating specs/conformance/ SHA-256 lock manifests. */
export function buildConformanceLock(repoRoot: string, relPaths: readonly string[]): Readonly<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const rel of relPaths.toSorted()) {
    out[rel] = createHash('sha256').update(readFileSync(join(repoRoot, rel))).digest('hex');
  }
  return out;
}
