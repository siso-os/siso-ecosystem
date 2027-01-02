#!/usr/bin/env node
// siso-compliance: CLI door for packages/compliance-os. Exit 0 clean, 1 findings, 2 bad usage or unreadable input.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { readJsonFile } from '../../contract/contract.api.ts';
import {
  DEFAULT_A11Y_CONFIG,
  auditAccessibility,
  auditConsent,
  auditSchemaPiiInventory,
  auditSovereignty,
  checkErasure,
  checkHandlers,
  checkSchema,
  evaluateBreachNotice,
  parseA11yConfig,
  parseBreachNotice,
  parseConsentPolicy,
  parseErasureManifest,
  parsePiiInventory,
  parseSovereigntyPolicy,
} from '../index.ts';
import type { Finding, SourceFile } from '../index.ts';

const USAGE = [
  'usage: siso-compliance repo <checkout> [--json]',
  '     | siso-compliance <sovereignty|erasure|consent|schema-pii|a11y|breach> [--config FILE] [--dir DIR] [--now ISO] [--json]',
  '  repo         every check below on a real checkout, with the policies it keeps in .siso/compliance/<check>.json',
  '  sovereignty  marked data must not reach a host its residency profile refuses',
  '  erasure      every store of personal data can forget one person in time (--dir also checks SQL and handlers)',
  '  consent      every send stands behind a live consent check (--dir is required)',
  '  schema-pii   live SQL/Drizzle/Prisma/TS schemas match the siso.pii-inventory/1 manifest (--dir is required)',
  '  a11y         deterministic WCAG 2.2 AA static HTML/JSX/TSX/CSS and contrast audit (--dir and/or --config)',
  '  breach       regulatory breach notification SLA, subject-notice, and completeness gate (--config is required)',
].join('\n');
const CODE = /\.[cm]?[jt]sx?$/,
  SCHEMA_FILES = /(?:\.sql|\.prisma|\.[cm]?[jt]sx?)$/,
  A11Y_FILES = /\.(?:html?|jsx|tsx|css)$/i,
  TEST = /\.(?:test|spec)\.[cm]?[jt]sx?$/;
const SKIP = new Set(['node_modules', '.git', '.out', 'dist', 'build', 'coverage', 'fixtures', '__fixtures__', 'testdata', 'replays', 'recordings']);

function filesIn(root: string, wanted: RegExp, dir = root): SourceFile[] {
  return readdirSync(dir, { withFileTypes: true })
    .toSorted((a, b) => (a.name < b.name ? -1 : 1))
    .flatMap((e): SourceFile[] => {
      const path = join(dir, e.name);
      if (e.isDirectory()) return SKIP.has(e.name.toLowerCase()) ? [] : filesIn(root, wanted, path);
      return e.isFile() && wanted.test(e.name) && !TEST.test(e.name)
        ? [{ path: relative(root, path).replaceAll('\\', '/'), text: readFileSync(path, 'utf8') }]
        : [];
    });
}

/** One check over files already read. `code` is the second group that erasure reads: its SQL first, then its handlers. */
function audit(verb: RepoCheck, raw: unknown, files: readonly SourceFile[], code: readonly SourceFile[] = []): readonly Finding[] {
  switch (verb) {
    case 'a11y': {
      const config = parseA11yConfig(raw);
      return config.findings.length > 0 ? config.findings : auditAccessibility(files, config.value);
    }
    case 'sovereignty': {
      const policy = parseSovereigntyPolicy(raw);
      return policy.findings.length > 0 ? policy.findings : auditSovereignty(policy.value, files);
    }
    case 'schema-pii': {
      const manifest = parsePiiInventory(raw);
      return manifest.findings.length > 0 ? manifest.findings : auditSchemaPiiInventory(manifest.value, files);
    }
    case 'consent': {
      const policy = parseConsentPolicy(raw);
      return policy.findings.length > 0 ? policy.findings : auditConsent(policy.value, files);
    }
    case 'erasure': {
      const manifest = parseErasureManifest(raw);
      if (manifest.findings.length > 0) return manifest.findings;
      return [...checkErasure(manifest.value), ...checkSchema(manifest.value, files), ...checkHandlers(manifest.value, code)];
    }
    default: return verb satisfies never;
  }
}

