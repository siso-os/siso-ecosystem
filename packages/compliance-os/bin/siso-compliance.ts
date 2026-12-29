#!/usr/bin/env node
// siso-compliance: CLI door for packages/compliance-os. Exit 0 clean, 1 findings, 2 bad usage or unreadable input.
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
  'usage: siso-compliance <sovereignty|erasure|consent|schema-pii|a11y|breach> [--config FILE] [--dir DIR] [--now ISO] [--json]',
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
const SKIP = new Set(['node_modules', '.git', '.out', 'dist', 'build', 'coverage', 'fixtures']);

function filesIn(root: string, wanted: RegExp, dir = root): SourceFile[] {
  return readdirSync(dir, { withFileTypes: true })
    .toSorted((a, b) => (a.name < b.name ? -1 : 1))
    .flatMap((e): SourceFile[] => {
      const path = join(dir, e.name);
      if (e.isDirectory()) return SKIP.has(e.name) ? [] : filesIn(root, wanted, path);
      return e.isFile() && wanted.test(e.name) && !TEST.test(e.name)
        ? [{ path: relative(root, path).replaceAll('\\', '/'), text: readFileSync(path, 'utf8') }]
        : [];
    });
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
  if (verb === 'sovereignty') {
    const policy = parseSovereigntyPolicy(raw);
    return policy.findings.length > 0 ? policy.findings : auditSovereignty(policy.value, code());
  }
  if (verb === 'erasure') {
    const manifest = parseErasureManifest(raw);
    if (manifest.findings.length > 0) return manifest.findings;
    return [
      ...checkErasure(manifest.value),
      ...(dir === undefined ? [] : [...checkSchema(manifest.value, filesIn(dir, /\.sql$/)), ...checkHandlers(manifest.value, code())]),
    ];
  }
  if (verb === 'schema-pii') {
    if (dir === undefined) return null;
    const manifest = parsePiiInventory(raw);
    return manifest.findings.length > 0 ? manifest.findings : auditSchemaPiiInventory(manifest.value, filesIn(dir, SCHEMA_FILES));
  }
  if (verb !== 'consent' || dir === undefined) return null;
  const policy = parseConsentPolicy(raw);
  return policy.findings.length > 0 ? policy.findings : auditConsent(policy.value, code());
}

export function main(
  argv: readonly string[],
  write: (text: string) => void = (t) => {
    process.stdout.write(t);
  },
): number {
  try {
    const { values, positionals } = parseArgs({
      args: [...argv],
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
