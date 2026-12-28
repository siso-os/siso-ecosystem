// gold-gate: one front door for Wave-1 industry-gold gates across EVERY stamped client repo (doctor + siso-kit gold).
// Clock 1 (always on in doctor, 0 external binaries): license deny-list (71 traps), protected-table migration DML guard,
// and strangler seam-first (when rewrite.json exists). Real-binary gates (sql: pgfence+squawk, ci: actionlint+zizmor+
// dotenv-linter+gitleaks/betterleaks, api: oasdiff+schemathesis, ui: bombadil+odiff+csp) run when
// opted into via gates.config.json `gold` or invoked via `siso-kit gold <dir> [--sql|--ci|--api|--ui|--all]`.
// Fail closed: missing binary or 0 checked items -> exit 2 (never a silent pass). Pure MIT; zero client names.
import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';
import { isRecord, readJsonOrNull, strings } from '../contract/contract.api.ts';
import { checkSqlSafety, guardMigration, migrationFiles } from '../db/index.ts';
import type { V2Finding as Finding } from '../gates/index.ts';
import { isManifest, licenseFindings } from '../radar/license-deny.api.ts';
import { auditNeatnessDiff, checkEventQueueCoverageAt, checkStranglerSeamAt, REWRITE_MANIFEST } from '../rewrite-gates/index.ts';
import { runOasDiff, runSchemathesisDiff } from '../shadow/index.ts';
import { runCiSupplyGate } from '../teeth/index.ts';
import { lintCsp, runBombadil, runOdiff } from '../ui-verify/index.ts';
import { repoFiles } from './laws.ts';

const SEE = 'packages/kit/gold-gate.ts';
const mk = (rule: string, file: string, line: number, message: string, fix: string): Finding => ({
  gate: 'kit', kind: 'safety', severity: 'error', rule, file, line: Math.max(1, line), message, fix, see: SEE,
});

export interface GoldConfig {
  readonly sql?: boolean | { readonly migrations?: string; readonly from?: string; readonly protect?: readonly string[] };
  readonly ci?: boolean | { readonly secrets?: 'betterleaks' | 'gitleaks'; readonly osv?: boolean };
  readonly csp?: readonly string[];
  readonly api?: { readonly baseSpec?: string; readonly headSpec?: string; readonly v2Url?: string; readonly v3Url?: string };
  readonly ui?: { readonly url?: string; readonly timeLimit?: string; readonly pairs?: ReadonlyArray<readonly [string, string]> };
  readonly events?: boolean;
  readonly capRatchet?: boolean;
}
export interface GoldRunOptions {
  readonly sql?: boolean; readonly ci?: boolean; readonly license?: boolean; readonly strangler?: boolean;
  readonly api?: boolean; readonly ui?: boolean; readonly events?: boolean; readonly capRatchet?: boolean; readonly all?: boolean;
  readonly diffText?: string;
  readonly today?: string; readonly env?: NodeJS.ProcessEnv;
}
export interface GoldReport {
  readonly ok: boolean; readonly exit: 0 | 1 | 2; readonly checked: number;
  readonly findings: readonly Finding[]; readonly problems: readonly string[];
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.length > 0 ? v : undefined);
/** The named fields of `r` that hold a non-empty string, and nothing else. */
function strFields<K extends string>(r: Readonly<Record<string, unknown>>, keys: readonly K[]): Partial<Record<K, string>> {
  const out: Partial<Record<K, string>> = {};
  for (const k of keys) { const v = str(r[k]); if (v !== undefined) out[k] = v; }
  return out;
}

/** The raw `gold` block: gates.local.json first (a stamped repo's gates.config.json is kit-owned), else gates.config.json. */
const goldBlock = (dir: string): Record<string, unknown> | null =>
  ['gates.local.json', 'gates.config.json'].map((f) => readJsonOrNull(join(dir, f))).map((r) => (isRecord(r) ? r['gold'] : null)).find(isRecord) ?? null;

