#!/usr/bin/env node
// siso-format-check: two shape rules with a shrink-only baseline (shape-budget.json), the size guard the audit found missing.
//   shape/line-length    a tracked .ts/.tsx/.mjs/.js file has more lines over `lineLength` characters than its baseline
//                        (a file not in the baseline has 0: every new over-long line in a clean file is red)
//   shape/source-budget  the non-test TypeScript source (every .ts but *.test.* and fixtures/: helpers under test/,
//                        test-support/ and evals/ count, re-audit #3 V15) has more lines than `sourceLines`
// `--write` lowers the baseline to what the tree measures now and never raises it: with a finding open it refuses.
// Re-audit #3 (V15): a hand edit to 99999 was green. The budget itself is now checked:
//   shape/budget-slack   the budget sits more than SLACK_LINES above the measure, or an over-long allowance above its file's
//                        count by more than SLACK_OVERLONG in total: headroom hides the next growth (run --write)
//   shape/budget-raised  against the base (--base REF; default the last release, CI passes the merge base) the budget
//                        rose: only a version bump may raise it, by at most RELEASE_RAISE of the base, each raise visible
//   siso-format-check.ts [--repo DIR] [--base REF] [--write]   exit 0 within budget, 1 over (a fix line each), 2 unreadable
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

export const BUDGET_FILE = 'shape-budget.json';
const SCHEMA = 'siso.shape-budget/1';
const CODE = /\.(?:ts|tsx|mts|mjs|js)$/;
const NOT_SOURCE = /(?:^|\/)(?:fixtures|node_modules)\/|\.test\.[a-z]+$/;
/** Headroom the budget may keep above the measure (source lines; over-long lines summed over files). */
export const SLACK_LINES = 200;
export const SLACK_OVERLONG = 10;
/** The most a release may raise the budget over its base: a tenth of the base's source lines and over-long total. */
export const RELEASE_RAISE = 0.1;

export interface ShapeBudget {
  readonly lineLength: number; readonly sourceLines: number; readonly overLong: Readonly<Record<string, number>>
  readonly enforceSourceLines?: boolean
}
export interface ShapeMeasure { readonly sourceLines: number; readonly overLong: Readonly<Record<string, readonly number[]>> }
export interface ShapeFinding {
  readonly rule: 'shape/line-length' | 'shape/source-budget' | 'shape/budget-slack' | 'shape/budget-raised'
  readonly file: string; readonly line: number; readonly message: string
}

