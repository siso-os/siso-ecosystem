// Repository Scar Vaccine Loader: compiles SCARS.json + built-in structural repo invariants into
// executable, self-testing ScarVaccine suites so `siso vaccines` runs real checks and fails on 0 vaccines.
// runScarGuardTests executes every `.test.ts` machineGuard, so a guard that exists but fails, skips or registers
// nothing is red, not merely present.
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { isRecord, mapBounded, parseJson } from '../../contract/contract.api.ts';
import { runMark, verdictFile } from './bin/scar-guard-harness.ts';
import { runVaccineSuite } from './vaccine.ts';
import type { ScarVaccine, VaccineSuiteReport } from './vaccine.ts';

export interface RepoVaccineState {
  readonly scarCount: number;
  /** SCARS.json entries (or the file itself) that could not be read as { id, title, machineGuard }. */
  readonly malformedScars: number;
  readonly guardBytes: Readonly<Record<string, number>>;
  readonly statusBytes: number | null;
  readonly statusHowToUpdate: string | null;
  /** True for the Bedrock repository itself; false for consumer repos that do not own BEDROCK-STATUS.json. */
  readonly isBedrockRepo?: boolean;
}

interface ScarEntry {
  readonly id: string;
  readonly title: string;
  readonly machineGuard: string;
}

interface ScarsFile { readonly entries: readonly ScarEntry[]; readonly errors: readonly string[] }

const nonEmpty = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '';

/** Every SCARS.json entry, strictly: an entry without a non-empty string id, title and machineGuard is an error, not skipped. */
function parseScarsFile(repoRoot: string): ScarsFile {
  const path = join(repoRoot, 'SCARS.json');
  if (!existsSync(path)) return { entries: [], errors: [] };
  let raw: unknown;
  try { raw = parseJson(readFileSync(path, 'utf8')); } catch { return { entries: [], errors: ['SCARS.json is not valid JSON'] }; }
  if (!isRecord(raw) || raw['schema'] !== 'siso.scars/1' || !Array.isArray(raw['scars'])) {
    return { entries: [], errors: ['SCARS.json is not { "schema": "siso.scars/1", "scars": [...] }'] };
  }
  const entries: ScarEntry[] = [], errors: string[] = [];
  for (let idx = 0; idx < raw['scars'].length; idx++) {
    const item: unknown = raw['scars'][idx], row = isRecord(item) ? item : {};
    const missing = (['id', 'title', 'machineGuard'] as const).filter((k) => !nonEmpty(row[k]));
    const { id, title, machineGuard } = row;
    const label = `scars[${String(idx)}]${nonEmpty(id) ? ` (${id})` : ''}`;
    if (!nonEmpty(id) || !nonEmpty(title) || !nonEmpty(machineGuard)) errors.push(`${label} lacks ${missing.join(', ')}`);
    else if (machineGuard !== machineGuard.trim() || /\p{Cc}/u.test(machineGuard)) {
      errors.push(`${label} has invalid machineGuard whitespace or control characters`);
    } else entries.push({ id, title, machineGuard });
  }
  return { entries, errors };
}

export function scanRepoVaccineState(repoRoot: string, guardPaths: readonly string[], scarCount: number, malformedScars = 0): RepoVaccineState {
  const root = resolve(repoRoot);
  const guardBytes: Record<string, number> = {};
  for (const rel of guardPaths) {
    const abs = join(root, rel);
    guardBytes[rel] = existsSync(abs) && statSync(abs).isFile() ? statSync(abs).size : 0;
  }
  const statusPath = join(root, 'BEDROCK-STATUS.json');
  let statusBytes: number | null = null;
  let statusHowToUpdate: string | null = null;
  if (existsSync(statusPath) && statSync(statusPath).isFile()) {
    const rawText = readFileSync(statusPath, 'utf8');
    statusBytes = Buffer.byteLength(rawText, 'utf8');
    try {
      const parsed = parseJson(rawText);
      if (isRecord(parsed) && typeof parsed['howToUpdate'] === 'string') statusHowToUpdate = parsed['howToUpdate'];
    } catch {
      statusHowToUpdate = null;
    }
  }
  const sisoEntry = join(root, 'bin', 'siso.ts');
  const isBedrockRepo = existsSync(sisoEntry) && statSync(sisoEntry).isFile() && !existsSync(join(root, 'bedrock.pin'));
  return { scarCount, malformedScars, guardBytes, statusBytes, statusHowToUpdate, isBedrockRepo };
}

