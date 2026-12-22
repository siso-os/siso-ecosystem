// The held list of a moved-in folder: old findings a folder arrived with, counted per file and rule in gates.held.json,
// so the folder is checked from its first day while the list only ever shrinks.
//   kit.lock params.movedIn names the folder. `siso-kit.ts held . --init` writes the list in the change that adds the
//   folder; `--lower` lowers it. More findings than held is red, fewer is red until lowered, and a list above the one at
//   the merge base with the trunk is red. No base to compare with is red too, never a pass.
// doctor and siso-gates both call applyHeld on their whole result, after which the tier is worked out from what is left.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { field, isRecord, parseJson, readJsonOrNull, strings } from '../contract/contract.api.ts';
import { type Counts, compare, writeBaseline } from './baseline.ts';
import type { Finding as AnyFinding } from './types.ts';
import { globTest } from './v2/source.ts';
import type { Finding } from './v2/types.ts';

export const HELD_FILE = 'gates.held.json';
const LOCK = 'kit.lock', INIT = 'node .agents/siso-kit.ts held . --init', LOWER = 'node .agents/siso-kit.ts held . --lower';
export interface MovedIn { readonly dir: string; readonly reason: string }

/** The only rules that may be held. A rule missing here, and every rule added later, is never held: that is the safe way
 *  to be wrong, because a forgotten entry shows a finding instead of hiding a secret, a name, a LIVE host or money. */
const MAY_HOLD: ReadonlySet<string> = new Set([
  'layout/cross-process', 'layout/deep-import', 'layout/layer-order', 'layout/outside-slice', 'layout/pure-ambient', 'layout/pure-imports-impure',
  'layout/pure-io-import', 'layout/slice-budget', 'layout/unresolved-import', 'imports/cycle', 'layers/inversion', 'dead/unused-export',
  'types/banned-type', 'types/double-cast', 'types/explicit-any', 'types/json-parse-cast', 'types/non-null', 'types/switch-no-default', 'suppress/as-any',
  'async/executor-return', 'async/fetch-alias', 'async/fetch-no-timeout', 'async/floating-promise', 'async/poll-recursion', 'async/retry-loop',
  'async/retry-recursion', 'async/then-without-catch', 'async/unbounded-promise', 'errors/swallowed-catch', 'errors/swallowed-promise-catch',
  'react/raw-use-effect', 'flaky/fixed-sleep', 'flaky/retry', 'tests/early-return', 'tests/no-assertion',
  'ast-grep/ban-empty-catch', 'ast-grep/ban-floating-json-parse-unvalidated', 'ast-grep/ban-handrolled-retry-loop',
  'ast-grep/ban-unbounded-fetch-no-timeout', 'ast-grep/ban-unbounded-promise-all', 'ast-grep/v2-double-cast', 'ast-grep/v2-fetch-alias',
  'ast-grep/v2-fetch-init-unseen', 'ast-grep/v2-fetch-no-signal', 'ast-grep/v2-json-parse-cast', 'ast-grep/v2-raw-use-effect-ts',
  'ast-grep/v2-raw-use-effect-tsx', 'ast-grep/v2-swallowed-promise-catch', 'ast-grep/v2-unbounded-promise-combinator', 'ast-grep/v2-void-catch',
  'ast-grep/v3-mutating-array-sort', 'ast-grep/v3-symlink-main-guard',
]);
const mayHold = (rule: string): boolean => MAY_HOLD.has(rule);