/** Tracked code files (git ls-files); a repo outside git has no shape to measure. */
export function trackedCode(repo: string): string[] {
  const r = spawnSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: repo, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ls-files failed in ${repo}: ${r.stderr.trim()}`);
  return r.stdout.split('\0').filter((f) => CODE.test(f) && !f.includes('/fixtures/') && !f.startsWith('node_modules/')).toSorted();
}

/** Line numbers over `lineLength` code points, per file, and the non-test source line count. */
export function measure(repo: string, lineLength: number, files = trackedCode(repo)): ShapeMeasure {
  const overLong: Record<string, number[]> = {};
  let sourceLines = 0;
  for (const f of files) {
    if (!existsSync(join(repo, f))) continue; // deleted in the work tree, still in the index
    const lines = readFileSync(join(repo, f), 'utf8').split('\n');
    if (lines.at(-1) === '') lines.pop();
    const long = lines.flatMap((l, i) => (Array.from(l).length > lineLength ? [i + 1] : []));
    if (long.length > 0) overLong[f] = long;
    if (/\.(?:ts|tsx|mts)$/.test(f) && !NOT_SOURCE.test(f)) sourceLines += lines.length;
  }
  return { sourceLines, overLong };
}

export function checkShape(m: ShapeMeasure, b: ShapeBudget): ShapeFinding[] {
  const out: ShapeFinding[] = [];
  for (const [file, lines] of Object.entries(m.overLong)) {
    const allowed = b.overLong[file] ?? 0;
    if (lines.length > allowed) {
      out.push({ rule: 'shape/line-length', file, line: lines[allowed] ?? lines[0] ?? 1,
        message: `${lines.length} lines over ${b.lineLength} characters, baseline ${allowed} (first: line ${lines[0] ?? 1}); wrap them` });
    }
  }
  if (b.enforceSourceLines !== false) {
    if (m.sourceLines > b.sourceLines) {
      out.push({ rule: 'shape/source-budget', file: BUDGET_FILE, line: 1,
        message: `non-test source is ${m.sourceLines} lines, budget ${b.sourceLines} (+${m.sourceLines - b.sourceLines}); cut as much as you add` });
    }
  }
  return out;
}

/** The budget at the base: what it allowed there and the version it shipped as; null when the base has no budget. */
export interface BaseBudget { readonly ref: string; readonly budget: ShapeBudget; readonly version: string }

const sum = (r: Readonly<Record<string, number>>): number => Object.values(r).reduce((a, b) => a + b, 0);

/** shape/budget-slack and shape/budget-raised: the budget is as tight as the tree, and rose only in a bounded release. */
export function checkBudget(m: ShapeMeasure, b: ShapeBudget, version: string, base: BaseBudget | null): ShapeFinding[] {
  const out: ShapeFinding[] = [];
  const add = (rule: ShapeFinding['rule'], message: string): void => { out.push({ rule, file: BUDGET_FILE, line: 1, message }); };
  if (b.enforceSourceLines !== false && b.sourceLines > m.sourceLines + SLACK_LINES) {
    const over = b.sourceLines - m.sourceLines;
    add('shape/budget-slack', `sourceLines ${b.sourceLines} is ${over} over the ${m.sourceLines} measured (slack ${SLACK_LINES}); run --write`);
  }
  const loose = Object.entries(b.overLong).reduce((n, [f, k]) => n + Math.max(0, k - (m.overLong[f]?.length ?? 0)), 0);
  if (loose > SLACK_OVERLONG) add('shape/budget-slack', `over-long allowances sit ${loose} lines above their files (slack ${SLACK_OVERLONG}); run --write`);
  if (base === null) return out;
  const was = base.budget, release = version !== base.version;
  const raised = Object.entries(b.overLong).filter(([f, k]) => k > (was.overLong[f] ?? 0)).map(([f]) => f);
  const why = release ? '' : `: package.json is ${version} as at ${base.ref}, and only a release may raise it`;
  const cap = (n: number): number => (release ? Math.floor(n * RELEASE_RAISE) : 0);
  if (b.lineLength > was.lineLength) add('shape/budget-raised', `lineLength rose from ${was.lineLength} to ${b.lineLength} since ${base.ref}; it never rises`);
  if (b.enforceSourceLines !== false) {
  if (b.sourceLines - was.sourceLines > cap(was.sourceLines)) {
    add('shape/budget-raised', `sourceLines rose ${was.sourceLines} -> ${b.sourceLines} since ${base.ref} (cap +${cap(was.sourceLines)})${why}`);
  }
  }
  if (sum(b.overLong) - sum(was.overLong) > cap(sum(was.overLong)) || (!release && raised.length > 0)) {
    const files = raised.slice(0, 3).join(', ');
    add('shape/budget-raised', `over-long allowances rose ${sum(was.overLong)} -> ${sum(b.overLong)} since ${base.ref} (${files})${why}`);
  }
  return out;
}

/** The last release before HEAD, the default base a budget may not rise over: the commit that set the version, tagged or not. A release waits for
 *  its tag, and what landed meanwhile was measured against the one before: main went red the moment the tag came (24 Dec).
 *  No such commit: the newest v* tag. The engine asks the same in packages/engine/blood/repo.blood. */
export function defaultBase(repo: string): string | null {
  const git = (...args: string[]): string => {
    const r = spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
    return r.status === 0 ? r.stdout.trim() : '';
  };
  const [newest, before] = git('log', '-2', '--first-parent', '--format=%h', '-G^  "version":', 'HEAD', '--', 'package.json').split('\n');
  const release = newest === git('log', '-1', '--format=%h') ? before : newest; // HEAD is a release itself: it may raise, over the one before
  return release || git('describe', '--tags', '--abbrev=0', '--match', 'v[0-9]*', 'HEAD') || null;
}

/** The budget and version at `ref` (null when that tree has no budget). Throws when `ref` does not resolve. */
export function readBase(repo: string, ref: string): BaseBudget | null {
  const show = (f: string): { ok: boolean; out: string } => {
    const r = spawnSync('git', ['show', `${ref}:${f}`], { cwd: repo, encoding: 'utf8' });
    return { ok: r.status === 0, out: r.stdout ?? '' };
  };
  if (spawnSync('git', ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { cwd: repo }).status !== 0) throw new Error(`base ${ref} is not a commit`);
  const budget = show(BUDGET_FILE);
  if (!budget.ok) return null;
  const pkg: unknown = JSON.parse(show('package.json').out || '{}');
  const version = typeof pkg === 'object' && pkg !== null && 'version' in pkg && typeof pkg.version === 'string' ? pkg.version : '';
  return { ref, budget: parseBudget(budget.out), version };
}

/** The baseline lowered to the measure, never raised: entries only shrink, files at 0 drop out. */
export function shrink(b: ShapeBudget, m: ShapeMeasure): ShapeBudget {
  const overLong: Record<string, number> = {};
  for (const [file, n] of Object.entries(b.overLong)) {
    const now = Math.min(n, m.overLong[file]?.length ?? 0);
    if (now > 0) overLong[file] = now;
  }
  const sourceLines = b.enforceSourceLines === false ? m.sourceLines : Math.min(b.sourceLines, m.sourceLines);
  return { lineLength: b.lineLength, sourceLines, overLong, ...(b.enforceSourceLines === undefined ? {} : { enforceSourceLines: b.enforceSourceLines }) };
}

export function readBudget(repo: string): ShapeBudget {
  return parseBudget(readFileSync(join(repo, BUDGET_FILE), 'utf8'));
}

function parseBudget(text: string): ShapeBudget {
  const v: unknown = JSON.parse(text);
  const o = typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : {};
  const ol = typeof o['overLong'] === 'object' && o['overLong'] !== null ? (o['overLong'] as Record<string, unknown>) : null;
  if (o['schema'] !== SCHEMA || typeof o['lineLength'] !== 'number' || typeof o['sourceLines'] !== 'number' || ol === null) {
    throw new TypeError(`${BUDGET_FILE}: not a ${SCHEMA} budget`);
  }
  const overLong: Record<string, number> = {};
  for (const [f, n] of Object.entries(ol)) if (typeof n === 'number') overLong[f] = n;
  const enforceSourceLines = typeof o['enforceSourceLines'] === 'boolean' ? o['enforceSourceLines'] : undefined;
  return { lineLength: o['lineLength'], sourceLines: o['sourceLines'], overLong, ...(enforceSourceLines === undefined ? {} : { enforceSourceLines }) };
}

export function renderBudget(b: ShapeBudget): string {
  const sorted = Object.fromEntries(Object.entries(b.overLong).toSorted(([a], [c]) => a.localeCompare(c)));
  return `${JSON.stringify({ $comment: 'shrink-only: node bin/siso-format-check.ts --write lowers it; raising it is a reviewed hand edit', schema: SCHEMA,
    lineLength: b.lineLength, sourceLines: b.sourceLines,
    ...(b.enforceSourceLines === undefined ? {} : { enforceSourceLines: b.enforceSourceLines }), overLong: sorted }, null, 2)}\n`;
}

export function main(argv: readonly string[]): number {
  let repo = '.', write = false, baseRef: string | undefined;
  try {
    const opts = { repo: { type: 'string', default: '.' }, base: { type: 'string' }, write: { type: 'boolean', default: false } } as const;
    const v = parseArgs({ args: [...argv], options: opts }).values;
    repo = resolve(v.repo);
    write = v.write;
    baseRef = v.base;
  } catch (e) { process.stderr.write(`siso-format-check: ${e instanceof Error ? e.message : String(e)}\n`); return 2; }
  let budget: ShapeBudget, m: ShapeMeasure, base: BaseBudget | null, version: string;
  try {
    budget = readBudget(repo);
    m = measure(repo, budget.lineLength);
    const ref = baseRef ?? defaultBase(repo);
    base = ref === null ? null : readBase(repo, ref);
    const pkg: unknown = existsSync(join(repo, 'package.json')) ? JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8')) : {};
    version = typeof pkg === 'object' && pkg !== null && 'version' in pkg && typeof pkg.version === 'string' ? pkg.version : '';
  } catch (e) { process.stderr.write(`siso-format-check: ${e instanceof Error ? e.message : String(e)}\n`); return 2; }
  const findings = [...checkShape(m, budget), ...checkBudget(m, budget, version, base)];
  // --write is the cure for shape/budget-slack, so slack alone never refuses it (it only ever lowers the baseline).
  const open = write ? findings.filter((f) => f.rule !== 'shape/budget-slack') : findings;
  for (const f of open) process.stdout.write(`${f.file}:${f.line}: ${f.rule}: ${f.message}\n`);
  if (open.length > 0) {
    if (write) process.stdout.write('siso-format-check: --write refused: the baseline only shrinks; fix the findings first\n');
    return 1;
  }
  const over = Object.values(m.overLong).reduce((n, l) => n + l.length, 0);
  if (write) writeFileSync(join(repo, BUDGET_FILE), renderBudget(shrink(budget, m)));
  const tail = write ? ', baseline lowered' : '';
  const sizes = `${over} lines over ${budget.lineLength}, ${m.sourceLines}/${budget.sourceLines} source lines`;
  process.stdout.write(`siso-format-check: within budget (${sizes})${tail}\n`);
  return 0;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) process.exitCode = main(process.argv.slice(2));