/** Build real, self-tested ScarVaccines from the repo's SCARS.json registry plus built-in repo invariants. */
export function loadRepoVaccines(repoRoot: string): {
  readonly vaccines: readonly ScarVaccine<RepoVaccineState>[];
  readonly guardPaths: readonly string[];
  readonly scarCount: number;
  readonly malformedScars: number;
} {
  const root = resolve(repoRoot);
  const { entries: scars, errors } = parseScarsFile(root);
  if (scars.length === 0 && errors.length === 0) return { vaccines: [], guardPaths: [], scarCount: 0, malformedScars: 0 };

  const guardPaths = scars.map((s) => s.machineGuard);
  const fixture = (guard: string, bytes: number): RepoVaccineState =>
    ({ scarCount: scars.length, malformedScars: 0, guardBytes: { [guard]: bytes }, statusBytes: 240, statusHowToUpdate: 'node bin/siso.ts route <task>' });
  const scarVaccines: ScarVaccine<RepoVaccineState>[] = scars.map((s) => ({
    id: `VAC-${s.id}`,
    scarOrigin: s.id,
    invariant: `${s.machineGuard} enforces ${s.title}`,
    brokenFixture: fixture(s.machineGuard, 0),
    fixedFixture: fixture(s.machineGuard, 256),
    check: (state) => {
      const bytes = state.guardBytes[s.machineGuard] ?? 0;
      return bytes > 0 ? { ok: true } : { ok: false, detail: `missing or empty machineGuard ${s.machineGuard}` };
    },
  }));

  const builtinVaccines: ScarVaccine<RepoVaccineState>[] = [
    {
      id: 'VAC-SCARS-ENTRIES-VALID',
      scarOrigin: 'R-W4',
      invariant: 'every SCARS.json entry names a non-empty id, title and machineGuard',
      brokenFixture: { scarCount: 1, malformedScars: 1, guardBytes: {}, statusBytes: 240, statusHowToUpdate: 'node bin/siso.ts route <task>' },
      fixedFixture: { scarCount: 1, malformedScars: 0, guardBytes: {}, statusBytes: 240, statusHowToUpdate: 'node bin/siso.ts route <task>' },
      check: (state) => (state.malformedScars === 0 ? { ok: true } : { ok: false, detail: `${String(state.malformedScars)} malformed SCARS.json entries` }),
    },
    {
      id: 'VAC-SCARS-REGISTRY-NONEMPTY',
      scarOrigin: 'FORENSIC-1',
      invariant: 'SCARS.json must declare >= 1 machine-guarded scar',
      brokenFixture: { scarCount: 0, malformedScars: 0, guardBytes: {}, statusBytes: 240, statusHowToUpdate: 'node bin/siso.ts route <task>' },
      fixedFixture: { scarCount: 1, malformedScars: 0, guardBytes: {}, statusBytes: 240, statusHowToUpdate: 'node bin/siso.ts route <task>' },
      check: (state) => (state.scarCount > 0 ? { ok: true } : { ok: false, detail: 'SCARS.json contains 0 scars' }),
    },
    {
      id: 'VAC-STATUS-ROUTE-VALID',
      scarOrigin: 'FORENSIC-1',
      invariant: 'BEDROCK-STATUS.json <= 400 bytes with valid route verb',
      brokenFixture: {
        scarCount: 1, malformedScars: 0, guardBytes: {}, statusBytes: 512,
        statusHowToUpdate: 'node bin/siso.ts ctx <task>', isBedrockRepo: true,
      },
      fixedFixture: {
        scarCount: 1, malformedScars: 0, guardBytes: {}, statusBytes: 240,
        statusHowToUpdate: 'node bin/siso.ts route <task>', isBedrockRepo: true,
      },
      check: (state) => {
        if (state.statusBytes === null) {
          return state.isBedrockRepo === false
            ? { ok: true, detail: 'not bedrock repo' }
            : { ok: false, detail: 'BEDROCK-STATUS.json missing' };
        }
        if (state.statusBytes > 400) return { ok: false, detail: `BEDROCK-STATUS.json is ${state.statusBytes}B > 400B` };
        if (state.statusHowToUpdate !== 'node bin/siso.ts route <task>') {
          return { ok: false, detail: `BEDROCK-STATUS.json howToUpdate="${state.statusHowToUpdate ?? ''}" is stale` };
        }
        return { ok: true };
      },
    },
  ];

  return { vaccines: [...scarVaccines, ...builtinVaccines], guardPaths, scarCount: scars.length, malformedScars: errors.length };
}

