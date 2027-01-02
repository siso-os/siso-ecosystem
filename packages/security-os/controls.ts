// SPDX-License-Identifier: MIT
// One scorecard for twelve areas of security. Each area lists its controls: those that this audit runs itself, in one pass over the
// files, and those that Bedrock runs elsewhere, because they need a live server, a database or another tool. The second kind is named
// and never counted as passed: this audit did not see them run.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { findSecrets, isRecord, parseJson } from '../contract/contract.api.ts';
import { knownMistakes } from '../gates/index.ts';
import { checkAsvsBaseline } from './asvs-baseline-gate.ts';
import { checkFreeEndpointDataWall } from './free-endpoint-data-wall.ts';
import { checkPiiErasure } from './pii-erasure-wall.ts';
import { checkPromptTaint } from './prompt-taint-fence.ts';
import { checkSupplyChainProvenance } from './provenance-attest.ts';
import { findRoutes } from './routes.ts';
import type { SupplyOptions } from './sbom-sca.ts';
import { checkSupplyChain, LOCKFILE } from './sbom-sca.ts';
import { checkSecretHygiene } from './secret-hygiene.ts';
import { checkSecurityHeaders } from './security-headers.ts';
import type { CheckId, CheckResult, Finding, Repo } from './source.ts';
import { isShipped, openRepo } from './source.ts';
import { checkSsrfEgress } from './ssrf-egress-gate.ts';
import { checkUnguardedRoutes } from './unguarded-routes.ts';
import { checkWebhookSignatures } from './webhook-sig.ts';

/** Run here: the eleven security-os checks, plus the older Bedrock scanners that need nothing but the text. */
type Runs =
  | CheckId
  | 'ssrf-egress-gate'
  | 'free-endpoint-data-wall'
  | 'provenance-attest'
  | 'asvs-baseline-gate'
  | 'committed-secrets'
  | 'known-mistakes';
export interface Control {
  readonly id: string;
  readonly what: string;
  /** The file in Bedrock that does it. */
  readonly by: string;
  /** Which run answers for it, and which of its rules. Null: it runs elsewhere. */
  readonly runs: { readonly check: Runs; readonly rules: readonly string[] } | null;
}
export interface Domain {
  readonly id: string;
  readonly what: string;
  readonly controls: readonly Control[];
}

const here = (id: string, what: string, by: string, check: Runs, ...rules: readonly string[]): Control => ({
  id,
  what,
  by: `packages/${by}`,
  runs: { check, rules },
});
const elsewhere = (id: string, what: string, by: string): Control => ({ id, what, by: `packages/${by}`, runs: null });

