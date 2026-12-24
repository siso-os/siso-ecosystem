// An old bug's row in SCARS.json can carry the bug itself, as one exact edit:
//   "plant": { "file": "src/pay.ts", "search": "if (paid) return;", "replace": "" }
// replantScars puts each one back in a throwaway copy of the repo and runs the row's guard there. A guard that stays green
// with its own bug back in guards nothing, however long it has been green. Every run is in a copy (node_modules is linked).
// unplantedNews holds the line from here on: a new row needs a plant, and no row may lose the one it has. A row whose bug can
// no longer happen goes to "retired": { "<id>": "<why>" } in its ledger.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isRecord, parseJson } from '../contract/contract.api.ts';
import { makeGraph } from '../testloop/index.ts';
import { MIN_RETIRE_WHY, ON_ASSERTION } from '../truth/index.ts';
import { askInOne, settled } from './in-one.ts';
import type { Ask } from './in-one.ts';
import { containedGuard, SCAR_GUARD_ENV } from './repo-vaccines.ts';
import type { GuardCounts } from './repo-vaccines.ts';

export interface Plant { readonly file: string; readonly search: string; readonly replace: string }
export interface PlantedScar {
  readonly key: string; readonly title: string; readonly guard: string; readonly plant: Plant | null; readonly problem: string | null;
}
export interface ReplantRow { readonly scar: string; readonly guard: string; readonly status: 'caught' | 'missed' | 'broken'; readonly detail: string }
export interface ReplantReport {
  readonly schema: 'siso.scar-replant/1'; readonly scars: number; readonly planted: number; readonly ran: number; readonly caught: number;
  readonly unplanted: readonly string[]; readonly ok: boolean; readonly rows: readonly ReplantRow[];
  /** What each guard answered without a bug, when it was green. */
  readonly clean: Readonly<Record<string, GuardCounts>>;
}

const RUNNER = fileURLToPath(new URL('../truth/bin/siso-ach-mutate.ts', import.meta.url));
export const LEDGER = 'SCARS.json';
const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

