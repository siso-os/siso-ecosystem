// SPDX-License-Identifier: MIT
// OWASP ASVS L2 (V1-V14) & CWE Top-25 weakness-class baseline gate: fails closed if any chapter or CWE drops to 0 active controls or points at a missing file.
import type { Finding, Repo } from './source.ts';

export interface AsvsChapterControl {
  readonly chapter: string;
  readonly title: string;
  readonly level: 'L1' | 'L2';
  readonly controls: readonly string[];
  readonly cwes: readonly string[];
}

export interface CweWeaknessMapping {
  readonly cwe: string;
  readonly name: string;
  readonly controls: readonly string[];
}

export interface AsvsEvaluation {
  readonly seen: number;
  readonly findings: readonly Finding[];
  readonly chaptersCovered: number;
  readonly chaptersTotal: number;
  readonly cwesCovered: number;
  readonly cwesTotal: number;
}

export interface AsvsCheckResult {
  readonly check: 'asvs-baseline-gate';
  readonly seen: number;
  readonly findings: readonly Finding[];
}

/** OWASP ASVS L2 control matrix covering all 14 chapters (V1-V14) mapped to automated Bedrock static/runtime gates. */
export const ASVS_L2_MATRIX: readonly AsvsChapterControl[] = [
  {
    chapter: 'V1',
    title: 'Architecture, Design and Threat Modeling',
    level: 'L2',
    controls: ['packages/security-os/controls.ts', 'packages/security-os/asvs-baseline-gate.ts'],
    cwes: ['CWE-657'],
  },
  {
    chapter: 'V2',
    title: 'Authentication',
    level: 'L2',
    controls: ['packages/truth/sign-in-drill.ts', 'packages/security-os/security-headers.ts'],
    cwes: ['CWE-287', 'CWE-306'],
  },
  {
    chapter: 'V3',
    title: 'Session Management',
    level: 'L2',
    controls: ['packages/security-os/security-headers.ts', 'packages/truth/sign-in-drill.ts'],
    cwes: ['CWE-384', 'CWE-614'],
  },
  {
    chapter: 'V4',
    title: 'Access Control',
    level: 'L2',
    controls: [
      'packages/security-os/unguarded-routes.ts',
      'packages/gates/gates/capability-not-role.ts',
      'packages/db/grants-matrix-check.ts',
      'packages/lint/ast-grep/rules/v2-role-flag.yml',
      'packages/lint/ast-grep/rules/v2-role-list.yml',
    ],
    cwes: ['CWE-862', 'CWE-863'],
  },
  {
    chapter: 'V5',
    title: 'Validation, Sanitization and Encoding',
    level: 'L2',
    controls: [
      'packages/db/sql-safety-gate.ts',
      'packages/contract/strict-json.ts',
      'packages/lint/ast-grep/rules/v2-sql-concat.yml',
      'packages/lint/ast-grep/rules/v2-command-injection.yml',
      'packages/lint/ast-grep/rules/v2-new-function.yml',
      'packages/lint/ast-grep/rules/v2-json-parse-cast.yml',
      'packages/lint/ast-grep/rules/ban-floating-json-parse-unvalidated.yml',
      'packages/lint/ast-grep/rules/v3-dynamic-regex-redos.yml',
    ],
    cwes: ['CWE-20', 'CWE-78', 'CWE-89', 'CWE-94', 'CWE-502', 'CWE-1333'],
  },
  {
    chapter: 'V6',
    title: 'Stored Cryptography',
    level: 'L2',
    controls: [
      'packages/security-os/secret-hygiene.ts',
      'packages/contract/secret-patterns.ts',
      'packages/lint/ast-grep/rules/v2-weak-hash.yml',
      'packages/lint/ast-grep/rules/v2-insecure-random-token.yml',
    ],
    cwes: ['CWE-327', 'CWE-330', 'CWE-798'],
  },
  {
    chapter: 'V7',
    title: 'Error Handling and Logging',
    level: 'L2',
    controls: [
      'packages/security-os/pii-erasure-wall.ts',
      'packages/gates/mistakes.ts',
      'packages/lint/ast-grep/rules/ban-empty-catch.yml',
      'packages/lint/ast-grep/rules/v2-swallowed-promise-catch.yml',
      'packages/lint/ast-grep/rules/v2-void-catch.yml',
      'packages/lint/ast-grep/rules/scar-041-catch-returns-success.yml',
    ],
    cwes: ['CWE-532', 'CWE-755'],
  },
  {
    chapter: 'V8',
    title: 'Data Protection',
    level: 'L2',
    controls: [
      'packages/security-os/pii-erasure-wall.ts',
      'packages/security-os/free-endpoint-data-wall.ts',
      'packages/security-os/prompt-taint-fence.ts',
    ],
    cwes: ['CWE-359', 'CWE-200'],
  },
  {
    chapter: 'V9',
    title: 'Communication',
    level: 'L2',
    controls: [
      'packages/security-os/security-headers.ts',
      'packages/security-os/webhook-sig.ts',
      'packages/lint/ast-grep/rules/v2-plain-http.yml',
      'packages/lint/ast-grep/rules/scar-039-window-message-no-origin.yml',
    ],
    cwes: ['CWE-319', 'CWE-345'],
  },
  {
    chapter: 'V10',
    title: 'Malicious Code',
    level: 'L2',
    controls: [
      'packages/security-os/sbom-sca.ts',
      'packages/security-os/provenance-attest.ts',
      'packages/teeth/ci-supply-gate.ts',
    ],
    cwes: ['CWE-494', 'CWE-829'],
  },
  {
    chapter: 'V11',
    title: 'Business Logic',
    level: 'L2',
    controls: [
      'packages/app/approvals/approvals.ts',
      'packages/truth/pay-drill.ts',
      'packages/truth/repeat-drill.ts',
      'packages/contract/money.ts',
      'packages/contract/write-guard.ts',
    ],
    cwes: ['CWE-840'],
  },
  {
    chapter: 'V12',
    title: 'Files and Resources',
    level: 'L2',
    controls: [
      'packages/security-os/ssrf-egress-gate.ts',
      'packages/deploy/bwrap-sandbox.ts',
      'packages/lint/ast-grep/rules/ban-fetch-redirect-error.yml',
      'packages/lint/ast-grep/rules/ban-unbounded-fetch-no-timeout.yml',
      'packages/lint/ast-grep/rules/v3-symlink-main-guard.yml',
    ],
    cwes: ['CWE-22', 'CWE-59', 'CWE-918'],
  },
  {
    chapter: 'V13',
    title: 'API and Web Service',
    level: 'L2',
    controls: [
      'packages/security-os/unguarded-routes.ts',
      'packages/security-os/webhook-sig.ts',
      'packages/security-os/ssrf-egress-gate.ts',
      'packages/lint/ast-grep/rules/scar-038-fetch-status-unread.yml',
    ],
    cwes: ['CWE-347', 'CWE-918'],
  },
  {
    chapter: 'V14',
    title: 'Configuration',
    level: 'L2',
    controls: [
      'packages/security-os/security-headers.ts',
      'packages/security-os/secret-hygiene.ts',
      'packages/security-os/sbom-sca.ts',
      'packages/ui-verify/ui-gate.ts',
    ],
    cwes: ['CWE-79', 'CWE-942'],
  },
];