export const DOMAINS: readonly Domain[] = [
  {
    id: 'identity',
    what: 'Who somebody is, and staying signed in',
    controls: [
      here(
        'session-cookies',
        'Session cookies carry HttpOnly, Secure and SameSite',
        'security-os/security-headers.ts',
        'security-headers',
        'session-cookie-flags',
      ),
      elsewhere('sign-in-drill', 'A script tries the sign-in of a running site', 'truth/sign-in-drill.ts'),
    ],
  },
  {
    id: 'access',
    what: 'What somebody may do',
    controls: [
      here(
        'guarded-routes',
        'Every route that changes or shows something private asks who is calling',
        'security-os/unguarded-routes.ts',
        'unguarded-routes',
        'unguarded-route',
      ),
      elsewhere('capability-not-role', 'Rights are single abilities and never job titles', 'gates/gates/capability-not-role.ts'),
      elsewhere('grants-matrix', 'The rights in the running database are those on paper', 'db/grants-matrix-check.ts'),
    ],
  },
  {
    id: 'messages',
    what: 'Messages from other systems',
    controls: [
      here(
        'signed-webhooks',
        'Webhooks check a signature in constant time and take a message once',
        'security-os/webhook-sig.ts',
        'webhook-sig',
        'webhook-unsigned',
        'webhook-signature-not-constant-time',
        'webhook-signature-ignored',
        'webhook-no-replay-guard',
      ),
      here(
        'signature-mistakes',
        'Every signature in a header is tried, not only the last',
        'gates/mistakes.ts',
        'known-mistakes',
        'last-signature-wins',
      ),
    ],
  },
  {
    id: 'browser',
    what: 'What the browser is told',
    controls: [
      here(
        'browser-headers',
        'CORS, script and framing rules are closed',
        'security-os/security-headers.ts',
        'security-headers',
        'cors-any-origin-with-credentials',
        'csp-script-open',
        'no-frame-protection',
      ),
      elsewhere('door-tester', 'The headers and doors of a running site are tried', 'ui-verify/bin/siso-door-tester.ts'),
    ],
  },
  {
    id: 'secrets',
    what: 'Keys and passwords',
    controls: [
      here(
        'secret-hygiene',
        'A missing key stops the program, and DEV and PROD share none',
        'security-os/secret-hygiene.ts',
        'secret-hygiene',
        'secret-default',
        'secret-unset-accepted',
        'secret-shared-dev-prod',
      ),
      here('committed-secrets', 'No key lies in the files', 'contract/secret-patterns.ts', 'committed-secrets', 'committed-secret'),
      here(
        'open-when-unset',
        'A check does not let everybody in while its key is missing',
        'gates/mistakes.ts',
        'known-mistakes',
        'open-when-unset',
        'secrets-in-text',
      ),
    ],
  },
  {
    id: 'agents',
    what: 'Models that read what strangers write',
    controls: [
      here(
        'rule-of-two',
        "No turn holds strangers' text, private data and a way out at once",
        'security-os/prompt-taint-fence.ts',
        'prompt-taint-fence',
        'rule-of-two',
        'untrusted-text-runs-code',
      ),
      elsewhere('llm-fence', "Strangers' words are fenced, and the whole answer is read before it leaves", 'llm-fence/index.ts'),
    ],
  },
  {
    id: 'supply',
    what: 'What we install',
    controls: [
      here(
        'licences',
        'What ships has a permissive licence',
        'security-os/sbom-sca.ts',
        'sbom-sca',
        'license-refused',
        'license-unknown',
        'lockfile-unreadable',
      ),
      here(
        'known-holes',
        'No package has a known hole',
        'security-os/sbom-sca.ts',
        'sbom-sca',
        'known-vulnerable',
        'known-exploited',
        'advisory-feed-unreadable',
      ),
      here(
        'supply-chain-provenance',
        'Release downloads are pinned and verified by SHA-256 / SLSA provenance',
        'security-os/provenance-attest.ts',
        'provenance-attest',
        'provenance-unverified-tarball',
        'provenance-unpinned-release-url',
      ),
      elsewhere('pinned-builds', 'Workflows are pinned and scanned', 'teeth/ci-supply-gate.ts'),
    ],
  },
  {
    id: 'privacy',
    what: 'Personal data',
    controls: [
      here(
        'pii-erasure',
        'Personal data stays out of logs, and every table of it can be erased',
        'security-os/pii-erasure-wall.ts',
        'pii-erasure-wall',
        'pii-in-log',
        'pii-no-erasure',
      ),
      here(
        'free-endpoint-data-wall',
        'Sensitive, client, and PII payloads never reach free or training-enabled AI endpoints',
        'security-os/free-endpoint-data-wall.ts',
        'free-endpoint-data-wall',
        'free-endpoint-sensitive-data',
        'ai-endpoint-training-enabled',
        'ai-endpoint-unverified-zdr',
      ),
    ],
  },
  {
    id: 'injection',
    what: 'Input that turns into code',
    controls: [
      here(
        'asvs-cwe-baseline',
        'All 14 OWASP ASVS L2 chapters and CWE weakness classes map to live automated controls',
        'security-os/asvs-baseline-gate.ts',
        'asvs-baseline-gate',
        'asvs-chapter-uncovered',
        'asvs-control-missing',
        'cwe-class-uncovered',
        'cwe-control-missing',
      ),
      elsewhere('sql-safety', 'No query is glued together from text', 'db/sql-safety-gate.ts'),
      elsewhere('json-at-the-door', 'JSON from outside is checked before it is used', 'contract/strict-json.ts'),
    ],
  },
  {
    id: 'money',
    what: 'Money',
    controls: [
      here(
        'paid-for-real',
        'Nothing is handed out before it is paid',
        'gates/mistakes.ts',
        'known-mistakes',
        'paid-without-the-key',
        'paid-too-early',
      ),
      elsewhere('pay-drill', 'A script orders, pays and refunds in a running shop', 'truth/pay-drill.ts'),
      elsewhere('second-person', 'The database refuses a yes from whoever asked', 'app/approvals/approvals.ts'),
    ],
  },
  {
    id: 'isolation',
    what: 'Walls around running code',
    controls: [
      here(
        'ssrf-egress',
        'Outbound fetches block private/loopback/metadata IPs and require validated https URLs',
        'security-os/ssrf-egress-gate.ts',
        'ssrf-egress-gate',
        'ssrf-cloud-metadata-url',
        'ssrf-unvalidated-user-url',
      ),
      elsewhere('sandbox', 'Unknown code runs without a network', 'deploy/bwrap-sandbox.ts'),
      elsewhere('egress-trap', 'A release that calls out is caught', 'deploy/bin/egress-trap.ts'),
    ],
  },
  {
    id: 'recovery',
    what: 'Doing it again, and undoing it',
    controls: [
      elsewhere('repeat-drill', 'The same request twice has the effect of one', 'truth/repeat-drill.ts'),
      elsewhere('write-guard', 'An empty choice changes nothing', 'contract/write-guard.ts'),
    ],
  },
];