function check(
  verb: string,
  configPath: string | undefined,
  dir: string | undefined,
  nowIso: string | undefined,
): readonly Finding[] | null {
  const code = (): SourceFile[] => (dir === undefined ? [] : filesIn(dir, CODE));
  if (verb === 'a11y') {
    if (configPath === undefined && dir === undefined) return null;
    const cfg = configPath === undefined ? { value: DEFAULT_A11Y_CONFIG, findings: [] } : parseA11yConfig(readJsonFile(configPath));
    if (cfg.findings.length > 0) return cfg.findings;
    if (dir === undefined && cfg.value.colorPairs.length === 0) return null;
    return auditAccessibility(dir === undefined ? [] : filesIn(dir, A11Y_FILES), cfg.value);
  }
  if (configPath === undefined) return null;
  const raw = readJsonFile(configPath);
  if (verb === 'breach') {
    const parsed = parseBreachNotice(raw);
    return parsed.findings.length > 0 ? parsed.findings : evaluateBreachNotice(parsed.value, nowIso === undefined ? {} : { nowIso });
  }
  if (verb === 'sovereignty') return audit(verb, raw, code());
  if (verb === 'erasure') {
    const manifest = parseErasureManifest(raw);
    // Without --dir only the manifest is judged, and not its SQL or its handlers.
    if (dir !== undefined) return audit(verb, raw, filesIn(dir, /\.sql$/), code());
    return manifest.findings.length > 0 ? manifest.findings : checkErasure(manifest.value);
  }
  if (verb === 'schema-pii') return dir === undefined ? null : audit(verb, raw, filesIn(dir, SCHEMA_FILES));
  return verb !== 'consent' || dir === undefined ? null : audit(verb, raw, code());
}

// --- A whole checkout -----------------------------------------------------------------------------------------------
/** Where a repo keeps its own policies, one file per check. */
const POLICIES = '.siso/compliance';
const REPO_CHECKS = ['a11y', 'schema-pii', 'sovereignty', 'consent', 'erasure'] as const;
type RepoCheck = (typeof REPO_CHECKS)[number];
const READS: Readonly<Record<RepoCheck, readonly RegExp[]>> = {
  a11y: [A11Y_FILES], 'schema-pii': [SCHEMA_FILES], sovereignty: [CODE], consent: [CODE], erasure: [/\.sql$/, CODE],
};
/** What can be known without a policy. An empty inventory makes every personal column a finding, which is how the first one gets written. */
const WITHOUT: Partial<Record<RepoCheck, unknown>> = { a11y: { schema: 'siso.a11y-gate/1' }, 'schema-pii': { schema: 'siso.pii-inventory/1', entries: [] } };
const ASIDE = /(?:^|\/)(?:node_modules|dist|build|coverage|fixtures|__fixtures__|testdata|replays|recordings|tests?|__tests__|e2e)\//i;

