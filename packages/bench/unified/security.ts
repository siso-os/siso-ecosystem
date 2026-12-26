// SPDX-License-Identifier: MIT
// Security dimension: secrets, SQL concat, shell injection, denied SPDX licenses, enterprise ee/ dirs, and private leaks.
import type { CapResult, Facts, GradeReport } from '../../code-grader/index.ts';
import { findSecrets, redact } from '../../contract/contract.api.ts';
import {
  checkLicenseManifests,
  DOC_AWS_KEY_RE,
  findEnterpriseEeDirs,
  scanPrivacyLeaks,
  scanShellInjectInSource,
  scanSqlConcatInSource,
  TEST_OR_FIXTURE_SEG,
} from './security-scanners.ts';
import { ANY_TEST_RE, clamp100, lineAtOffset, SECRET_SKIP_FILES } from './types.ts';
import type { BenchHit, CeilingHit, DimensionFinding, DimensionScore } from './types.ts';

interface SecurityBuckets {
  readonly secretHits: BenchHit[];
  readonly sqlHits: BenchHit[];
  readonly shellHits: BenchHit[];
  readonly privatePathHits: BenchHit[];
  readonly tailnetHits: BenchHit[];
}

type UniquePusher = (list: BenchHit[], seen: Set<string>, h: BenchHit) => void;

const pushUnique: UniquePusher = (list, seen, h) => {
  const k = `${h.file}:${h.line}:${h.detail}`;
  if (!seen.has(k)) {
    seen.add(k);
    list.push(h);
  }
};

function mergeCodeGraderInjectionCap(
  facts: Facts,
  cgInjCap: CapResult | undefined,
  b: SecurityBuckets,
  seenSecrets: Set<string>,
  seenSql: Set<string>,
  seenShell: Set<string>,
): void {
  if (cgInjCap === undefined) return;
  const inspected = new Set<string>();
  for (const h of cgInjCap.hits) {
    if (inspected.has(h.file)) continue;
    inspected.add(h.file);
    const sf = facts.byRel.get(h.file);
    if (sf !== undefined && sf.ts) {
      for (const sh of scanSqlConcatInSource(sf.rel, sf.noComments)) pushUnique(b.sqlHits, seenSql, sh);
      for (const ch of scanShellInjectInSource(sf.rel, sf.noComments)) pushUnique(b.shellHits, seenShell, ch);
    }
  }
  const covered = new Set([...b.secretHits, ...b.sqlHits, ...b.shellHits].map((h) => `${h.file}:${h.line}`));
  for (const h of cgInjCap.hits) {
    if (!covered.has(`${h.file}:${h.line}`)) {
      pushUnique(b.secretHits, seenSecrets, { file: h.file, line: h.line, detail: 'code-grader injection-or-secret hit' });
    }
  }
}

function collectSecurityBuckets(facts: Facts, grade: GradeReport): SecurityBuckets {
  const b: SecurityBuckets = { secretHits: [], sqlHits: [], shellHits: [], privatePathHits: [], tailnetHits: [] };
  const seenSecrets = new Set<string>();
  const seenSql = new Set<string>();
  const seenShell = new Set<string>();
  const seenPrivate = new Set<string>();
  const seenTailnet = new Set<string>();
  for (const f of facts.files) {
    if (f.kind === 'fixture' || f.kind === 'test' || ANY_TEST_RE.test(f.rel) || TEST_OR_FIXTURE_SEG.test(f.rel)) continue;
    if (!SECRET_SKIP_FILES.test(f.rel)) {
      for (const hit of findSecrets(f.text)) {
        if (!DOC_AWS_KEY_RE.test(hit.match)) {
          pushUnique(b.secretHits, seenSecrets, { file: f.rel, line: lineAtOffset(f.text, hit.index), detail: `${hit.id}: ${redact(hit.match)}` });
        }
      }
      scanPrivacyLeaks(f.rel, f.text, b.privatePathHits, seenPrivate, b.tailnetHits, seenTailnet, pushUnique);
    }
    if (!f.ts && /\.[cm]?jsx?$/.test(f.rel)) {
      for (const h of scanSqlConcatInSource(f.rel, f.text)) pushUnique(b.sqlHits, seenSql, h);
      for (const h of scanShellInjectInSource(f.rel, f.text)) pushUnique(b.shellHits, seenShell, h);
    }
  }
  mergeCodeGraderInjectionCap(facts, grade.caps.find((c) => c.id === 'injection-or-secret'), b, seenSecrets, seenSql, seenShell);
  return b;
}

interface CriticalSpec {
  readonly id: string;
  readonly reason: string;
  readonly message: string;
  readonly ceilingFix: string;
  readonly findingFix: string;
  readonly hits: readonly BenchHit[];
}

function addCriticalRules(specs: readonly CriticalSpec[], ceilings: CeilingHit[], findings: DimensionFinding[]): number {
  let penalty = 0;
  for (const s of specs) {
    if (s.hits.length === 0) continue;
    penalty += 45;
    ceilings.push({
      id: s.id,
      ceiling: 55,
      dimension: 'security',
      reason: s.reason,
      fix: s.ceilingFix,
      count: s.hits.length,
      binding: true,
      samples: s.hits.slice(0, 5),
    });
    findings.push({
      id: s.id,
      severity: 'critical',
      message: s.message,
      fix: s.findingFix,
      count: s.hits.length,
      penalty: 45,
      samples: s.hits.slice(0, 5),
    });
  }
  return penalty;
}