/** A path written the one way git and the runner both write it, so a later comparison cannot miss it. */
const plainPath = (p: string): boolean => p !== '' && posix.normalize(p) === p
  && !/^[-/]|[\s'"$`;&|<>\\*?[\]{}()!~#]|^[A-Za-z]:|^\.\.?(?:\/|$)/.test(p);
const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/i;

function plantOf(raw: unknown): Plant | string {
  if (!isRecord(raw)) return 'plant is not { file, search, replace }';
  const { file, search, replace } = raw;
  if (typeof file !== 'string' || typeof search !== 'string' || typeof replace !== 'string' || file === '' || search === '') {
    return 'plant needs file, search and replace';
  }
  if (!plainPath(file)) return `plant file ${file} must be a plain path inside the repo, like src/pay.ts`;
  if (TEST_FILE.test(file)) return `plant edits a test (${file}); it must edit the code the bug lived in`;
  return { file, search, replace };
}

/** Every row of one ledger. A row's name is `<ledger>#<id>` when there are several ledgers, as ids repeat between them. */
export function readPlants(source: string, ledger = LEDGER): readonly PlantedScar[] {
  const raw: unknown = parseJson(source);
  if (!isRecord(raw) || !Array.isArray(raw['scars'])) throw new Error(`${ledger} has no scars array`);
  const seen = new Set<string>();
  return raw['scars'].map((item: unknown, i): PlantedScar => {
    const row = isRecord(item) ? item : {}, id = text(row['id']), guard = text(row['machineGuard']);
    const key = `${ledger === LEDGER ? '' : `${ledger}#`}${id === '' ? `scars[${String(i)}]` : id}`;
    const title = text(row['title']) || text(row['symptom']) || key;
    if (seen.has(key)) return { key, title, guard, plant: null, problem: `the id ${id} is used twice in ${ledger}` };
    seen.add(key);
    if (row['plant'] === undefined) return { key, title, guard, plant: null, problem: null };
    const plant = plantOf(row['plant']);
    if (typeof plant === 'string') return { key, title, guard, plant: null, problem: plant };
    const isTest = /\.test\.[cm]?[jt]sx?$/.test(guard) && plainPath(guard);
    const problem = isTest ? null : `machineGuard ${guard || '(none)'} is not a test (a plain path like src/pay.test.ts), so nothing can go red`;
    return { key, title, guard, plant, problem };
  });
}

export const readLedgers = (repo: string, ledgers: readonly string[]): readonly PlantedScar[] =>
  ledgers.flatMap((l) => readPlants(readFileSync(join(repo, l), 'utf8'), l));

/** The rows `--only` asks for. An id is enough: it means every row that has it, whichever ledger that row is in. */
export const askedFor = (rows: readonly PlantedScar[], names: readonly string[]): readonly PlantedScar[] => {
  const is = (row: PlantedScar, name: string): boolean => row.key === name || row.key.endsWith(`#${name}`);
  const unknown = names.find((name) => !rows.some((row) => is(row, name)));
  if (unknown !== undefined) throw new Error(`--only ${unknown}: no such row`);
  return rows.filter((row) => names.some((name) => is(row, name)));
};

const git = (repo: string, args: readonly string[]): string | null => {
  const r = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return r.status === 0 ? r.stdout : null;
};
/** Runs siso-ach-mutate in the repo and gives what it said on its error output; the verdicts are in the file it was told to write. */
const judge = (repo: string, args: readonly string[]): string => spawnSync(process.execPath, [RUNNER, ...args],
  { cwd: repo, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, env: { ...process.env, [SCAR_GUARD_ENV]: '1' } }).stderr;
/** The three programs this starts. A test may answer for them instead. */
export interface Programs { readonly git: typeof git; readonly judge: typeof judge; readonly inOne: typeof askInOne }
const REAL: Programs = { git, judge, inOne: askInOne };

/** The newest v* tag behind this commit. */
export function lastRelease(repo: string, by: Programs = REAL): string {
  const tag = by.git(repo, ['describe', '--tags', '--abbrev=0', '--match', 'v[0-9]*', 'HEAD'])?.trim();
  if (tag === undefined || tag === '') throw new Error('no v* tag behind this commit: name a base');
  return tag;
}

/** The ids a ledger has retired, each with a reason worth reading. */
function retiredIn(source: string, ledger: string): ReadonlySet<string> {
  const raw: unknown = parseJson(source), list = isRecord(raw) && isRecord(raw['retired']) ? Object.entries(raw['retired']) : [];
  return new Set(list.filter(([, why]) => text(why).length >= MIN_RETIRE_WHY).map(([id]) => `${ledger === LEDGER ? '' : `${ledger}#`}${id}`));
}

/** A ledger's rows as they stood at `base`. None when it was not there, or could not be read: the change that mends it must pass. */
function rowsAt(repo: string, base: string, ledger: string, by: Programs): readonly PlantedScar[] {
  const before = by.git(repo, ['show', `${base}:./${ledger}`]);
  try { return before === null ? [] : readPlants(before, ledger); } catch { return []; }
}

export const PUT_BACK = 'put the row back, or add its id to "retired" with why the bug cannot happen again';
/** The rows that carried their bug at `base` and went without a word. A ledger that is not there any more lost every one. */
export function goneSince(repo: string, base: string, ledger = LEDGER, by: Programs = REAL): readonly string[] {
  const at = join(repo, ledger), source = existsSync(at) ? readFileSync(at, 'utf8') : '{"scars":[]}';
  const here = new Set(readPlants(source, ledger).map((s) => s.key)), retired = retiredIn(source, ledger);
  return rowsAt(repo, base, ledger, by).filter((s) => s.plant !== null && !here.has(s.key) && !retired.has(s.key)).map((s) => s.key);
}

/** What this change adds to the debt: a new row with no usable plant, or a row that lost its plant or went without a word. */
export function unplantedNews(repo: string, base: string, ledgers: readonly string[], by: Programs = REAL): readonly string[] {
  if (by.git(repo, ['rev-parse', '--verify', '--quiet', `${base}^{commit}`]) === null) throw new Error(`base ${base} is not a commit here`);
  return ledgers.flatMap((ledger) => {
    const old = new Map(rowsAt(repo, base, ledger, by).map((s) => [s.key, s]));
    const gone = goneSince(repo, base, ledger, by).map((key) => `${key} is gone. Fix: ${PUT_BACK}`);
    return [...gone, ...readPlants(readFileSync(join(repo, ledger), 'utf8'), ledger).filter((s) => s.plant === null).flatMap((s) => {
      const was = old.get(s.key);
      if (was === undefined || s.problem !== null) {
        return [`${s.key}: ${s.problem ?? 'new, with no plant'}. Fix: add "plant": { file, search, replace } that puts the bug back`];
      }
      return was.plant === null ? [] : [`${s.key} lost its plant. Fix: aim it at the line that holds the bug shut now`];
    })];
  });
}

/** The rows a change can have reached: the row itself, the planted file, or any file the guard loads differs from the base. What
 *  only a program the guard starts would load is not followed: a run of every row is what covers that. `direct` leaves out what the
 *  guard loads, for a repo whose guards each load most of it. */
export function touchedSince(
  repo: string, base: string, scars: readonly PlantedScar[], ledgers: readonly string[], direct = false, by: Programs = REAL,
): readonly PlantedScar[] {
  const names = by.git(repo, ['diff', '--name-only', '--relative', '-z', base]), added = by.git(repo, ['ls-files', '--others', '--exclude-standard', '-z']);
  if (names === null || added === null) throw new Error(`cannot compare with ${base}`);
  const changed = new Set([...names.split('\0'), ...added.split('\0')]);
  const old = new Map(ledgers.flatMap((l) => rowsAt(repo, base, l, by)).map((s) => [s.key, JSON.stringify(s)]));
  const graph = direct ? null : makeGraph(repo);
  /** The guard loads a changed file, or one that cannot be followed, which may be. */
  const loads = (guard: string): boolean => {
    const c = graph?.closure(guard);
    return c !== undefined && (c.unresolved.length > 0 || c.files.some((f) => changed.has(f)));
  };
  const near = (s: PlantedScar): boolean => s.plant !== null
    && (changed.has(s.plant.file) || changed.has(s.guard) || old.get(s.key) !== JSON.stringify(s) || loads(s.guard));
  return scars.filter((s) => s.problem !== null || near(s));
}

interface Verdict { readonly status: string; readonly reason: string }
const readOut = (file: string): unknown => (existsSync(file) ? parseJson(readFileSync(file, 'utf8')) : null);
function verdictsOf(raw: unknown): ReadonlyMap<string, Verdict> {
  const list = isRecord(raw) && Array.isArray(raw['mutants']) ? raw['mutants'].filter(isRecord) : [];
  return new Map(list.map((m) => [text(m['id']), { status: text(m['status']), reason: text(m['reason']) }]));
}

const guardRun = (guard: string): string => `node --test ${guard}`;
/** The guards the runner itself found green before it put a bug back: every test passed and none was skipped. */
function cleanOf(raw: unknown, guards: readonly string[]): readonly (readonly [string, GuardCounts])[] {
  const runs = isRecord(raw) && isRecord(raw['clean']) && Array.isArray(raw['clean']['runs']) ? raw['clean']['runs'].filter(isRecord) : [];
  return guards.flatMap((guard) => {
    const r = runs.find((x) => x['test'] === guardRun(guard)), tests = r?.['tests'];
    return r?.['harnessOk'] === true && typeof tests === 'number'
      ? [[guard, { tests, pass: tests, fail: 0, skipped: 0, todo: 0, cancelled: 0, fileFailed: false }] as const] : [];
  });
}

/** Why a row cannot be tried on this disk, told without running anything: its shape, a link out of the repo or to a test, or a line
 *  that has moved or is there twice. null when it can. */
export function unfit(root: string, s: PlantedScar): string | null {
  if (s.plant === null || s.problem !== null) return s.problem;
  const { file, search } = s.plant, at = containedGuard(root, file);
  if (at === null) return `plant file ${file} is not a file in this repo`;
  if (containedGuard(root, s.guard) === null) return `machineGuard ${s.guard} is not a file in this repo`;
  if (TEST_FILE.test(relative(root, at).split(sep).join('/'))) return `plant file ${file} leads to a test`;
  const times = readFileSync(at, 'utf8').split(search).length - 1;
  return times === 1 ? null : `the line it takes out is in ${file} ${String(times)} times, not once`;
}

export interface ReplantOptions { readonly jobs?: number; readonly timeoutSec?: number; readonly by?: Partial<Programs>;
  /** Guards to run without a bug as well, for whoever asks whether each is green. */
  readonly guards?: readonly string[] }
/** Put each planted bug back and run its guard. Only a guard that fails on an assertion has caught it. */
export function replantScars(repoRoot: string, asked: readonly PlantedScar[], total: readonly PlantedScar[] = asked, opts: ReplantOptions = {}): ReplantReport {
  if (process.env[SCAR_GUARD_ENV] === '1') throw new Error('a guard started this: a guard that puts old bugs back would never end');
  const repo = realpathSync(resolve(repoRoot));
  const scars = asked.map((s) => ({ ...s, problem: unfit(repo, s) }));
  const planted = scars.filter((s) => s.plant !== null && s.problem === null);
  const by = { ...REAL, ...opts.by }, timeoutSec = opts.timeoutSec ?? 180;
  const guards = [...new Set([...opts.guards ?? [], ...planted.map((s) => s.guard)])].filter((g) => containedGuard(repo, g) !== null);
  const asks: readonly Ask[] = [...guards.map((guard) => ({ id: `as it is: ${guard}`, guard })),
    ...planted.map(({ key, guard, plant }) => ({ id: key, guard, ...(plant === null ? {} : { plant }) }))];
  const { clean, caught: seen } = settled(asks, asks.length === 0 ? [] : by.inOne(repo, asks, timeoutSec * 1000, opts.jobs));
  // One process says only what was noticed. The rest is asked again with a process and a changed file for each: a guard that starts a
  // program, or reads the file, sees the bug only there.
  const left = planted.filter((s) => !seen.has(s.key)), green = new Map(clean);
  const dir = mkdtempSync(join(tmpdir(), 'siso-replant-'));
  let verdicts: ReadonlyMap<string, Verdict> = new Map(), why = 'the runner gave no verdict';
  try {
    if (left.length > 0) {
      const inv = join(dir, 'invariants.json'), mut = join(dir, 'mutants.json'), out = join(dir, 'out.json');
      writeFileSync(inv, JSON.stringify({ invariants: left.map((s) => ({ id: s.key, statement: s.title })) }));
      writeFileSync(mut, JSON.stringify({ mutants: left.map((s) => ({ id: s.key, invariant: s.key, ...s.plant, test: guardRun(s.guard) })) }));
      const said = by.judge(repo, ['--repo', repo, '--invariants', inv, '--mutants', mut, '--out', out,
        '--only', left.map((s) => s.key).join(','), // named, so it also says what each guard answered without a bug
        '--no-cache', '--with-parent', String(process.pid), '--mode', 'clone', '--timeout', String(timeoutSec),
        ...(opts.jobs === undefined ? [] : ['--jobs', String(opts.jobs)])]);
      const raw = readOut(out);
      verdicts = verdictsOf(raw);
      for (const [guard, counts] of cleanOf(raw, left.map((s) => s.guard))) green.set(guard, counts);
      if (said.trim() !== '') why = said.trim().slice(-400);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
  const rows = scars.filter((s) => s.plant !== null || s.problem !== null).map((s): ReplantRow => {
    const v = verdicts.get(s.key), base = { scar: s.key, guard: s.guard };
    if (s.problem !== null) return { ...base, status: 'broken', detail: s.problem };
    const noticed = seen.has(s.key) || (v?.status === 'KILLED' && v.reason === ON_ASSERTION);
    if (noticed) return { ...base, status: 'caught', detail: `red with the bug back: ${s.title}` };
    if (v?.status === 'SURVIVED') return { ...base, status: 'missed', detail: `stayed green with its own bug back: ${s.title}` };
    return { ...base, status: 'broken', detail: v?.reason ?? why };
  });
  const caught = rows.filter((r) => r.status === 'caught').length;
  return { schema: 'siso.scar-replant/1', scars: total.length, planted: total.filter((s) => s.plant !== null).length, ran: rows.length, caught,
    unplanted: total.filter((s) => s.plant === null && s.problem === null).map((s) => s.key), ok: caught === rows.length, rows,
    clean: Object.fromEntries(green) };
}