/** Why params.movedIn is not a list of plain, separate folders with a reason each; null when it is. */
export function movedInProblem(v: unknown): string | null {
  if (!Array.isArray(v) || v.length === 0) return 'params.movedIn must be a list of { "dir": "folder/", "reason": "why" }; delete it when empty';
  const dirs: string[] = [];
  for (const row of v) {
    const dir = field(row, 'dir'), reason = field(row, 'reason');
    if (typeof dir !== 'string' || !/^(?:[\w@][\w.@-]*\/)+$/.test(dir)) {
      return 'params.movedIn: dir must be a plain folder of this repo ending in / ("screens/"): no leading / or ., no .., not the whole repo';
    }
    if (typeof reason !== 'string' || reason.trim().length < 10) return `params.movedIn: ${dir} needs a real reason`;
    const at = dir.toLowerCase(), other = dirs.find((d) => d.startsWith(at) || at.startsWith(d));
    if (other !== undefined) return `params.movedIn: ${dir} overlaps ${other}`;
    dirs.push(at);
  }
  return null;
}
export const validMovedIn = (v: unknown): v is readonly MovedIn[] => movedInProblem(v) === null;

/** A finding on the folder itself (the slice budget) names it without its last slash. */
const within = (file: string, dir: string): boolean => `${file}/`.startsWith(dir);
const problem = (rule: string, file: string, message: string, fix: string): Finding =>
  ({ gate: 'held', rule, file, line: 1, message, fix, see: 'packages/gates/held.ts', severity: 'error', kind: 'safety' });
const some = (xs: readonly string[]): string => `${xs.slice(0, 3).join('; ')}${xs.length > 3 ? `; and ${xs.length - 3} more` : ''}`;

function readList(text: string): Counts {
  const raw = parseJson(text), gates = field(raw, 'gates');
  if (!isRecord(raw) || raw['version'] !== 1 || !isRecord(gates))
    throw new Error('expected { "version": 1, "gates": { "<folder>/": { file: { rule: count } } } }');
  const out: Counts = {};
  for (const [dir, files] of Object.entries(gates)) {
    if (!isRecord(files)) throw new Error(`${dir} is not an object`);
    const kept: Counts[string] = (out[dir] = {});
    for (const [file, rules] of Object.entries(files)) {
      if (!isRecord(rules)) throw new Error(`${file} is not an object`);
      const counts: Record<string, number> = (kept[file] = {});
      for (const [rule, n] of Object.entries(rules)) {
        if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 1) throw new Error(`${file} ${rule} needs a count of 1 or more`);
        counts[rule] = n;
      }
    }
  }
  return out;
}

interface Point { readonly dirs: ReadonlySet<string>; readonly list: Counts; readonly had: (dir: string) => boolean }
/** What this change is compared with: the merge base with each trunk, or on the trunk itself HEAD and the commit before
 *  it (in CI the change is already in HEAD). A string says why there is nothing to compare with. */
function basePoints(repo: string): readonly Point[] | string {
  const git = (...args: string[]): string | null => {
    const r = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    return r.status === 0 ? r.stdout.trim() : null;
  };
  const head = git('rev-parse', '-q', '--verify', 'HEAD^{commit}');
  if (head === null) return 'this folder has no git commit';
  const trunks = strings(field(readJsonOrNull(join(repo, 'gates.config.json')), 'trunks'));
  const at = (git('remote') ?? '').split('\n').includes('origin') ? 'refs/remotes/origin/' : 'refs/heads/';
  const names = (trunks.length ? trunks : ['main']).map((t) => at + t);
  const refs = names.filter((r) => git('rev-parse', '-q', '--verify', `${r}^{commit}`) !== null);
  if (refs.length === 0) return `${names.join(', ')} is not in this clone`;
  const commits = new Set<string>();
  for (const ref of refs) {
    const base = git('merge-base', 'HEAD', ref);
    if (!base) return `this clone is too shallow to find where HEAD left ${ref}`;
    commits.add(base);
    if (base !== head) continue;
    // `cat-file` names the parent even where a shallow clone cut it off; a first commit really has none.
    const parent = /^parent ([0-9a-f]+)$/m.exec((git('cat-file', 'commit', head) ?? '').split('\n\n')[0] ?? '')?.[1];
    if (parent === undefined) continue;
    if (git('cat-file', '-e', `${parent}^{commit}`) === null) return 'this clone is too shallow to see the commit before HEAD';
    commits.add(parent);
  }
  const points: Point[] = [];
  for (const c of commits) {
    try {
      const movedIn = field(field(parseJson(git('show', `${c}:${LOCK}`) ?? '{}'), 'params'), 'movedIn'), list = git('show', `${c}:${HELD_FILE}`);
      points.push({ dirs: new Set(validMovedIn(movedIn) ? movedIn.map((m) => m.dir) : []), list: list === null ? {} : readList(list),
        had: (dir) => git('ls-tree', c, '--', dir.slice(0, -1)) !== '' });
    } catch (error) { return `${LOCK} or ${HELD_FILE} at ${c.slice(0, 12)} cannot be read (${error instanceof Error ? error.message : String(error)})`; }
  }
  return points;
}
const noBase = (why: string): Finding => problem('held/no-base', HELD_FILE, `${why}, so nothing shows that the held list did not grow.`,
  'fetch the trunk with its history (git fetch --unshallow origin, or fetch-depth: 0 in CI) and run again.');