export function readGoldConfig(dir: string): GoldConfig {
  const g = goldBlock(dir);
  if (g === null) return {};
  const sqlRaw = g['sql'], ciRaw = g['ci'], apiRaw = g['api'], uiRaw = g['ui'];
  const sql = typeof sqlRaw === 'boolean' ? sqlRaw
    : isRecord(sqlRaw) ? { ...strFields(sqlRaw, ['migrations', 'from']), protect: strings(sqlRaw['protect']) }
    : undefined;
  const secVal = !isRecord(ciRaw) ? undefined
    : ciRaw['secrets'] === 'betterleaks' ? 'betterleaks' as const
    : ciRaw['secrets'] === 'gitleaks' ? 'gitleaks' as const : undefined;
  const ci = typeof ciRaw === 'boolean' ? ciRaw
    : isRecord(ciRaw) ? { ...(secVal ? { secrets: secVal } : {}), osv: ciRaw['osv'] === true }
    : undefined;
  const api = isRecord(apiRaw) ? strFields(apiRaw, ['baseSpec', 'headSpec', 'v2Url', 'v3Url']) : undefined;
  const pairs = isRecord(uiRaw) && Array.isArray(uiRaw['pairs'])
    ? uiRaw['pairs'].filter((p): p is [string, string] =>
      Array.isArray(p) && p.length === 2 && typeof p[0] === 'string' && typeof p[1] === 'string')
    : [];
  const ui = isRecord(uiRaw) ? { ...strFields(uiRaw, ['url', 'timeLimit']), ...(pairs.length ? { pairs } : {}) } : undefined;
  return {
    ...(sql !== undefined ? { sql } : {}),
    ...(ci !== undefined ? { ci } : {}),
    ...(Array.isArray(g['csp']) ? { csp: strings(g['csp']) } : {}),
    ...(api !== undefined ? { api } : {}),
    ...(ui !== undefined ? { ui } : {}),
    ...(typeof g['events'] === 'boolean' ? { events: g['events'] } : {}),
    ...(typeof g['capRatchet'] === 'boolean' ? { capRatchet: g['capRatchet'] } : {}),
  };
}