/** CWE weakness classes closed structurally by Bedrock's 14+ ast-grep rules and security-os gates. */
export const CWE_WEAKNESS_MATRIX: readonly CweWeaknessMapping[] = [
  { cwe: 'CWE-89', name: 'SQL Injection', controls: ['packages/lint/ast-grep/rules/v2-sql-concat.yml', 'packages/db/sql-safety-gate.ts'] },
  {
    cwe: 'CWE-78',
    name: 'OS Command Injection',
    controls: ['packages/lint/ast-grep/rules/v2-command-injection.yml', 'packages/security-os/prompt-taint-fence.ts'],
  },
  { cwe: 'CWE-94', name: 'Code Injection (new Function)', controls: ['packages/lint/ast-grep/rules/v2-new-function.yml'] },
  {
    cwe: 'CWE-918',
    name: 'Server-Side Request Forgery (SSRF)',
    controls: [
      'packages/security-os/ssrf-egress-gate.ts',
      'packages/lint/ast-grep/rules/ban-fetch-redirect-error.yml',
      'packages/lint/ast-grep/rules/ban-unbounded-fetch-no-timeout.yml',
    ],
  },
  {
    cwe: 'CWE-862',
    name: 'Missing Authorization / Role Checks',
    controls: [
      'packages/security-os/unguarded-routes.ts',
      'packages/gates/gates/capability-not-role.ts',
      'packages/lint/ast-grep/rules/v2-role-flag.yml',
      'packages/lint/ast-grep/rules/v2-role-list.yml',
    ],
  },
  {
    cwe: 'CWE-287',
    name: 'Improper Authentication & Session',
    controls: ['packages/truth/sign-in-drill.ts', 'packages/security-os/security-headers.ts'],
  },
  {
    cwe: 'CWE-345',
    name: 'Insufficient Verification of Data Authenticity',
    controls: ['packages/security-os/webhook-sig.ts', 'packages/gates/mistakes.ts'],
  },
  {
    cwe: 'CWE-798',
    name: 'Hardcoded or Unset Credentials',
    controls: ['packages/security-os/secret-hygiene.ts', 'packages/contract/secret-patterns.ts'],
  },
  { cwe: 'CWE-327', name: 'Broken or Weak Cryptographic Hash', controls: ['packages/lint/ast-grep/rules/v2-weak-hash.yml'] },
  { cwe: 'CWE-330', name: 'Insufficiently Random Values', controls: ['packages/lint/ast-grep/rules/v2-insecure-random-token.yml'] },
  { cwe: 'CWE-319', name: 'Cleartext Transmission', controls: ['packages/lint/ast-grep/rules/v2-plain-http.yml'] },
  {
    cwe: 'CWE-532',
    name: 'Sensitive Information in Logs or Non-ZDR AI Endpoints',
    controls: ['packages/security-os/pii-erasure-wall.ts', 'packages/security-os/free-endpoint-data-wall.ts'],
  },
  {
    cwe: 'CWE-79',
    name: 'Cross-Site Scripting, CSP, & PostMessage Origin',
    controls: [
      'packages/security-os/security-headers.ts',
      'packages/ui-verify/ui-gate.ts',
      'packages/lint/ast-grep/rules/scar-039-window-message-no-origin.yml',
    ],
  },
  { cwe: 'CWE-1333', name: 'Inefficient Regular Expression Complexity (ReDoS)', controls: ['packages/lint/ast-grep/rules/v3-dynamic-regex-redos.yml'] },
  {
    cwe: 'CWE-502',
    name: 'Unvalidated Deserialization / JSON Cast',
    controls: [
      'packages/contract/strict-json.ts',
      'packages/lint/ast-grep/rules/v2-json-parse-cast.yml',
      'packages/lint/ast-grep/rules/ban-floating-json-parse-unvalidated.yml',
    ],
  },
  {
    cwe: 'CWE-494',
    name: 'Download of Code Without Integrity Check / Supply Chain',
    controls: ['packages/security-os/provenance-attest.ts', 'packages/security-os/sbom-sca.ts', 'packages/teeth/ci-supply-gate.ts'],
  },
  {
    cwe: 'CWE-59',
    name: 'Symlink & Sandbox Boundary Violation',
    controls: ['packages/lint/ast-grep/rules/v3-symlink-main-guard.yml', 'packages/deploy/bwrap-sandbox.ts'],
  },
  {
    cwe: 'CWE-755',
    name: 'Swallowed Exceptions & Fail-Open Error Handling',
    controls: [
      'packages/lint/ast-grep/rules/ban-empty-catch.yml',
      'packages/lint/ast-grep/rules/v2-swallowed-promise-catch.yml',
      'packages/lint/ast-grep/rules/v2-void-catch.yml',
      'packages/lint/ast-grep/rules/scar-041-catch-returns-success.yml',
    ],
  },
  { cwe: 'CWE-601', name: 'Open Redirect & Formula Injection', controls: ['packages/gates/mistakes.ts'] },
];