/** The list against its base: nothing raised, and a folder brings a list only in the change that brings the folder. */
function baseProblems(list: Counts, dirs: readonly string[], points: readonly Point[]): Finding[] {
  const raised = new Set<string>(), old = new Set<string>();
  for (const p of points) for (const dir of dirs) {
    if (!p.dirs.has(dir)) { if (p.had(dir)) old.add(dir); continue; }
    for (const [file, rules] of Object.entries(list[dir] ?? {})) for (const [rule, n] of Object.entries(rules)) {
      const was = p.list[dir]?.[file]?.[rule] ?? 0;
      if (n > was) raised.add(`${file} ${rule}: ${was} -> ${n}`);
    }
  }
  return [
    ...(raised.size ? [problem('held/raised', HELD_FILE, `the held list grew in ${raised.size} place(s): ${some([...raised])}.`,
      'fix the new findings and restore the list from the trunk; it only goes down.')] : []),
    ...(old.size ? [problem('held/not-new', LOCK, `params.movedIn names ${some([...old])}, which the trunk already has.`,
      'a folder is moved in only by the change that first adds it; take it off params.movedIn and fix its findings.')] : []),
  ];
}

/** Code in a moved-in folder that no tsconfig.json of the folder covers, and a root tsconfig.json that still reads the folder. */
export function tsconfigProblems(repo: string, files: readonly string[]): Finding[] {
  const movedIn = field(field(readJsonOrNull(join(repo, LOCK)), 'params'), 'movedIn');
  if (!validMovedIn(movedIn)) return [];
  const covers = (config: string): ((file: string) => boolean) => {
    const raw = readJsonOrNull(join(repo, config)), at = posix.dirname(config), under = at === '.' ? '' : `${at}/`;
    const globs = (key: string): ((p: string) => boolean)[] => strings(field(raw, key)).flatMap((g) => {
      const p = under + posix.normalize(g).replace(/\/$/, '');
      return [globTest(p), globTest(`${p}/**`)];
    });
    const wanted = [...globs('include'), ...strings(field(raw, 'files')).map((f) => globTest(under + posix.normalize(f)))], not = globs('exclude');
    const all = field(raw, 'include') === undefined && field(raw, 'files') === undefined;
    return (f) => raw !== null && f.startsWith(under) && (all || wanted.some((t) => t(f))) && !not.some((t) => t(f));
  };
  const out: Finding[] = [], root = covers('tsconfig.json');
  for (const { dir } of movedIn) {
    const code = files.filter((f) => f.startsWith(dir) && /\.[cm]?tsx?$/.test(f));
    const own = files.filter((f) => f.startsWith(dir) && posix.basename(f) === 'tsconfig.json').map(covers);
    const bare = code.filter((f) => !own.some((t) => t(f))), read = code.filter(root);
    if (bare.length) out.push(problem('held/tsconfig', `${dir}tsconfig.json`, `no tsconfig.json inside ${dir} covers ${bare.length} file(s): ${some(bare)}.`,
      'give the folder its own tsconfig.json, or widen the include of the one it has.'));
    if (read.length) out.push(problem('held/root-tsconfig', 'tsconfig.json',
      `the root tsconfig.json still reads ${read.length} file(s) of ${dir}, which has its own.`,
      `add "${dir.slice(0, -1)}" to its exclude.`));
  }
  return out;
}