/** `passed`: it looked at something and found nothing. `nothing-to-check`: there was nothing to look at. `not-run`: it was not asked, or runs elsewhere. */
export type ControlStatus = 'passed' | 'failed' | 'nothing-to-check' | 'not-run';
export interface ControlResult {
  readonly id: string;
  readonly what: string;
  readonly by: string;
  readonly status: ControlStatus;
  readonly findings: number;
  readonly why?: string;
}
export interface DomainResult {
  readonly id: string;
  readonly what: string;
  readonly status: ControlStatus;
  readonly controls: readonly ControlResult[];
}
export interface Scorecard {
  readonly schema: 'siso.security-scorecard/1';
  /** No control that ran has failed. It does not speak for those that did not run. */
  readonly ok: boolean;
  readonly files: number;
  readonly ms: number;
  readonly tokens: 0;
  readonly domains: readonly DomainResult[];
  readonly findings: readonly (Finding & { readonly check: Runs })[];
}

export interface AuditOptions {
  /** Files with OSV records, and with CISA's KEV list. */
  readonly advisories?: readonly string[];
  readonly failAt?: SupplyOptions['failAt'];
  /** Globs that are not read. */
  readonly exclude?: readonly string[];
}

function committedSecrets(all: Repo): { readonly seen: number; readonly findings: readonly Finding[] } {
  const files = all.files.filter(
    (f) =>
      isShipped(f) &&
      !LOCKFILE.test(f) &&
      /\.(?:[cm]?[jt]sx?|json|ya?ml|toml|env[\w.]*|sh|py|sql|ini|conf|properties|tf)$|(?:^|\/)\.env[\w.]*$/.test(f),
  );
  return {
    seen: files.length,
    findings: files.flatMap((file) => {
      const text = all.text(file);
      return findSecrets(text).map((h) => ({
        rule: 'committed-secret',
        file,
        line: text.slice(0, h.index).split('\n').length,
        message: `${h.what} lies in this file`,
        fix: 'Change the key now, then load it from the environment.',
      }));
    }),
  };
}

