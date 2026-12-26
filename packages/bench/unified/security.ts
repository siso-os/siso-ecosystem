// SPDX-License-Identifier: MIT
// Security dimension: secrets, SQL concat, shell injection, denied SPDX licenses, enterprise ee/ dirs, and private leaks.
import type { CapResult, Facts, GradeReport } from '../../code-grader/index.ts';
import { findSecrets, redact } from '../../contract/contract.api.ts';
import { checkLicenseManifests, DOC_AWS_KEY_RE, findEnterpriseEeDirs, scanPrivacyLeaks } from './security-scanners.ts';
import { scanShellInjectInSource, scanSqlConcatInSource, TEST_OR_FIXTURE_SEG } from './security-scanners.ts';
import { ANY_TEST_RE, clamp100, lineAtOffset, mkCeiling, mkDim, mkFinding, mkHit, mkPartner, SECRET_SKIP_FILES } from './types.ts';
import type { BenchHit, CeilingHit, DimensionFinding, DimensionScore } from './types.ts';

const FIX_EE = 'Remove proprietary ee/ trees from OSS/MIT repositories.';
const FIX_PATH = 'Replace hardcoded home directory paths with relative paths or environment variables.';
const FIX_TAILNET = 'Remove private tailnet hostnames and RFC 6598 CGNAT host IPs; read host config from env.';
const FIX_SEC_CEIL = 'Remove hardcoded credentials immediately, rotate exposed keys, and inject via environment variables.';
const FIX_SEC_FIND = 'Move secrets to runtime env vars and rotate exposed credentials.';
const FIX_SQL_CEIL = 'Use parameterized queries ($1, $2) or a safe sql`` template tag.';
const FIX_SQL_FIND = 'Parameterize SQL values instead of interpolating or concatenating strings.';
const FIX_SH_CEIL = 'Use execFile/spawnSync(bin, [arg1, arg2]) with an argument array and shell: false.';
const FIX_SH_FIND = 'Pass arguments as an argv array to execFileSync/spawnSync without a shell.';
const FIX_SPDX_CEIL = 'Replace AGPL/GPL/BSL/FSL/SSPL/ELv2/SUL/MSCL packages or fix the manifest SPDX license to MIT/Apache-2.0.';
const FIX_SPDX_FIND = 'Use permissive MIT/Apache-2.0/BSD/ISC dependencies and remove denied SPDX declarations.';
const CLEAN_SEC_SUMMARY = 'Clean: 0 secrets, 0 injections, 0 denied SPDX, 0 ee/ dirs, 0 private leaks';
const PARTNER_OK_SEC = 'No security or license ceiling triggered.';
const PARTNER_BAD_SEC = 'Hard ceiling <= 55 active.';

interface SecurityBuckets {
  readonly secretHits: BenchHit[];
  readonly sqlHits: BenchHit[];
  readonly shellHits: BenchHit[];
  readonly privatePathHits: BenchHit[];
  readonly tailnetHits: BenchHit[];
}
interface SeenSets {
  readonly secrets: Set<string>;
  readonly sql: Set<string>;
  readonly shell: Set<string>;
  readonly priv: Set<string>;
  readonly tailnet: Set<string>;
}
interface CriticalSpec { readonly id: string; readonly reason: string; readonly msg: string; readonly cFix: string; readonly fFix: string }

function pushUnique(list: BenchHit[], seen: Set<string>, h: BenchHit): void {
  const k = `${h.file}:${h.line}:${h.detail}`;
  if (!seen.has(k)) { seen.add(k); list.push(h); }
}

function mergeCodeGraderInjectionCap(facts: Facts, cgInjCap: CapResult | undefined, b: SecurityBuckets, seen: SeenSets): void {
  if (cgInjCap === undefined) return;
  for (const file of new Set(cgInjCap.hits.map((h) => h.file))) {
    const sf = facts.byRel.get(file);
    if (sf !== undefined && sf.ts) {
      for (const sh of scanSqlConcatInSource(sf.rel, sf.noComments)) pushUnique(b.sqlHits, seen.sql, sh);
      for (const ch of scanShellInjectInSource(sf.rel, sf.noComments)) pushUnique(b.shellHits, seen.shell, ch);
    }
  }
  const covered = new Set([...b.secretHits, ...b.sqlHits, ...b.shellHits].map((h) => `${h.file}:${h.line}`));
  for (const h of cgInjCap.hits) {
    if (!covered.has(`${h.file}:${h.line}`)) pushUnique(b.secretHits, seen.secrets, mkHit(h.file, h.line, 'code-grader injection-or-secret hit'));
  }
}

function collectSecurityBuckets(facts: Facts, grade: GradeReport): SecurityBuckets {
  const b: SecurityBuckets = { secretHits: [], sqlHits: [], shellHits: [], privatePathHits: [], tailnetHits: [] };
  const seen: SeenSets = { secrets: new Set(), sql: new Set(), shell: new Set(), priv: new Set(), tailnet: new Set() };
  for (const f of facts.files) {
    if (f.kind === 'fixture' || f.kind === 'test' || ANY_TEST_RE.test(f.rel) || TEST_OR_FIXTURE_SEG.test(f.rel)) continue;
    if (!SECRET_SKIP_FILES.test(f.rel)) {
      for (const hit of findSecrets(f.text)) {
        const h = mkHit(f.rel, lineAtOffset(f.text, hit.index), `${hit.id}: ${redact(hit.match)}`);
        if (!DOC_AWS_KEY_RE.test(hit.match)) pushUnique(b.secretHits, seen.secrets, h);
      }
      scanPrivacyLeaks(f.rel, f.text, b.privatePathHits, seen.priv, b.tailnetHits, seen.tailnet, pushUnique);
    }
    if (!f.ts && /\.[cm]?jsx?$/.test(f.rel)) {
      for (const h of scanSqlConcatInSource(f.rel, f.text)) pushUnique(b.sqlHits, seen.sql, h);
      for (const h of scanShellInjectInSource(f.rel, f.text)) pushUnique(b.shellHits, seen.shell, h);
    }
  }
  mergeCodeGraderInjectionCap(facts, grade.caps.find((c) => c.id === 'injection-or-secret'), b, seen);
  return b;
}

