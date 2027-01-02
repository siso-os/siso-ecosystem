// ui-laws: run every UI law and the CSS dead-code census over an app's folders. Reads only.
//   node bin/siso.ts ui-laws --repo DIR [--config FILE] [--since REF] [--json]
// Settings (all optional): { "roots": ["src"], "off": ["RULE"], "transportDirs": [], "toolDirs": [], "webDirs": [], "tokenFiles": ["regex"],
//   "doors": true (judge imports past a module's door; only for an app whose folders have index.ts or *.api.ts doors),
//   "maxComponentLines": 200, "locked": ["src/x.ts"], "unlocked": [{ "file", "by", "why" }], "allow": { "RULE": 12, "css": 3 },
//   "css": { "preservePrefixes": [], "preserveSelectors": [], "entrySheets": [] } }
// `allow` is a ratchet: the count each law may not pass, so an app with old findings can adopt the check today.
// Exit: 0 within the limits, 1 over one, 2 bad settings or NOT MEASURED (no source file was read).
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { checkNoShadowParsers } from '../../screen-check/boundary-contract/index.ts';
import { parseJson } from '../../contract/contract.api.ts';
import { runCssCensus } from '../css-census.ts';
import { lintUiLaws, UI_LAW_RULES } from '../ui-law-lint.ts';

const USAGE = 'usage: ui-laws --repo DIR [--config FILE] [--since REF] [--json]\n';
const SKIP = new Set(['node_modules', '.git', 'dist', 'build', 'coverage', '.out', 'scratch', 'fixtures']);
const CODE = /\.(?:[cm]?[jt]sx?|css|scss|html)$/i;
const SHEET = /\.css$/i;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

function arg(argv: readonly string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  return i < 0 ? undefined : argv[i + 1];
}

function walk(root: string, rel: string, out: string[]): void {
  for (const e of readdirSync(join(root, rel), { withFileTypes: true })) {
    const child = rel === '' ? e.name : `${rel}/${e.name}`;
    if (e.isDirectory() && !SKIP.has(e.name)) walk(root, child, out);
    else if (e.isFile() && CODE.test(e.name) && !e.name.endsWith('.min.js')) out.push(child);
  }
}

/** A receipt counts only when it names who decided and says why. */
function receipts(v: unknown): Set<string> {
  const rows = Array.isArray(v) ? v.filter(isRecord) : [];
  const good = rows.filter((r) => typeof r['by'] === 'string' && typeof r['why'] === 'string' && r['why'].trim().length >= 20);
  return new Set(good.flatMap((r) => (typeof r['file'] === 'string' ? [r['file']] : [])));
}

function changedSince(repo: string, ref: string): Set<string> {
  const out = execFileSync('git', ['--no-optional-locks', '-C', repo, 'diff', '--name-only', '--relative', '-z', ref], { encoding: 'utf8' });
  return new Set(out.split('\0').filter((p) => p !== ''));
}