/** Load and execute all repo scar vaccines against `repoRoot`; fails closed if 0 vaccines load. */
export function runRepoVaccines(repoRoot: string): VaccineSuiteReport {
  const { vaccines, guardPaths, scarCount, malformedScars } = loadRepoVaccines(repoRoot);
  const state = scanRepoVaccineState(repoRoot, guardPaths, scarCount, malformedScars);
  return runVaccineSuite(vaccines, state);
}

/** Set in each guard's environment: a guard that re-enters runScarGuardTests is refused, never recursed. */
export const SCAR_GUARD_ENV = 'SISO_SCAR_GUARD_RUN';
const HARNESS = new URL('./bin/scar-guard-harness.ts', import.meta.url).href;
/** Node's arguments for one guard: its file is started itself (`node --test` would start a second node to do that), its report goes to
 *  stdout for the runner that puts old bugs back, its verdict to a file. Every run of a guard has these, so that one can answer for another. */
export const guardArgs = (timeoutMs = 120_000): readonly string[] => [`--test-timeout=${String(timeoutMs)}`, '--test-reporter=tap',
  '--test-reporter-destination=stdout', `--test-reporter=${HARNESS}`, '--test-reporter-destination=stderr'];
export function guardEnv(base: NodeJS.ProcessEnv, verdicts: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base, TZ: 'UTC', [SCAR_GUARD_ENV]: '1', SISO_SCAR_VERDICTS: verdicts };
  delete env['NODE_TEST_CONTEXT'];
  return env;
}

/** What node:test's own events counted for one guard (scar-guard-harness.ts), never parsed from the guard's output. */
export interface GuardCounts {
  readonly tests: number; readonly pass: number; readonly fail: number;
  readonly skipped: number; readonly todo: number; readonly cancelled: number;
  /** A suite, file or runner failed outside the individual test counts. */
  readonly fileFailed: boolean;
}

export interface ScarGuardRow {
  readonly guard: string;
  readonly scars: readonly string[];
  readonly ok: boolean;
  readonly counts: GuardCounts | null;
  readonly detail: string;
}

export interface ScarGuardReport {
  readonly schema: 'siso.scar-guards/1';
  /** Distinct `.test.ts` machineGuards SCARS.json names, plus one row per malformed entry. */
  readonly guards: number;
  /** Guards that registered at least one real test (a missing, crashed, empty or refused guard executed nothing). */
  readonly executed: number;
  readonly ok: boolean;
  readonly rows: readonly ScarGuardRow[];
}

/** A guard passes only when >= 1 real test registered and every one passed: none failed, skipped, todo or cancelled. */
export function judgeGuardRun(exit: number | null, c: GuardCounts | null): { readonly ok: boolean; readonly detail: string } {
  if (c === null && exit === 0) {
    return { ok: false, detail: 'registered no test, or ended itself before they were done: a guard that says nothing proves nothing' };
  }
  if (c === null) return { ok: false, detail: `no verdict (harness exit ${String(exit)}): the guard never ran to the end` };
  if (c.fileFailed) return { ok: false, detail: `the guard file failed outside any test (${String(c.tests)} registered)` };
  if (c.tests === 0) return { ok: false, detail: 'registered 0 tests: an empty guard proves nothing' };
  const bad = (['fail', 'skipped', 'todo', 'cancelled'] as const).filter((k) => c[k] > 0);
  if (bad.length > 0) return { ok: false, detail: `${bad.map((k) => `${k} ${String(c[k])}`).join(', ')} of ${String(c.tests)}` };
  if (c.pass !== c.tests) return { ok: false, detail: `pass ${String(c.pass)} of ${String(c.tests)}` };
  if (exit !== 0) return { ok: false, detail: `harness exit ${String(exit)} with ${String(c.pass)} passing` };
  return { ok: true, detail: `pass ${String(c.pass)} of ${String(c.tests)}` };
}

const count = (v: unknown): number | null => (typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : null);

/** The harness's verdict file, strictly: any missing or mistyped field is no verdict, and neither is one of a run with other arguments
 *  or another environment (`ran`: runMark of the run that is asked for). */
export function readVerdict(file: string, ran: string): GuardCounts | null {
  if (!existsSync(file)) return null;
  let parsed: unknown;
  try { parsed = parseJson(readFileSync(file, 'utf8')); } catch { return null; }
  const raw = parsed;
  if (!isRecord(raw) || raw['schema'] !== 'siso.scar-guard-verdict/1' || raw['ran'] !== ran || typeof raw['fileFailed'] !== 'boolean') return null;
  const tests = count(raw['tests']), pass = count(raw['pass']), fail = count(raw['fail']);
  const skipped = count(raw['skipped']), todo = count(raw['todo']), cancelled = count(raw['cancelled']);
  if (tests === null || pass === null || fail === null || skipped === null || todo === null || cancelled === null) return null;
  return { tests, pass, fail, skipped, todo, cancelled, fileFailed: raw['fileFailed'] };
}