function addHygieneSecurityWarnings(
  b: SecurityBuckets,
  eeDirs: readonly string[],
  findings: DimensionFinding[],
): number {
  let penalty = 0;
  if (eeDirs.length > 0) {
    penalty += 20;
    findings.push({
      id: 'security:enterprise-ee',
      severity: 'high',
      message: `${eeDirs.length} enterprise ee/ folder(s) detected (${eeDirs.slice(0, 3).join(', ')}).`,
      fix: 'Remove proprietary ee/ trees from OSS/MIT repositories.',
      count: eeDirs.length,
      penalty: 20,
      samples: eeDirs.slice(0, 5).map((d) => ({ file: d, line: 0, detail: 'enterprise ee/ directory' })),
    });
  }
  if (b.privatePathHits.length > 0) {
    penalty += 15;
    findings.push({
      id: 'security:personal-path',
      severity: 'high',
      message: `${b.privatePathHits.length} personal OS home-path literal(s) found.`,
      fix: 'Replace hardcoded home directory paths with relative paths or environment variables.',
      count: b.privatePathHits.length,
      penalty: 15,
      samples: b.privatePathHits.slice(0, 5),
    });
  }
  if (b.tailnetHits.length > 0) {
    penalty += 15;
    findings.push({
      id: 'security:tailnet-leak',
      severity: 'high',
      message: `${b.tailnetHits.length} private tailnet hostname or CGNAT IP literal(s) found.`,
      fix: 'Remove private tailnet hostnames and RFC 6598 CGNAT host IPs; read host config from env.',
      count: b.tailnetHits.length,
      penalty: 15,
      samples: b.tailnetHits.slice(0, 5),
    });
  }
  return penalty;
}

export function scoreSecurity(
  root: string,
  facts: Facts,
  grade: GradeReport,
): { readonly dimension: DimensionScore; readonly ceilings: CeilingHit[] } {
  const b = collectSecurityBuckets(facts, grade);
  const licenseHits = checkLicenseManifests(root, facts);
  const eeDirs = findEnterpriseEeDirs(root);
  const ceilings: CeilingHit[] = [];
  const findings: DimensionFinding[] = [];
  const critPenalty = addCriticalRules([
    {
      id: 'security:secret',
      reason: `Confirmed credential/secret shape in repository (${b.secretHits.length} hit(s))`,
      message: `${b.secretHits.length} confirmed secret shape(s) detected (hard ceiling <= 55).`,
      ceilingFix: 'Remove hardcoded credentials immediately, rotate exposed keys, and inject via environment variables.',
      findingFix: 'Move secrets to runtime env vars and rotate exposed credentials.',
      hits: b.secretHits,
    },
    {
      id: 'security:sql-concat',
      reason: `SQL built by string concatenation or unsafe template interpolation (${b.sqlHits.length} hit(s))`,
      message: `${b.sqlHits.length} SQL string concatenation/interpolation hit(s) (hard ceiling <= 55).`,
      ceilingFix: 'Use parameterized queries ($1, $2) or a safe sql`` template tag.',
      findingFix: 'Parameterize SQL values instead of interpolating or concatenating strings.',
      hits: b.sqlHits,
    },
    {
      id: 'security:shell-injection',
      reason: `Dynamic shell command string detected (${b.shellHits.length} hit(s))`,
      message: `${b.shellHits.length} shell injection pattern(s) detected (hard ceiling <= 55).`,
      ceilingFix: 'Use execFile/spawnSync(bin, [arg1, arg2]) with an argument array and shell: false.',
      findingFix: 'Pass arguments as an argv array to execFileSync/spawnSync without a shell.',
      hits: b.shellHits,
    },
    {
      id: 'security:denied-spdx',
      reason: `Denied SPDX license or license-trap dependency (${licenseHits.length} hit(s))`,
      message: `${licenseHits.length} denied SPDX license/trap hit(s) (hard ceiling <= 55).`,
      ceilingFix: 'Replace AGPL/GPL/BSL/FSL/SSPL/ELv2/SUL/MSCL packages or fix the manifest SPDX license to MIT/Apache-2.0.',
      findingFix: 'Use permissive MIT/Apache-2.0/BSD/ISC dependencies and remove denied SPDX declarations.',
      hits: licenseHits,
    },
  ], ceilings, findings);
  const penalty = critPenalty + addHygieneSecurityWarnings(b, eeDirs, findings);
  const hardHits = b.secretHits.length + b.sqlHits.length + b.shellHits.length + licenseHits.length;
  let score = clamp100(100 - penalty);
  if (hardHits > 0) score = Math.min(score, 55);
  const privacyCount = b.privatePathHits.length + b.tailnetHits.length;
  const summary = hardHits > 0
    ? `${hardHits} critical hit(s) (secrets=${b.secretHits.length}, sql=${b.sqlHits.length}, `
      + `shell=${b.shellHits.length}, spdx=${licenseHits.length})`
    : findings.length > 0
      ? `0 critical hits; ${findings.length} hygiene/privacy warning(s)`
      : 'Clean: 0 secrets, 0 injections, 0 denied SPDX, 0 ee/ dirs, 0 private leaks';

  return {
    dimension: {
      id: 'security',
      label: 'Security, License & Secret Fence',
      status: 'MEASURED',
      score,
      summary,
      partner: {
        name: 'hard-ceiling-guard',
        value: `${hardHits} critical hit(s), ${eeDirs.length} ee/, ${privacyCount} privacy`,
        ok: hardHits === 0 && eeDirs.length === 0 && privacyCount === 0,
        detail: hardHits === 0 ? 'No security or license ceiling triggered.' : 'Hard ceiling <= 55 active.',
      },
      findings,
      metrics: {
        secrets: b.secretHits.length,
        sqlConcat: b.sqlHits.length,
        shellInjection: b.shellHits.length,
        deniedSpdx: licenseHits.length,
        enterpriseEeDirs: eeDirs.length,
        personalPaths: b.privatePathHits.length,
        tailnetLeaks: b.tailnetHits.length,
      },
    },
    ceilings,
  };
}