export interface HeldResult<T> {
  /** What is not held: what the tier is worked out from. */
  readonly findings: readonly T[];
  /** What is wrong with the list itself. */
  readonly problems: readonly Finding[];
  readonly held: number;
  /** `, N held and not counted` for the line that names the tier, or nothing. */
  readonly beside: string;
  /** One line per folder that holds something. */
  readonly lines: readonly string[];
}
const byFolder = <T extends AnyFinding>(findings: readonly T[], dirs: readonly string[]): Map<AnyFinding, T> => {
  const out = new Map<AnyFinding, T>(), seen = new Set<string>();
  for (const f of findings) {
    const dir = dirs.find((d) => within(f.file, d)), k = `${f.file}:${f.line}:${f.rule}`;
    if (dir === undefined || !mayHold(f.rule) || seen.has(k)) continue;
    seen.add(k);
    // The baseline counts errors per gate: here the folder is the gate, and a warning or a note counts too (doctor makes a note an error).
    out.set({ ...f, gate: dir, severity: 'error' }, f);
  }
  return out;
};
/** Take the held findings out. `sees` says which rules this run checks, `part` that it did not read the whole repo:
 *  neither may call a count lower that it did not measure. A repo without movedIn and list gets its findings back. */
export function applyHeld<T extends AnyFinding>(
  repo: string, findings: readonly T[], opts: { readonly sees?: (rule: string) => boolean; readonly part?: boolean } = {},
): HeldResult<T> {
  const raw = field(field(readJsonOrNull(join(repo, LOCK)), 'params'), 'movedIn'), path = join(repo, HELD_FILE), present = existsSync(path);
  if (raw === undefined && !present) return { findings, problems: [], held: 0, beside: '', lines: [] };
  const nothing = (p: Finding): HeldResult<T> => ({ findings, problems: [p], held: 0, beside: '', lines: [] });
  if (!validMovedIn(raw)) {
    return nothing(raw === undefined
      ? problem('held/no-folder', HELD_FILE, `${HELD_FILE} exists but ${LOCK} has no params.movedIn.`, 'name the folder there, or remove the list.')
      : problem('held/bad-folder', LOCK, `${movedInProblem(raw) ?? ''}.`, 'fix params.movedIn.'));
  }
  const dirs = raw.map((m) => m.dir), problems: Finding[] = [];
  let list: Counts;
  try { list = present ? readList(readFileSync(path, 'utf8')) : {}; } catch (error) {
    return nothing(problem('held/bad-list', HELD_FILE, `${HELD_FILE} cannot be read: ${error instanceof Error ? error.message : String(error)}.`,
      `restore it from the trunk, or write it again with ${INIT}.`));
  }
  const usable: Counts = {}, never = new Set<string>(), outside: string[] = [];
  for (const [dir, files] of Object.entries(list)) for (const [file, rules] of Object.entries(files)) {
    if (!dirs.includes(dir) || !within(file, dir) || posix.normalize(file) !== file) { outside.push(file); continue; }
    for (const [rule, n] of Object.entries(rules)) {
      if (!mayHold(rule)) never.add(rule);
      else if (opts.sees?.(rule) !== false) ((usable[dir] ??= {})[file] ??= {})[rule] = n;
    }
  }
  if (never.size) problems.push(problem('held/never', HELD_FILE, `the list names ${some([...never])}, which may never be held.`,
    'take the entry out and fix the finding.'));
  if (outside.length) problems.push(problem('held/outside', HELD_FILE, `the list names ${some(outside)}, outside its folder in params.movedIn.`,
    'take the entry out.'));
  const points = basePoints(repo);
  problems.push(...(typeof points === 'string' ? [noBase(points)] : baseProblems(list, dirs, points)));
  const mine = byFolder(findings, dirs), c = compare([...mine.keys()], usable, dirs);
  const over = new Set(c.regressions.map((f) => `${f.file}\0${f.rule}`));
  const taken = (f: T): boolean => {
    const dir = dirs.find((d) => within(f.file, d));
    return dir !== undefined && usable[dir]?.[f.file]?.[f.rule] !== undefined && !over.has(`${f.file}\0${f.rule}`);
  };
  if (c.improved && !opts.part) {
    problems.push(problem('held/lower', HELD_FILE, `${c.improved} held count(s) are higher than what is left: good, some were fixed.`,
      `run ${LOWER} and commit ${HELD_FILE}.`));
  }
  const lines: string[] = [];
  let held = 0;
  for (const dir of dirs) {
    const n = [...mine.values()].filter((f) => within(f.file, dir) && taken(f)).length;
    held += n;
    if (n) lines.push(`held: ${n} old finding(s) in ${dir}, on ${HELD_FILE}, which only goes down`);
  }
  return { findings: findings.filter((f) => !taken(f)), problems, held, beside: held ? `, ${held} held and not counted` : '', lines };
}