export interface RepoCheckResult {
  readonly check: RepoCheck;
  readonly state: 'clean' | 'findings' | 'not-checked';
  readonly files: number;
  /** Why it was not checked. */
  readonly why?: string;
}
export interface RepoReport {
  readonly schema: 'siso.compliance-repo/1';
  readonly ok: boolean;
  readonly files: number;
  readonly checks: readonly RepoCheckResult[];
  readonly findings: readonly (Finding & { readonly check: RepoCheck })[];
}
/** Every file git knows in the checkout, so build output and anything ignored stay out. */
function repoFiles(root: string): string[] {
  const ran = spawnSync('git', ['-C', root, 'ls-files', '-z', '-co', '--exclude-standard'], { encoding: 'utf8', maxBuffer: 1 << 28 });
  if (ran.status !== 0) throw new Error(`${root} is not a git checkout`);
  return [...new Set(ran.stdout.split('\0'))].filter((path) => path !== '' && !ASIDE.test(path) && !TEST.test(path) && existsSync(join(root, path))).toSorted();
}
export function scanRepo(root: string): RepoReport {
  const paths = repoFiles(root), texts = new Map<string, string>(), findings: (Finding & { readonly check: RepoCheck })[] = [];
  const read = (path: string): SourceFile => {
    const text = texts.get(path) ?? readFileSync(join(root, path), 'utf8');
    texts.set(path, text);
    return { path, text };
  };
  const checks = REPO_CHECKS.map((verb): RepoCheckResult => {
    const policy = join(root, POLICIES, `${verb}.json`), groups = READS[verb].map((wanted) => paths.filter((path) => wanted.test(path)));
    const files = groups.reduce((sum, group) => sum + group.length, 0), raw = existsSync(policy) ? readJsonFile(policy) : WITHOUT[verb];
    if (raw === undefined) return { check: verb, state: 'not-checked', files, why: `it needs ${POLICIES}/${verb}.json` };
    // Erasure can judge its manifest alone. The others read files, and with none they have proved nothing.
    if (files === 0 && verb !== 'erasure') return { check: verb, state: 'not-checked', files, why: 'the checkout has no file it reads' };
    const [first = [], second = []] = groups.map((group) => group.map(read));
    const found = audit(verb, raw, first, second);
    if (!existsSync(policy) && found.some((one) => one.rule === 'pii-inventory/no-schema')) {
      return { check: verb, state: 'not-checked', files, why: 'the checkout defines no table' };
    }
    findings.push(...found.map((one) => ({ ...one, check: verb })));
    return { check: verb, state: found.length > 0 ? 'findings' : 'clean', files };
  });
  if (texts.size === 0 && findings.length === 0) throw new Error(`${root} has no file that any check reads`);
  return { schema: 'siso.compliance-repo/1', ok: findings.length === 0, files: texts.size, checks, findings };
}
function formatRepo(report: RepoReport): string {
  const lines = report.checks.map((one) => `${one.check}: ${one.state === 'not-checked' ? `NOT CHECKED, ${one.why ?? ''}` : one.state} (${one.files} files)`);
  for (const rule of new Set(report.findings.map((one) => one.rule))) {
    const same = report.findings.filter((one) => one.rule === rule);
    lines.push(`\n${rule} × ${same.length}`, ...same.slice(0, 5).map((one) => `  ${one.at}  ${one.message}`));
    if (same.length > 5) lines.push(`  … ${same.length - 5} more with --json`);
  }
  return `${lines.join('\n')}\n`;
}

export function main(
  argv: readonly string[],
  write: (text: string) => void = (t) => {
    process.stdout.write(t);
  },
): number {
  try {
    const { values, positionals } = parseArgs({
      args: argv.slice(),
      allowPositionals: true,
      options: {
        config: { type: 'string' },
        dir: { type: 'string' },
        now: { type: 'string' },
        json: { type: 'boolean' },
        help: { type: 'boolean' },
      },
    });
    if (values.help === true) {
      write(`${USAGE}\n`);
      return 0;
    }
    const [verb, ...extra] = positionals,
      dir = values.dir === undefined ? undefined : resolve(values.dir);
    if (verb === 'repo' && extra.length <= 1 && values.config === undefined && dir === undefined) {
      const report = scanRepo(resolve(extra[0] ?? '.'));
      write(values.json === true ? `${JSON.stringify(report, null, 2)}\n` : formatRepo(report));
      return report.ok ? 0 : 1;
    }
    if (verb === undefined || extra.length > 0) {
      write(`${USAGE}\n`);
      return 2;
    }
    if (dir !== undefined && !statSync(dir).isDirectory()) throw new Error('--dir is not a directory');
    const findings = check(verb, values.config, dir, values.now);
    if (findings === null) {
      write(`${USAGE}\n`);
      return 2;
    }
    if (values.json === true)
      write(`${JSON.stringify({ schema: 'siso.compliance/1', check: verb, ok: findings.length === 0, findings }, null, 2)}\n`);
    else
      write(
        findings.length === 0 ? `${verb}: clean\n` : findings.map((f) => `${f.at}  ${f.rule}\n  ${f.message}\n  fix: ${f.fix}\n`).join(''),
      );
    return findings.length === 0 ? 0 : 1;
  } catch (e) {
    write(`siso-compliance: ${e instanceof Error ? e.message : String(e)}\n`);
    return 2;
  }
}

if (process.argv[1] && existsSync(process.argv[1]) && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href)
  process.exitCode = main(process.argv.slice(2));
