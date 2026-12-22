// An old bug's row in SCARS.json can carry the bug itself, as one exact edit:
//   "plant": { "file": "src/pay.ts", "search": "if (paid) return;", "replace": "" }
// replantScars puts each one back in a throwaway copy of the repo and runs the row's guard there. A guard that stays green
// with its own bug back in guards nothing, however long it has been green. The repo itself is never written.
// unplantedNews holds the line from here on: a new row needs a plant, and no row may lose the one it has.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isRecord, parseJson } from '../contract/contract.api.ts';

export interface Plant { readonly file: string; readonly search: string; readonly replace: string }
export interface PlantedScar {
  readonly key: string; readonly title: string; readonly guard: string; readonly plant: Plant | null; readonly problem: string | null;
}
export interface ReplantRow { readonly scar: string; readonly guard: string; readonly status: 'caught' | 'missed' | 'broken'; readonly detail: string }
export interface ReplantReport {
  readonly schema: 'siso.scar-replant/1'; readonly scars: number; readonly planted: number; readonly ran: number; readonly caught: number;
  readonly unplanted: readonly string[]; readonly ok: boolean; readonly rows: readonly ReplantRow[];
}

const RUNNER = fileURLToPath(new URL('../truth/bin/siso-ach-mutate.ts', import.meta.url));
export const LEDGER = 'SCARS.json';
const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

function plantOf(raw: unknown): Plant | string {
  if (!isRecord(raw)) return 'plant is not { file, search, replace }';
  const { file, search, replace } = raw;
  if (typeof file !== 'string' || typeof search !== 'string' || typeof replace !== 'string' || file === '' || search === '') {
    return 'plant needs file, search and replace';
  }
  if (/\.(?:test|spec)\.[cm]?[jt]sx?$/.test(file)) return `plant edits a test (${file}); it must edit the code the bug lived in`;
  return { file, search, replace };
}

