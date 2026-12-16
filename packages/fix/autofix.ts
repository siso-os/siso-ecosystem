// The autofix engine's I/O shell: walk a tree, plan each TypeScript file with the pure core, and (with apply) write
// every change atomically: a staged copy with the original mode, re-checked against the bytes it was planned from,
// then renamed over the file. A file that changed since it was read fails the run instead of being overwritten.
// Dry-run is the default; the receipt lists every edit with the bytes it removes, every review-only flag and the hits.
import { chmodSync, existsSync, lstatSync, readdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { applyEdits, planFixes, RULE_IDS } from './autofix.core.ts';
import type { Edit, RuleId } from './autofix.core.ts';

export interface AutofixOptions {
  readonly root: string; readonly apply: boolean; readonly rules?: readonly RuleId[]; readonly files?: readonly string[]
}
export interface FileChange { readonly file: string; readonly edits: readonly (Edit & { readonly removed: string })[] }
export interface AutofixFlag { readonly file: string; readonly line: number; readonly rule: RuleId; readonly why: string }
export interface AutofixReceipt {
  readonly schema: 'siso.autofix/1'; readonly mode: 'apply' | 'dry-run'; readonly hits: Readonly<Record<RuleId, number>>; readonly fixable: number
  readonly files: readonly FileChange[]; readonly flags: readonly AutofixFlag[]; readonly scanned: number; readonly ms: number
}

const SKIP = new Set(['node_modules', '.git', '.out', 'scratch', 'coverage', 'fixtures', 'dist', 'build']);
const CODE = /\.[cm]?ts$/;

/** Every TypeScript source under root (repo-relative posix, sorted), minus declaration files and generated or vendored dirs. */
export function sourceFiles(root: string): string[] {
  const out: string[] = [];
  const visit = (dir: string): void => {
    for (const e of readdirSync(dir, { withFileTypes: true }).toSorted((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      if (e.name.startsWith('.') || SKIP.has(e.name)) continue;
      const abs = join(dir, e.name);
      if (e.isDirectory()) visit(abs);
      else if (e.isFile() && CODE.test(e.name) && !e.name.endsWith('.d.ts')) out.push(relative(root, abs).split(sep).join('/'));
    }
  };
  visit(root);
  return out;
}

/** Replaces `path` with `next` only if it still holds `before`; keeps its mode; never leaves a staged copy behind. */
export function writeAtomic(path: string, before: string, next: string): void {
  if (!lstatSync(path).isFile() || readFileSync(path, 'utf8') !== before) throw new Error(`source changed since it was planned: ${path}`);
  const staging = `${path}.${process.pid}.autofix.tmp`;
  writeFileSync(staging, next, { flag: 'wx', mode: 0o600 });
  try {
    chmodSync(staging, lstatSync(path).mode);
    if (readFileSync(path, 'utf8') !== before) throw new Error(`source changed since it was planned: ${path}`);
    renameSync(staging, path);
  } finally {
    if (existsSync(staging)) unlinkSync(staging);
  }
}

export function runAutofix(o: AutofixOptions): AutofixReceipt {
  const t0 = performance.now();
  const root = realpathSync(o.root);
  const rules = new Set(o.rules?.length ? o.rules : RULE_IDS);
  const hits: Record<RuleId, number> = { 'v3-mutating-array-sort': 0, 'v3-symlink-main-guard': 0, 'ban-console-log-in-prod': 0 };
  const files: FileChange[] = [];
  const flags: AutofixFlag[] = [];
  const list = o.files?.length ? [...o.files] : sourceFiles(root);
  for (const file of list) {
    const path = join(root, file);
    const before = readFileSync(path, 'utf8');
    const plan = planFixes(file, before, rules);
    for (const f of plan.flags) flags.push({ file, ...f });
    if (plan.edits.length === 0) continue;
    // An added import rides along with its guard fix: it is not a separate hit.
    for (const e of plan.edits) if (e.start !== e.end) hits[e.rule] += 1;
    files.push({ file, edits: plan.edits.map((e) => ({ ...e, removed: before.slice(e.start, e.end) })) });
    if (o.apply) writeAtomic(path, before, applyEdits(before, plan.edits));
  }
  const fixable = Object.values(hits).reduce((a, b) => a + b, 0);
  const ms = Math.round(performance.now() - t0);
  return { schema: 'siso.autofix/1', mode: o.apply ? 'apply' : 'dry-run', hits, fixable, files, flags, scanned: list.length, ms };
}

/** The human report: one diff hunk per edit, one line per flag, then the totals. */
export function formatReceipt(r: AutofixReceipt): string {
  const lines: string[] = [];
  for (const f of r.files) for (const e of f.edits) lines.push(`${f.file} @${e.start} ${e.rule}`, `- ${e.removed}`, `+ ${e.replacement}`);
  for (const f of r.flags) lines.push(`${f.file}:${f.line} review ${f.rule}: ${f.why}`);
  lines.push(`siso-fix ${r.mode}: ${r.fixable} fixable hit(s) in ${r.files.length} file(s), ${r.flags.length} flag(s), ${r.scanned} scanned in ${r.ms} ms`);
  return `${lines.join('\n')}\n`;
}