/** Clock 1 pure-Node checks: 0 external binaries, safe to run inside doctor() on every stamped client repo. */
export function runStaticGoldChecks(dir: string, today: string, repoList?: readonly string[]): Finding[] {
  const out: Finding[] = [];
  const files = (repoList ?? repoFiles(dir)).filter((p) => !/(?:^|\/)(?:fixtures|\.out|scratch)\//.test(p));
  const manifests = files.filter(isManifest).map((p) => {
    const abs = join(dir, p);
    return { path: p, body: existsSync(abs) ? readFileSync(abs) : null };
  });
  for (const lf of licenseFindings(manifests).findings) {
    out.push(mk('gold/license-deny', lf.where, lf.line, lf.hint, 'replace with a permissive MIT/Apache-2.0/BSD alternative.'));
  }
  const gcfg = readGoldConfig(dir);
  const from = isRecord(gcfg.sql) && typeof gcfg.sql['from'] === 'string' ? gcfg.sql['from'] : undefined;
  const sqls = migrationFiles(dir, undefined, from);
  for (const p of sqls) {
    const abs = isAbsolute(p) ? p : join(dir, p);
    const rel = relative(dir, abs);
    for (const sf of guardMigration(readFileSync(abs, 'utf8'), rel)) {
      out.push(mk(`gold/sql-guard/${sf.rule}`, sf.file, sf.line, sf.message, 'remove destructive auth/session DML or epoch bump from migration.'));
    }
  }
  if (existsSync(join(dir, REWRITE_MANIFEST))) {
    const rep = checkStranglerSeamAt(dir, today);
    for (const f of rep.findings) {
      if (f.severity !== 'hard') continue;
      out.push(mk(`gold/strangler/${f.code}`, f.subject, 1, f.message, 'declare a strangler seam and live parity check in rewrite.json.'));
    }
  }
  return out;
}

const GOLD_SQL = /(?:^|\/)migrations\/.+\.sql$/;
const GOLD_WEB = /(?:^|\/)(?:openapi|swagger)\.(?:json|ya?ml)$|\.(?:tsx|jsx|html)$|(?:^|\/)(?:api|routes|server|http)\/.+\.(?:ts|mts|js|mjs)$/;
/** A repo with migrations or web/API code, gates.config.json and no `gold` block: the installed fuzzers would sit idle unseen. */
export function goldNotConfigured(dir: string, files: readonly string[] = repoFiles(dir)): Finding[] {
  if (!existsSync(join(dir, 'gates.config.json')) || goldBlock(dir) !== null) return [];
  const live = files.filter((p) => !/(?:^|\/)(?:fixtures|\.out|scratch|node_modules)\//.test(p));
  const sql = live.some((p) => GOLD_SQL.test(p)), web = live.some((p) => GOLD_WEB.test(p));
  if (!sql && !web) return [];
  const keys = [...(sql ? ['sql'] : []), 'ci', ...(web ? ['api', 'ui'] : [])].join(', ');
  const has = [...(sql ? ['SQL migrations'] : []), ...(web ? ['web/API code'] : [])].join(' and ');
  const where = existsSync(join(dir, 'kit.lock')) ? 'gates.local.json' : 'gates.config.json';
  const f = mk('gold/not-configured', where, 1, `${has} but no "gold" block: pgfence, squawk, oasdiff, schemathesis and bombadil are skipped.`,
    `add "gold": { ${keys} } to ${where} (try them first: node .agents/siso-kit.ts gold . --all).`);
  return [{ ...f, severity: 'warn' }];
}

/** Configured Clock 1/2 real-binary gates from gates.config.json `gold` (or explicit `siso-kit gold` flags). */
export async function runGoldGate(dir: string, opts: GoldRunOptions = {}): Promise<GoldReport> {
  const cfg = readGoldConfig(dir);
  const env = opts.env ?? process.env;
  const today = opts.today ?? env['SISO_TODAY'] ?? new Date().toISOString().slice(0, 10);
  const findings: Finding[] = [];
  const problems: string[] = [];
  let checked = 0;

  const explicit = Boolean(opts.sql || opts.ci || opts.license || opts.strangler || opts.api || opts.ui || opts.events || opts.capRatchet);
  const wantLicense = Boolean(opts.license || opts.all);
  const wantStrangler = Boolean(opts.strangler || opts.all);
  const wantSql = Boolean(opts.sql || opts.all || (!explicit && cfg.sql));
  const wantCi = Boolean(opts.ci || opts.all || (!explicit && cfg.ci));
  const wantApi = Boolean(opts.api || opts.all || (!explicit && cfg.api));
  const wantUi = Boolean(opts.ui || opts.all || (!explicit && (cfg.ui || (Array.isArray(cfg.csp) && cfg.csp.length > 0))));
  const wantEvents = Boolean(opts.events || (!explicit && cfg.events));
  const wantCapRatchet = Boolean(opts.capRatchet || (!explicit && cfg.capRatchet));

  if (wantLicense || wantStrangler) {
    const s = runStaticGoldChecks(dir, today);
    checked += 1;
    for (const f of s) {
      if (wantLicense && f.rule.startsWith('gold/license')) findings.push(f);
      if (wantStrangler && f.rule.startsWith('gold/strangler')) findings.push(f);
    }
  }
  let ciTask: ReturnType<typeof runCiSupplyGate> | null = null;
  if (wantCi) {
    const cc = isRecord(cfg.ci) ? cfg.ci : {};
    const sec = cc['secrets'] === 'betterleaks' ? 'betterleaks' : 'gitleaks';
    ciTask = runCiSupplyGate({ root: dir, secrets: sec, osv: cc['osv'] === true, env });
  }
  try {
    if (wantSql) {
      const sc = isRecord(cfg.sql) ? cfg.sql : {};
      const mig = typeof sc['migrations'] === 'string' ? sc['migrations'] : undefined;
      const from = typeof sc['from'] === 'string' ? sc['from'] : undefined;
      const protect = strings(sc['protect']);
      const r = checkSqlSafety({ repo: dir, ...(mig ? { migrations: mig } : {}), ...(from ? { from } : {}), ...(protect.length ? { protect } : {}), env });
      checked += r.filesChecked;
      for (const p of r.problems) problems.push(`sql: ${p}`);
      for (const f of r.findings) findings.push(mk(`gold/sql/${f.tool}/${f.rule}`, f.file, f.line, f.message, 'fix lock/timeout hazard before migrating.'));
    }
  } catch (err) {
    if (ciTask !== null) await Promise.allSettled([ciTask]);
    throw err;
  }
  if (ciTask !== null) {
    const r = await ciTask;
    checked += typeof r.checked === 'number' ? r.checked : Object.values(r.checked).reduce((a, b) => a + b, 0);
    if (r.exit === 2) for (const f of r.findings) problems.push(`ci/${f.tool}: ${f.detail}`);
    else for (const f of r.findings) findings.push(mk(`gold/ci/${f.tool}`, '.', 1, f.detail, 'fix workflow/secret/env finding.'));
  }
  if (wantApi && cfg.api) {
    if (cfg.api.baseSpec && cfg.api.headSpec) {
      const r = runOasDiff(join(dir, cfg.api.baseSpec), join(dir, cfg.api.headSpec), { env });
      checked += r.checked;
      if (r.exit === 2) for (const d of r.findings) problems.push(`api/oasdiff: ${d}`);
      else for (const d of r.findings) findings.push(mk('gold/api/oasdiff', cfg.api.headSpec, 1, d, 'preserve wire contract compatibility.'));
    }
    if (cfg.api.headSpec && cfg.api.v2Url && cfg.api.v3Url) {
      const r = await runSchemathesisDiff({ specPath: join(dir, cfg.api.headSpec), baseUrl: cfg.api.v2Url, shadowUrl: cfg.api.v3Url, env });
      checked += r.checked;
      if (r.exit === 2) for (const d of r.findings) problems.push(`api/schemathesis: ${d}`);
      else for (const d of r.findings) findings.push(mk('gold/api/schemathesis', cfg.api.headSpec, 1, d, 'align v3 HTTP status/shape/values with v2.'));
    }
  }
  if (wantUi) {
    for (const hdr of cfg.csp ?? []) {
      const r = lintCsp(hdr);
      checked += r.checked;
      for (const d of r.findings) findings.push(mk('gold/ui/csp', 'gates.config.json', 1, d, 'harden Content-Security-Policy header.'));
    }
    if (cfg.ui?.url) {
      const r = await runBombadil(cfg.ui.url, { timeLimit: cfg.ui.timeLimit, env });
      checked += r.checked;
      if (r.exit === 2) for (const d of r.findings) problems.push(`ui/bombadil: ${d}`);
      else for (const d of r.findings) findings.push(mk('gold/ui/bombadil', cfg.ui.url, 1, d, 'fix browser invariant violation.'));
    }
    if (cfg.ui?.pairs?.length) {
      const pairs = cfg.ui.pairs.map(([a, b]) => [join(dir, a), join(dir, b)] as const);
      const r = runOdiff(pairs);
      checked += r.checked;
      if (r.exit === 2) for (const d of r.findings) problems.push(`ui/odiff: ${d}`);
      else for (const d of r.findings) findings.push(mk('gold/ui/odiff', '.', 1, d, 'resolve visual regression diff.'));
    }
  }
  if (wantEvents) {
    const r = checkEventQueueCoverageAt(dir);
    checked += (r.stats['producers'] ?? 0) + (r.stats['consumers'] ?? 0) + (r.stats['definedWorkers'] ?? 0);
    if (r.status === 'INCONCLUSIVE') {
      problems.push(`events: ${r.summary}`);
    } else {
      for (const f of r.findings) {
        findings.push(mk(`gold/events/${f.code}`, f.subject, 1, f.message, 'pair every emitted event with a handler and start every defined worker.'));
      }
    }
  }
  if (wantCapRatchet) {
    if (opts.diffText === undefined) {
      problems.push('cap-ratchet: INCONCLUSIVE (no unified diff provided — not measured)');
    } else {
      const r = auditNeatnessDiff(opts.diffText);
      checked += Math.max(1, (r.stats['diffFiles'] ?? 0) + (r.stats['capChanges'] ?? 0));
      for (const f of r.findings) {
        findings.push(mk(`gold/cap-ratchet/${f.code}`, f.subject, 1, f.message, 'tighten caps instead of raising limits alongside new code or violations.'));
      }
    }
  }

  const exit: 0 | 1 | 2 = problems.length > 0 ? 2 : findings.length > 0 ? 1 : checked === 0 ? 2 : 0;
  if (checked === 0 && problems.length === 0 && findings.length === 0) {
    problems.push('gold: nothing selected or configured (pass --sql/--ci/--license/--strangler/--all or add gold config in gates.config.json)');
  }
  return { ok: exit === 0, exit, checked, findings, problems };
}