/** Every row of one ledger. A row's name is `<ledger>#<id>` when there are several ledgers, as ids repeat between them. */
export function readPlants(source: string, ledger = LEDGER): readonly PlantedScar[] {
  const raw: unknown = parseJson(source);
  if (!isRecord(raw) || !Array.isArray(raw['scars'])) throw new Error(`${ledger} has no scars array`);
  return raw['scars'].map((item: unknown, i): PlantedScar => {
    const row = isRecord(item) ? item : {}, id = text(row['id']), guard = text(row['machineGuard']);
    const key = `${ledger === LEDGER ? '' : `${ledger}#`}${id === '' ? `scars[${String(i)}]` : id}`;
    const title = text(row['title']) || text(row['symptom']) || key;
    if (row['plant'] === undefined) return { key, title, guard, plant: null, problem: null };
    const plant = plantOf(row['plant']);
    if (typeof plant === 'string') return { key, title, guard, plant: null, problem: plant };
    const isTest = /\.test\.[cm]?[jt]sx?$/.test(guard) && !/[\s'"$`;&|<>\\]/.test(guard);
    return { key, title, guard, plant, problem: isTest ? null : `machineGuard ${guard || '(none)'} is not a test, so nothing can go red` };
  });
}

export const readLedgers = (repo: string, ledgers: readonly string[]): readonly PlantedScar[] =>
  ledgers.flatMap((l) => readPlants(readFileSync(join(repo, l), 'utf8'), l));

const git = (repo: string, args: readonly string[]): string | null => {
  const r = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return r.status === 0 ? r.stdout : null;
};

/** The newest v* tag behind this commit. */
export function lastRelease(repo: string): string {
  const tag = git(repo, ['describe', '--tags', '--abbrev=0', '--match', 'v[0-9]*', 'HEAD'])?.trim();
  if (tag === undefined || tag === '') throw new Error('no v* tag behind this commit: name a base');
  return tag;
}

/** What this change adds to the debt: a new row with no plant, or a row that lost its plant. An unreadable base is an error. */
export function unplantedNews(repo: string, base: string, ledgers: readonly string[]): readonly string[] {
  if (git(repo, ['rev-parse', '--verify', '--quiet', `${base}^{commit}`]) === null) throw new Error(`base ${base} is not a commit here`);
  return ledgers.flatMap((ledger) => {
    const before = git(repo, ['show', `${base}:${ledger}`]);
    const old = new Map((before === null ? [] : readPlants(before, ledger)).map((s) => [s.key, s]));
    return readPlants(readFileSync(join(repo, ledger), 'utf8'), ledger).filter((s) => s.plant === null && s.problem === null).flatMap((s) => {
      const was = old.get(s.key);
      if (was === undefined) return [`${s.key} is new and has no plant. Fix: add "plant": { file, search, replace } that puts the bug back`];
      return was.plant === null ? [] : [`${s.key} lost its plant. Fix: aim it at the line that holds the bug shut now`];
    });
  });
}

/** The rows a change can have broken directly: the row itself, the planted file or the guard differs from the base. */
export function touchedSince(repo: string, base: string, scars: readonly PlantedScar[], ledgers: readonly string[]): readonly PlantedScar[] {
  const names = git(repo, ['diff', '--name-only', '-z', base]);
  if (names === null) throw new Error(`cannot compare with ${base}`);
  const changed = new Set(names.split('\0'));
  const old = new Map(ledgers.flatMap((l) => {
    const before = git(repo, ['show', `${base}:${l}`]);
    return before === null ? [] : readPlants(before, l).map((s): [string, string] => [s.key, JSON.stringify(s)]);
  }));
  const near = (s: PlantedScar): boolean => s.plant !== null && (changed.has(s.plant.file) || changed.has(s.guard) || old.get(s.key) !== JSON.stringify(s));
  return scars.filter((s) => s.problem !== null || near(s));
}

interface Verdict { readonly status: string; readonly reason: string }
function verdictsOf(file: string): ReadonlyMap<string, Verdict> {
  const raw: unknown = existsSync(file) ? parseJson(readFileSync(file, 'utf8')) : null;
  const list = isRecord(raw) && Array.isArray(raw['mutants']) ? raw['mutants'].filter(isRecord) : [];
  return new Map(list.map((m) => [text(m['id']), { status: text(m['status']), reason: text(m['reason']) }]));
}

export interface ReplantOptions { readonly jobs?: number; readonly timeoutSec?: number }
/** Put each planted bug back and run its guard. Only a guard that fails on an assertion has caught it. */
export function replantScars(repoRoot: string, scars: readonly PlantedScar[], total: readonly PlantedScar[] = scars, opts: ReplantOptions = {}): ReplantReport {
  const repo = resolve(repoRoot), planted = scars.filter((s) => s.plant !== null && s.problem === null);
  const dir = mkdtempSync(join(tmpdir(), 'siso-replant-'));
  let verdicts: ReadonlyMap<string, Verdict> = new Map(), why = 'the runner gave no verdict';
  try {
    if (planted.length > 0) {
      const inv = join(dir, 'invariants.json'), mut = join(dir, 'mutants.json'), out = join(dir, 'out.json');
      writeFileSync(inv, JSON.stringify({ invariants: planted.map((s) => ({ id: s.key, statement: s.title })) }));
      writeFileSync(mut, JSON.stringify({ mutants: planted.map((s) => ({ id: s.key, invariant: s.key, ...s.plant, test: `node --test ${s.guard}` })) }));
      const r = spawnSync(process.execPath, [RUNNER, '--repo', repo, '--invariants', inv, '--mutants', mut, '--out', out, '--no-cache',
        '--timeout', String(opts.timeoutSec ?? 180), ...(opts.jobs === undefined ? [] : ['--jobs', String(opts.jobs)])],
      { cwd: repo, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
      verdicts = verdictsOf(out);
      if (r.stderr.trim() !== '') why = r.stderr.trim().slice(-400);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
  const rows = scars.filter((s) => s.plant !== null || s.problem !== null).map((s): ReplantRow => {
    const v = verdicts.get(s.key), base = { scar: s.key, guard: s.guard };
    if (s.problem !== null) return { ...base, status: 'broken', detail: s.problem };
    if (v?.status === 'KILLED') return { ...base, status: 'caught', detail: `red with the bug back: ${s.title}` };
    if (v?.status === 'SURVIVED') return { ...base, status: 'missed', detail: `stayed green with its own bug back: ${s.title}` };
    return { ...base, status: 'broken', detail: v?.reason ?? why };
  });
  const caught = rows.filter((r) => r.status === 'caught').length;
  return { schema: 'siso.scar-replant/1', scars: total.length, planted: total.filter((s) => s.plant !== null).length, ran: rows.length, caught,
    unplanted: total.filter((s) => s.plant === null && s.problem === null).map((s) => s.key), ok: caught === rows.length, rows };
}