const MATRIX_FILE = 'packages/security-os/asvs-baseline-gate.ts';

/** Evaluates an ASVS L2 & CWE weakness matrix against the set of files present in a repository, failing closed on any gap. */
export function evaluateAsvsBaseline(
  files: ReadonlySet<string>,
  chapters: readonly AsvsChapterControl[] = ASVS_L2_MATRIX,
  cwes: readonly CweWeaknessMapping[] = CWE_WEAKNESS_MATRIX,
): AsvsEvaluation {
  const findings: Finding[] = [];
  let seen = 0;
  let chaptersCovered = 0;
  let cwesCovered = 0;

  for (const ch of chapters) {
    seen++;
    let active = 0;
    for (const control of ch.controls) {
      if (files.has(control)) {
        active++;
      } else {
        findings.push({
          rule: 'asvs-control-missing',
          file: MATRIX_FILE,
          line: 1,
          message: `OWASP ASVS ${ch.chapter} (${ch.title}) references missing control "${control}"`,
          fix: `Restore "${control}" or update ASVS_L2_MATRIX to a live automated control.`,
        });
      }
    }
    if (active === 0) {
      findings.push({
        rule: 'asvs-chapter-uncovered',
        file: MATRIX_FILE,
        line: 1,
        message: `OWASP ASVS ${ch.chapter} (${ch.title}) has 0 active automated controls`,
        fix: `Add at least one real static or runtime control file covering ASVS ${ch.chapter}.`,
      });
    } else {
      chaptersCovered++;
    }
  }

  for (const entry of cwes) {
    seen++;
    let active = 0;
    for (const control of entry.controls) {
      if (files.has(control)) {
        active++;
      } else {
        findings.push({
          rule: 'cwe-control-missing',
          file: MATRIX_FILE,
          line: 1,
          message: `${entry.cwe} (${entry.name}) references missing control "${control}"`,
          fix: `Restore "${control}" or update CWE_WEAKNESS_MATRIX to an active ast-grep or security-os control.`,
        });
      }
    }
    if (active === 0) {
      findings.push({
        rule: 'cwe-class-uncovered',
        file: MATRIX_FILE,
        line: 1,
        message: `${entry.cwe} (${entry.name}) has 0 active automated controls`,
        fix: `Wire an ast-grep rule or security-os gate for ${entry.cwe}.`,
      });
    } else {
      cwesCovered++;
    }
  }

  return {
    seen,
    findings,
    chaptersCovered,
    chaptersTotal: chapters.length,
    cwesCovered,
    cwesTotal: cwes.length,
  };
}

/** Runs the OWASP ASVS L2 (V1-V14) & CWE weakness-class baseline gate on repositories that carry Bedrock's control matrix. */
export function checkAsvsBaseline(all: Repo): AsvsCheckResult {
  const fileSet = new Set(all.files);
  const hasBedrockControls =
    fileSet.has('packages/security-os/controls.ts') ||
    fileSet.has(MATRIX_FILE) ||
    all.files.some((f) => f.startsWith('packages/lint/ast-grep/rules/'));
  if (!hasBedrockControls) return { check: 'asvs-baseline-gate', seen: 0, findings: [] };

  const result = evaluateAsvsBaseline(fileSet);
  return { check: 'asvs-baseline-gate', seen: result.seen, findings: result.findings };
}