/** The guard's real path when it is a file inside the repo's real path (symlinks resolved on both sides), else null. */
export function containedGuard(rootReal: string, guard: string): string | null {
  if (isAbsolute(guard) || !existsSync(join(rootReal, guard))) return null;
  const target = realpathSync(join(rootReal, guard)), rel = relative(rootReal, target);
  return rel !== '' && !isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`) && statSync(target).isFile() ? target : null;
}

/** Run one contained guard through the harness; the verdict comes back in a fresh temp file, never on stdout. */
interface GuardRun { readonly exit: number | null; readonly counts: GuardCounts | null; readonly error: string | null }
async function runGuard(rootReal: string, target: string, base: NodeJS.ProcessEnv, timeoutMs?: number): Promise<GuardRun> {
  const dir = mkdtempSync(join(tmpdir(), 'siso-scar-verdict-'));
  const args = guardArgs(timeoutMs), env = guardEnv(base, dir);
  const opts = { cwd: rootReal, env, stdio: 'ignore', timeout: (timeoutMs ?? 120_000) + 10_000, killSignal: 'SIGKILL' } as const;
  try {
    const child = spawn(process.execPath, [...args, target], opts);
    const { exit, error } = await new Promise<{ exit: number | null; error: string | null }>((done) => {
      child.once('error', (e) => { done({ exit: null, error: e.message }); });
      // `killed` is set only when the time limit above sent its signal.
      child.once('close', (code) => { done({ exit: code, error: child.killed ? `stopped after ${String(opts.timeout)} ms` : null }); });
    });
    return { exit, counts: error === null ? readVerdict(verdictFile(dir, relative(rootReal, target)), runMark(args, env)) : null, error };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Run each distinct `.test.ts` machineGuard in SCARS.json; fails closed when one exists and none executed. They run side by side,
 *  each in its own process with its own time limit, for most of them mostly wait; the rows keep the ledger's order. `clean`: what a
 *  guard answered in this same check a moment ago, in a copy of this repo; it is judged by the same rule and not run again. */
export async function runScarGuardTests(
  repoRoot: string, opts: { readonly timeoutMs?: number; readonly env?: NodeJS.ProcessEnv; readonly clean?: Readonly<Record<string, GuardCounts>> } = {},
): Promise<ScarGuardReport> {
  const rootReal = realpathSync(resolve(repoRoot));
  const base = opts.env ?? process.env;
  const nested = process.env[SCAR_GUARD_ENV] === '1' || opts.env?.[SCAR_GUARD_ENV] === '1';
  const { entries, errors } = parseScarsFile(rootReal);
  const rows: ScarGuardRow[] = errors.map((e) => ({ guard: 'SCARS.json', scars: [], ok: false, counts: null, detail: `malformed: ${e}` }));
  const byGuard = new Map<string, string[]>();
  for (const s of entries) {
    if (!s.machineGuard.endsWith('.test.ts')) continue;
    byGuard.set(s.machineGuard, [...(byGuard.get(s.machineGuard) ?? []), s.id]);
  }
  rows.push(...await mapBounded([...byGuard], Math.max(2, availableParallelism()), async ([guard, scars]): Promise<ScarGuardRow> => {
    const fail = (detail: string): ScarGuardRow => ({ guard, scars, ok: false, counts: null, detail });
    if (nested) return fail('refused: a scar guard re-entered runScarGuardTests');
    const target = containedGuard(rootReal, guard);
    if (target === null) return fail('missing guard file, or it resolves outside the repo');
    const had = opts.clean?.[guard];
    const r = had !== undefined ? { exit: 0, counts: had, error: null } : await runGuard(rootReal, target, base, opts.timeoutMs);
    const verdict = r.error !== null ? { ok: false, detail: `did not finish: ${r.error}` } : judgeGuardRun(r.exit, r.counts);
    return { guard, scars, ok: verdict.ok, counts: r.counts, detail: verdict.detail };
  }));
  const executed = rows.filter((r) => (r.counts?.tests ?? 0) > 0).length;
  return { schema: 'siso.scar-guards/1', guards: rows.length, executed, ok: rows.every((r) => r.ok) && (byGuard.size === 0 || executed > 0), rows };
}