/** `siso-kit.ts held <dir> --init|--lower`. `raw` runs doctor without the list. Exit 0 written, 1 refused, 2 usage. */
export async function heldMain(repo: string, mode: string | undefined, raw: () => Promise<readonly Finding[]>): Promise<number> {
  const say = (line: string): void => { process.stdout.write(`held: ${line}\n`); };
  if (mode !== '--init' && mode !== '--lower') { process.stderr.write('usage: siso-kit.ts held <dir> --init|--lower\n'); return 2; }
  const movedIn = field(field(readJsonOrNull(join(repo, LOCK)), 'params'), 'movedIn');
  if (!validMovedIn(movedIn)) { say(`refused: ${movedInProblem(movedIn) ?? ''}`); return 1; }
  const folders = movedIn.map((m) => m.dir), points = basePoints(repo);
  if (typeof points === 'string') { say(`refused: ${noBase(points).message} ${noBase(points).fix}`); return 1; }
  const dirs = mode === '--init' ? folders.filter((dir) => points.every((p) => !p.dirs.has(dir) && !p.had(dir))) : folders;
  if (dirs.length === 0) { say(`refused: the trunk already has ${folders.join(', ')}; the list only goes down (${LOWER})`); return 1; }
  const all = await raw();
  const failed = all.filter((f) => f.rule.startsWith('tool/'));
  if (failed.length) { say(`refused: a check did not run, so its count is unknown: ${some(failed.map((f) => f.message))}`); return 1; }
  const mine = byFolder(all, dirs), w = writeBaseline(join(repo, HELD_FILE), [...mine.keys()], dirs, mode === '--init' ? 'init' : 'shrink');
  if (!w.written) { say(`refused, these are new and need fixing first: ${some(w.refused)}`); return 1; }
  say(`${mine.size} finding(s) held in ${dirs.join(', ')} (${HELD_FILE})`);
  const left = new Map<string, number>();
  for (const f of all) if (dirs.some((d) => within(f.file, d)) && !mayHold(f.rule)) left.set(f.rule, (left.get(f.rule) ?? 0) + 1);
  if (left.size) say(`never held, fix these: ${[...left].toSorted(([a], [b]) => (a < b ? -1 : 1)).map(([rule, n]) => `${rule} ${n}`).join(', ')}`);
  return 0;
}