const MISTAKES = new Set(DOMAINS.flatMap((d) => d.controls).flatMap((c) => (c.runs?.check === 'known-mistakes' ? c.runs.rules : [])));
const MAYBE = /signature|checkout\.session|stringify\([^\n]*headers|\bif\s*\(\s*!?[\w$.?[\]'"]*(?:key|secret|token|password)\w*['"\]]*\s*(?:&&|\))/i;

function mistakes(all: Repo): { readonly seen: number; readonly findings: readonly Finding[] } {
  const sources = all.sources(MAYBE);
  return { seen: sources.length, findings: sources.flatMap((s) => knownMistakes(s.path, s.text)).filter((m) => MISTAKES.has(m.rule)) };
}

/** What the installed copy of a package says of its licence, for lockfiles that do not. */
function licenseReader(root: string): (lock: string, name: string, version: string) => string | null {
  return (lock, name, version) => {
    const base = join(root, dirname(lock), 'node_modules');
    for (const dir of [join(base, name), join(base, '.pnpm', `${name.replace('/', '+')}@${version}`, 'node_modules', name)]) {
      const file = join(dir, 'package.json');
      if (!existsSync(file)) continue;
      const own = parseJson(readFileSync(file, 'utf8'));
      if (!isRecord(own) || own['version'] !== version) continue;
      const said = own['license'];
      if (typeof said === 'string' && said !== '') return said;
      if (isRecord(said) && typeof said['type'] === 'string') return said['type'];
    }
    return null;
  };
}

/** A file, or a folder of them: `npm/*.json` as osv.dev packs it. */
function feedFiles(path: string): readonly { readonly path: string; readonly raw: string | null }[] {
  try {
    const files = statSync(path).isDirectory()
      ? readdirSync(path)
          .filter((f) => f.endsWith('.json'))
          .toSorted()
          .map((f) => join(path, f))
      : [path];
    return files.length ? files.map((file) => ({ path: file, raw: readFileSync(file, 'utf8') })) : [{ path, raw: null }];
  } catch {
    return [{ path, raw: null }];
  }
}

export function auditRepo(all: Repo, supply: SupplyOptions = {}): Omit<Scorecard, 'ms'> {
  const routes = findRoutes(all);
  const results: readonly (Omit<CheckResult, 'check'> & { readonly check: Runs })[] = [
    checkUnguardedRoutes(all, routes),
    checkWebhookSignatures(all, routes),
    checkSecurityHeaders(all),
    checkPromptTaint(all),
    checkSupplyChain(all, supply),
    checkPiiErasure(all),
    checkSecretHygiene(all),
    checkSsrfEgress(all),
    checkFreeEndpointDataWall(all),
    checkSupplyChainProvenance(all),
    checkAsvsBaseline(all),
    { check: 'committed-secrets', ...committedSecrets(all) },
    { check: 'known-mistakes', ...mistakes(all) },
  ];
  const findings = results.flatMap((r) =>
    r.findings.map(({ rule, file, line, message, fix }) => ({ check: r.check, rule, file, line, message, fix })),
  );
  const domains = DOMAINS.map((d): DomainResult => {
    const controls = d.controls.map((c): ControlResult => {
      const own = { id: c.id, what: c.what, by: c.by },
        { runs } = c;
      if (!runs) return { ...own, status: 'not-run', findings: 0, why: 'runs elsewhere in Bedrock' };
      const count = findings.filter((f) => f.check === runs.check && runs.rules.includes(f.rule)).length;
      if (count > 0) return { ...own, status: 'failed', findings: count };
      if (c.id === 'known-holes' && !supply.feeds)
        return { ...own, status: 'not-run', findings: 0, why: 'no list of known holes was given (--advisories)' };
      return { ...own, status: (results.find((r) => r.check === runs.check)?.seen ?? 0) > 0 ? 'passed' : 'nothing-to-check', findings: 0 };
    });
    const status = (['failed', 'passed', 'nothing-to-check'] as const).find((s) => controls.some((c) => c.status === s)) ?? 'not-run';
    return { id: d.id, what: d.what, status, controls };
  });
  return { schema: 'siso.security-scorecard/1', ok: findings.length === 0, files: all.files.length, tokens: 0, domains, findings };
}

/** Reads the folder once and answers for every control that needs no more than its files. No network, no model. */
export function runSecurityAudit(rootDir: string, opts: AuditOptions = {}): Scorecard {
  const from = performance.now(),
    all = openRepo(rootDir, opts.exclude);
  const card = auditRepo(all, {
    ...(opts.advisories ? { feeds: opts.advisories.flatMap(feedFiles) } : {}),
    ...(opts.failAt ? { failAt: opts.failAt } : {}),
    licenseAt: licenseReader(rootDir),
  });
  return { ...card, ms: Math.round(performance.now() - from) };
}