function addCriticalRule(ceilings: CeilingHit[], findings: DimensionFinding[], spec: CriticalSpec, hits: readonly BenchHit[]): number {
  if (hits.length === 0) return 0;
  const samples = hits.slice(0, 5);
  ceilings.push(mkCeiling(spec.id, 55, 'security', `${spec.reason} (${hits.length} hit(s))`, spec.cFix, hits.length, samples));
  findings.push(mkFinding(spec.id, 'critical', `${hits.length} ${spec.msg} (hard ceiling <= 55).`, spec.fFix, hits.length, 45, samples));
  return 45;
}

function addHygieneSecurityWarnings(b: SecurityBuckets, eeDirs: readonly string[], findings: DimensionFinding[]): number {
  let penalty = 0;
  if (eeDirs.length > 0) {
    penalty += 20;
    const msg = `${eeDirs.length} enterprise ee/ folder(s) detected (${eeDirs.slice(0, 3).join(', ')}).`;
    const samples = eeDirs.slice(0, 5).map((d) => mkHit(d, 0, 'enterprise ee/ directory'));
    findings.push(mkFinding('security:enterprise-ee', 'high', msg, FIX_EE, eeDirs.length, 20, samples));
  }
  if (b.privatePathHits.length > 0) {
    penalty += 15;
    const msg = `${b.privatePathHits.length} personal OS home-path literal(s) found.`;
    findings.push(mkFinding('security:personal-path', 'high', msg, FIX_PATH, b.privatePathHits.length, 15, b.privatePathHits.slice(0, 5)));
  }
  if (b.tailnetHits.length > 0) {
    penalty += 15;
    const msg = `${b.tailnetHits.length} private tailnet hostname or CGNAT IP literal(s) found.`;
    findings.push(mkFinding('security:tailnet-leak', 'high', msg, FIX_TAILNET, b.tailnetHits.length, 15, b.tailnetHits.slice(0, 5)));
  }
  return penalty;
}

export function scoreSecurity(root: string, facts: Facts, grade: GradeReport): { readonly dimension: DimensionScore; readonly ceilings: CeilingHit[] } {
  const b = collectSecurityBuckets(facts, grade);
  const licenseHits = checkLicenseManifests(root, facts);
  const eeDirs = findEnterpriseEeDirs(root);
  const ceilings: CeilingHit[] = [];
  const findings: DimensionFinding[] = [];
  let penalty = 0;
  const rules: readonly [CriticalSpec, readonly BenchHit[]][] = [
    [{ id: 'security:secret', reason: 'Confirmed credential/secret shape in repository', msg: 'confirmed secret shape(s) detected',
      cFix: FIX_SEC_CEIL, fFix: FIX_SEC_FIND }, b.secretHits],
    [{ id: 'security:sql-concat', reason: 'SQL built by string concatenation or unsafe template interpolation',
      msg: 'SQL string concatenation/interpolation hit(s)', cFix: FIX_SQL_CEIL, fFix: FIX_SQL_FIND }, b.sqlHits],
    [{ id: 'security:shell-injection', reason: 'Dynamic shell command string detected', msg: 'shell injection pattern(s) detected',
      cFix: FIX_SH_CEIL, fFix: FIX_SH_FIND }, b.shellHits],
    [{ id: 'security:denied-spdx', reason: 'Denied SPDX license or license-trap dependency', msg: 'denied SPDX license/trap hit(s)',
      cFix: FIX_SPDX_CEIL, fFix: FIX_SPDX_FIND }, licenseHits],
  ];
  for (const [spec, hits] of rules) penalty += addCriticalRule(ceilings, findings, spec, hits);
  penalty += addHygieneSecurityWarnings(b, eeDirs, findings);

  const hardHits = b.secretHits.length + b.sqlHits.length + b.shellHits.length + licenseHits.length;
  let score = clamp100(100 - penalty);
  if (hardHits > 0) score = Math.min(score, 55);
  const privacyCount = b.privatePathHits.length + b.tailnetHits.length;
  const summary = hardHits > 0
    ? `${hardHits} critical hit(s) (secrets=${b.secretHits.length}, sql=${b.sqlHits.length}, shell=${b.shellHits.length}, spdx=${licenseHits.length})`
    : findings.length > 0 ? `0 critical hits; ${findings.length} hygiene/privacy warning(s)` : CLEAN_SEC_SUMMARY;
  const pOk = hardHits === 0 && eeDirs.length === 0 && privacyCount === 0;
  const pVal = `${hardHits} critical hit(s), ${eeDirs.length} ee/, ${privacyCount} privacy`;
  const partner = mkPartner('hard-ceiling-guard', pVal, pOk, hardHits === 0 ? PARTNER_OK_SEC : PARTNER_BAD_SEC);
  const metrics = {
    secrets: b.secretHits.length, sqlConcat: b.sqlHits.length, shellInjection: b.shellHits.length,
    deniedSpdx: licenseHits.length, enterpriseEeDirs: eeDirs.length,
    personalPaths: b.privatePathHits.length, tailnetLeaks: b.tailnetHits.length,
  };
  return { dimension: mkDim('security', 'Security, License & Secret Fence', 'MEASURED', score, summary, partner, findings, metrics), ceilings };
}