export function runUiLaws(argv: readonly string[]): number {
  const repoArg = arg(argv, '--repo');
  if (repoArg === undefined) {
    process.stderr.write(USAGE);
    return 2;
  }
  const repo = resolve(repoArg);
  const configPath = arg(argv, '--config');
  const parsed: unknown = configPath === undefined ? {} : parseJson(readFileSync(configPath, 'utf8'));
  if (!isRecord(parsed)) {
    process.stderr.write('ui-laws: settings must be a JSON object\n');
    return 2;
  }
  const since = arg(argv, '--since');
  const locked = strings(parsed['locked']);
  if (locked.length > 0 && since === undefined) process.stdout.write('NOT MEASURED locked files: pass --since REF to say what changed\n');
  const paths: string[] = [];
  const roots = strings(parsed['roots']);
  const gone = roots.filter((root) => !existsSync(join(repo, root)));
  if (gone.length > 0) {
    process.stdout.write(`NOT MEASURED: no folder ${gone.join(', ')} in ${repo}, so nothing here is a result\n`);
    return 2;
  }
  for (const root of roots.length > 0 ? roots : ['']) walk(repo, root.replace(/\/+$/, ''), paths);
  const files = paths.toSorted().map((path) => ({ path, content: readFileSync(join(repo, path), 'utf8') }));
  const sources = files.filter((f) => !SHEET.test(f.path));
  const sheets = files.filter((f) => SHEET.test(f.path));
  if (sources.length === 0) {
    process.stdout.write('NOT MEASURED: no source file under the roots, so nothing here is a result\n');
    return 2;
  }
  const tokenFiles = strings(parsed['tokenFiles']).map((p) => new RegExp(p, 'i'));
  const max = parsed['maxComponentLines'];
  const report = lintUiLaws(files, {
    ...(Array.isArray(parsed['transportDirs']) ? { transportDirs: strings(parsed['transportDirs']) } : {}),
    ...(Array.isArray(parsed['toolDirs']) ? { toolDirs: strings(parsed['toolDirs']) } : {}),
    ...(Array.isArray(parsed['webDirs']) ? { webDirs: strings(parsed['webDirs']) } : {}),
    ...(tokenFiles.length > 0 ? { tokenFilePatterns: tokenFiles } : {}),
    ...(typeof max === 'number' ? { maxComponentLines: max } : {}),
    lockedFiles: new Set(locked),
    changedFiles: since === undefined ? new Set() : changedSince(repo, since),
    unlockedFiles: receipts(parsed['unlocked']),
  });
  const off = new Set(strings(parsed['off']));
  // In an app with no doors this law names every import from a sibling folder, which says nothing about the app.
  if (parsed['doors'] !== true) off.add('NO_CROSS_MODULE_INTERNAL_IMPORT');
  // Only the entry page of each app root is in scope. Nested sites can be public or multilingual.
  const entries = new Set((roots.length ? roots : ['']).map((root) => join(root, 'index.html')));
  const findings = report.findings.filter((f) => !off.has(f.rule)
    && (f.rule !== 'PROTECT_APP_PAGE' || entries.has(join(f.file))));
  const css = isRecord(parsed['css']) ? parsed['css'] : {};
  const census = sheets.length === 0 ? null : runCssCensus(sheets, sources, {
    preservePrefixes: strings(css['preservePrefixes']),
    preserveSelectors: strings(css['preserveSelectors']),
    entrySheets: strings(css['entrySheets']),
  });

  const alerts = parsed['alerts'];
  if (alerts !== undefined && (!isRecord(alerts) || !Array.isArray(alerts['kinds'])
    || !alerts['kinds'].every((v: unknown) => typeof v === 'string' && v.trim())
    || (alerts['owners'] !== undefined && (!Array.isArray(alerts['owners']) || !alerts['owners'].every((v: unknown) => typeof v === 'string'))))) {
    process.stderr.write('ui-laws: alerts needs kinds and optional owners as string arrays\n');
    return 2;
  }
  const boundary = isRecord(alerts) ? checkNoShadowParsers(
    sources.filter((f) => /\.[cm]?[jt]sx?$/.test(f.path)).map(({ path, content }) => ({ path, text: content })),
    strings(alerts['kinds']).map((kind) => ({ kind })), { owners: strings(alerts['owners']) },
  ) : null;

  const allow = isRecord(parsed['allow']) ? parsed['allow'] : {};
  const limit = (key: string): number => (typeof allow[key] === 'number' ? allow[key] : 0);
  const counts = new Map<string, number>(UI_LAW_RULES.filter((r) => !off.has(r)).map((r) => [r, 0]));
  for (const f of findings) counts.set(f.rule, (counts.get(f.rule) ?? 0) + 1);
  if (census !== null) counts.set('css', census.findings.length);
  if (boundary !== null) counts.set('alerts', boundary.length);
  // Existing adopters have no allowance for this new law until they record their first count.
  const advisory = (key: string): boolean => key === 'PROTECT_APP_PAGE' && allow[key] === undefined;
  const over = [...counts].filter(([key, n]) => !advisory(key) && n > limit(key)).map(([key]) => key);

  if (argv.includes('--json')) {
    const data = { checkedFiles: files.length, counts: Object.fromEntries(counts), over, findings, boundary, css: census?.findings ?? null };
    process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
  } else {
    for (const f of boundary ?? []) process.stdout.write(`${f.where} [${f.rule}] ${f.message}\n`);
    const shown = findings.filter((f) => over.includes(f.rule) || advisory(f.rule));
    const dead = over.includes('css') ? census?.findings ?? [] : [];
    for (const f of shown.slice(0, 40)) process.stdout.write(`${f.file}:${f.line} [${f.rule}] ${f.message}\n`);
    for (const f of dead.slice(0, 20)) process.stdout.write(`${f.file}:${f.line} [css ${f.kind}] ${f.name.slice(0, 80)}\n`);
    for (const [key, n] of counts) if (n > 0) {
      if (advisory(key)) process.stdout.write(`WARN ${key}: ${n} (set allow.${key} to enforce)\n`);
      else process.stdout.write(`${over.includes(key) ? 'FAIL' : 'ok  '} ${key}: ${n} (allowed ${limit(key)})\n`);
    }
    if (parsed['doors'] !== true) process.stdout.write('NOT MEASURED module doors: set "doors": true if this app has them\n');
    if (census === null) process.stdout.write('NOT MEASURED css: no stylesheet under the roots\n');
    process.stdout.write(`ui-laws: ${files.length} files, ${findings.length} findings, ${census?.findings.length ?? 0} dead CSS, ${over.length} over limit\n`);
  }
  return over.length > 0 ? 1 : 0;
}

if (import.meta.main) process.exitCode = runUiLaws(process.argv.slice(2));
