// Anonymous wildcard re-export (`export * from`) ratchet gate (`siso ci barrels`).
// Wildcard barrels invalidate name-based impact pruning; grandfather only exact existing edges.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import type * as TS from 'typescript';
import { isRecord, parseJson } from '../contract/contract.api.ts';

export type WildcardCounts = Record<string, number>;

const loadTs = (): typeof TS => createRequire(import.meta.url)('typescript');

/** Scan TypeScript/JavaScript files for anonymous `export * from` declarations using the TS AST. */
export function scanWildcardBarrels(files: readonly string[], read: (file: string) => string): WildcardCounts {
  let compiler: typeof TS | undefined;
  const counts: WildcardCounts = {};
  for (const file of files.toSorted()) {
    if (!/\.[cm]?[jt]sx?$/i.test(file) || /(^|\/)(node_modules|\.out|\.bedrock|\.siso-kit)\//.test(file)) continue;
    if (/(^|\/)fixtures\/(lint\/bad|illegal|negative)\//.test(file)) continue;
    const text = read(file);
    if (!text.includes('*') || !/export\s*(?:type\s*)?[/*]/.test(text)) continue;
    const ts = compiler ??= loadTs();
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest);
    const visit = (n: TS.Node): void => {
      if (ts.isExportDeclaration(n) && !n.exportClause && n.moduleSpecifier && ts.isStringLiteral(n.moduleSpecifier)) {
        const key = JSON.stringify([file, n.moduleSpecifier.text, n.isTypeOnly]);
        counts[key] = (counts[key] ?? 0) + 1;
      }
      ts.forEachChild(n, visit);
    };
    visit(source);
  }
  return counts;
}

export function wildcardIncreases(current: WildcardCounts, allowed: WildcardCounts): string[] {
  return Object.entries(current)
    .filter(([key, count]) => count > (allowed[key] ?? 0))
    .map(([key, count]) => `${key} increased from ${allowed[key] ?? 0} to ${count}. Use named exports.`);
}

function listTrackedFiles(root: string): string[] {
  return execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 })
    .split('\0').filter(Boolean);
}

function changedTsFiles(root: string, base: string, baselineRel: string): string[] | undefined {
  if (!/^[\w./~^@-]+$/.test(base) || base.startsWith('-') || base.includes('..')) return undefined;
  try {
    const diff = execFileSync('git', ['diff', '--name-status', '-z', '--no-renames', `${base}...HEAD`, '--'],
      { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    const fields = diff.split('\0');
    const files: string[] = [];
    for (let i = 0; i < fields.length - 1; i += 2) {
      const status = fields[i], file = fields[i + 1];
      if (!file || file.includes('\uFFFD') || file === baselineRel || /(^|\/)tsconfig\.json$/.test(file)) return undefined;
      if (status === 'D') continue;
      if (status !== 'A' && status !== 'M') return undefined;
      if (/\.[cm]?[jt]sx?$/i.test(file)) files.push(file);
    }
    return files;
  } catch {
    return undefined;
  }
}

export function barrelsMain(argv: readonly string[], defaultRepo: string, out: (s: string) => void, err: (s: string) => void): number {
  if (argv.includes('--help') || argv.includes('-h')) {
    out('usage: siso ci barrels [--repo DIR] [--baseline FILE] [--changed BASE | --full] [--write]\n');
    return 0;
  }
  const flag = (name: string): string | undefined => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
  const root = resolve(flag('--repo') ?? defaultRepo);
  const baselineRel = flag('--baseline') ?? 'wildcard-barrel-baseline.json';
  const baselinePath = resolve(root, baselineRel);
  const base = flag('--changed');
  const write = argv.includes('--write') || argv.includes('--rebaseline');
  const full = argv.includes('--full') || write || process.env['GITHUB_REF'] === 'refs/heads/main';
  const files = !full && base ? changedTsFiles(root, base, baselineRel) : undefined;
  const current = scanWildcardBarrels(files ?? listTrackedFiles(root), (f) => readFileSync(resolve(root, f), 'utf8'));
  const allowed: WildcardCounts = {};
  if (existsSync(baselinePath)) {
    const data = parseJson(readFileSync(baselinePath, 'utf8'));
    if (!isRecord(data)) { err('ci barrels: baseline must be a JSON object\n'); return 2; }
    for (const [k, v] of Object.entries(data)) {
      if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 1) { err(`ci barrels: invalid baseline count for ${k}\n`); return 2; }
      allowed[k] = v;
    }
  }
  const problems = wildcardIncreases(current, allowed);
  if (problems.length > 0) {
    err(`${problems.join('\n')}\n`);
    return 1;
  }
  if (write) writeFileSync(baselinePath, `${JSON.stringify(current, null, 2)}\n`);
  out(`ci barrels: clean (${Object.keys(current).length} wildcard edge(s) within baseline)\n`);
  return 0;
}
