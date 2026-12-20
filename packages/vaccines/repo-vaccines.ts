// Repository Scar Vaccine Loader: compiles SCARS.json + built-in structural repo invariants into
// executable, self-testing ScarVaccine suites so `siso vaccines` runs real checks and fails on 0 vaccines.
// runScarGuardTests executes every `.test.ts` machineGuard, so a guard that exists but fails, skips or registers
// nothing is red, not merely present.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { isRecord, parseJson } from '../contract/contract.api.ts';
import { runVaccineSuite } from './vaccine.ts';
import type { ScarVaccine, VaccineSuiteReport } from './vaccine.ts';

export interface RepoVaccineState {
  readonly scarCount: number;
  readonly guardBytes: Readonly<Record<string, number>>;
  readonly statusBytes: number | null;
  readonly statusHowToUpdate: string | null;
}

interface ScarEntry {
  readonly id: string;
  readonly title: string;
  readonly machineGuard: string;
}

function parseScarsFile(repoRoot: string): readonly ScarEntry[] {
  const path = join(repoRoot, 'SCARS.json');
  if (!existsSync(path)) return [];
  const raw = parseJson(readFileSync(path, 'utf8'));
  if (!isRecord(raw) || raw['schema'] !== 'siso.scars/1' || !Array.isArray(raw['scars'])) return [];
  const out: ScarEntry[] = [];
  for (const item of raw['scars']) {
    if (!isRecord(item)) continue;
    const id = item['id'];
    const title = item['title'];
    const machineGuard = item['machineGuard'];
    if (typeof id === 'string' && id !== '' && typeof title === 'string' && typeof machineGuard === 'string' && machineGuard !== '') {
      out.push({ id, title, machineGuard });
    }
  }
  return out;
}

export function scanRepoVaccineState(repoRoot: string, guardPaths: readonly string[], scarCount: number): RepoVaccineState {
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
  return { scarCount, guardBytes, statusBytes, statusHowToUpdate };
}

/** Build real, self-tested ScarVaccines from the repo's SCARS.json registry plus built-in repo invariants. */
export function loadRepoVaccines(repoRoot: string): {
  readonly vaccines: readonly ScarVaccine<RepoVaccineState>[];
  readonly guardPaths: readonly string[];
  readonly scarCount: number;
} {
  const root = resolve(repoRoot);
  const scars = parseScarsFile(root);
  if (scars.length === 0) return { vaccines: [], guardPaths: [], scarCount: 0 };

  const guardPaths = scars.map((s) => s.machineGuard);
  const scarVaccines: ScarVaccine<RepoVaccineState>[] = scars.map((s) => ({
    id: `VAC-${s.id}`,
    scarOrigin: s.id,
    invariant: `${s.machineGuard} enforces ${s.title}`,
    brokenFixture: { scarCount: scars.length, guardBytes: { [s.machineGuard]: 0 }, statusBytes: 240, statusHowToUpdate: 'node bin/siso.ts route <task>' },
    fixedFixture: { scarCount: scars.length, guardBytes: { [s.machineGuard]: 256 }, statusBytes: 240, statusHowToUpdate: 'node bin/siso.ts route <task>' },
    check: (state) => {
      const bytes = state.guardBytes[s.machineGuard] ?? 0;
      return bytes > 0 ? { ok: true } : { ok: false, detail: `missing or empty machineGuard ${s.machineGuard}` };
    },
  }));

  const builtinVaccines: ScarVaccine<RepoVaccineState>[] = [
    {
      id: 'VAC-SCARS-REGISTRY-NONEMPTY',
      scarOrigin: 'FORENSIC-1',
      invariant: 'SCARS.json must declare >= 1 machine-guarded scar',
      brokenFixture: { scarCount: 0, guardBytes: {}, statusBytes: 240, statusHowToUpdate: 'node bin/siso.ts route <task>' },
      fixedFixture: { scarCount: 1, guardBytes: {}, statusBytes: 240, statusHowToUpdate: 'node bin/siso.ts route <task>' },
      check: (state) => (state.scarCount > 0 ? { ok: true } : { ok: false, detail: 'SCARS.json contains 0 scars' }),
    },
    {
      id: 'VAC-STATUS-ROUTE-VALID',
      scarOrigin: 'FORENSIC-1',
      invariant: 'BEDROCK-STATUS.json <= 400 bytes with valid route verb',
      brokenFixture: { scarCount: 1, guardBytes: {}, statusBytes: 512, statusHowToUpdate: 'node bin/siso.ts ctx <task>' },
      fixedFixture: { scarCount: 1, guardBytes: {}, statusBytes: 240, statusHowToUpdate: 'node bin/siso.ts route <task>' },
      check: (state) => {
        if (state.statusBytes === null) return { ok: false, detail: 'BEDROCK-STATUS.json missing' };
        if (state.statusBytes > 400) return { ok: false, detail: `BEDROCK-STATUS.json is ${state.statusBytes}B > 400B` };
        if (state.statusHowToUpdate !== 'node bin/siso.ts route <task>') {
          return { ok: false, detail: `BEDROCK-STATUS.json howToUpdate="${state.statusHowToUpdate ?? ''}" is stale` };
        }
        return { ok: true };
      },
    },
  ];

  return { vaccines: [...scarVaccines, ...builtinVaccines], guardPaths, scarCount: scars.length };
}

/** Load and execute all repo scar vaccines against `repoRoot`; fails closed if 0 vaccines load. */
export function runRepoVaccines(repoRoot: string): VaccineSuiteReport {
  const { vaccines, guardPaths, scarCount } = loadRepoVaccines(repoRoot);
  const state = scanRepoVaccineState(repoRoot, guardPaths, scarCount);
  return runVaccineSuite(vaccines, state);
}

/** Set in each guard's environment: a guard that re-enters runScarGuardTests is refused, never recursed. */
export const SCAR_GUARD_ENV = 'SISO_SCAR_GUARD_RUN';

/** The TAP summary node:test prints; null fields were absent (a crashed or killed run). */
export interface TapSummary {
  readonly tests: number | null; readonly pass: number | null; readonly fail: number | null;
  readonly skipped: number | null; readonly todo: number | null; readonly cancelled: number | null;
}

export interface ScarGuardRow {
  readonly guard: string;
  readonly scars: readonly string[];
  readonly ok: boolean;
  readonly exit: number | null;
  readonly summary: TapSummary;
  readonly detail: string;
}

export interface ScarGuardReport {
  readonly schema: 'siso.scar-guards/1';
  /** Distinct `.test.ts` machineGuards SCARS.json names. */
  readonly guards: number;
  /** Guards whose run reported at least one test (a missing, crashed or empty guard executed nothing). */
  readonly executed: number;
  readonly ok: boolean;
  readonly rows: readonly ScarGuardRow[];
}

/** Read the last `# <name> <n>` TAP summary lines out of node:test output. */
export function parseTapSummary(out: string): TapSummary {
  const count = (name: string): number | null => {
    const all = [...out.matchAll(new RegExp(`^# ${name} (\\d+)\\s*$`, 'gm'))];
    const last = all.at(-1)?.[1];
    return last === undefined ? null : Number(last);
  };
  return { tests: count('tests'), pass: count('pass'), fail: count('fail'), skipped: count('skipped'), todo: count('todo'), cancelled: count('cancelled') };
}

/** A guard passes only when every test it registered passed: none failed, skipped, todo or cancelled, and >= 1 ran. */
export function judgeGuardRun(exit: number | null, s: TapSummary): { readonly ok: boolean; readonly detail: string } {
  if (s.tests === null || s.pass === null) return { ok: false, detail: `no TAP summary (exit ${String(exit)}): the guard crashed or never ran` };
  if (s.tests === 0) return { ok: false, detail: 'registered 0 tests: an empty guard proves nothing' };
  const bad = (['fail', 'skipped', 'todo', 'cancelled'] as const).filter((k) => (s[k] ?? 0) > 0);
  if (bad.length > 0) return { ok: false, detail: bad.map((k) => `${k} ${String(s[k])}`).join(', ') + ` of ${String(s.tests)}` };
  if (s.pass !== s.tests) return { ok: false, detail: `pass ${String(s.pass)} of ${String(s.tests)}` };
  if (exit !== 0) return { ok: false, detail: `exit ${String(exit)} with ${String(s.pass)} passing` };
  return { ok: true, detail: `pass ${String(s.pass)} of ${String(s.tests)}` };
}

const EMPTY_SUMMARY: TapSummary = { tests: null, pass: null, fail: null, skipped: null, todo: null, cancelled: null };

/** Run each distinct `.test.ts` machineGuard in SCARS.json under node:test's TAP reporter; fails closed when one exists and none executed. */
export function runScarGuardTests(repoRoot: string, opts: { readonly timeoutMs?: number; readonly env?: NodeJS.ProcessEnv } = {}): ScarGuardReport {
  const root = resolve(repoRoot);
  const base = opts.env ?? process.env;
  const byGuard = new Map<string, string[]>();
  for (const s of parseScarsFile(root)) {
    if (!s.machineGuard.endsWith('.test.ts')) continue;
    byGuard.set(s.machineGuard, [...(byGuard.get(s.machineGuard) ?? []), s.id]);
  }
  const rows: ScarGuardRow[] = [];
  for (const [guard, scars] of byGuard) {
    const abs = join(root, guard);
    if (base[SCAR_GUARD_ENV] !== undefined) {
      rows.push({ guard, scars, ok: false, exit: null, summary: EMPTY_SUMMARY, detail: 'refused: a scar guard re-entered runScarGuardTests' });
      continue;
    }
    if (!abs.startsWith(`${root}/`) || !existsSync(abs) || !statSync(abs).isFile()) {
      rows.push({ guard, scars, ok: false, exit: null, summary: EMPTY_SUMMARY, detail: 'missing guard file' });
      continue;
    }
    const env: NodeJS.ProcessEnv = { ...base, TZ: 'UTC', [SCAR_GUARD_ENV]: '1' };
    delete env['NODE_TEST_CONTEXT'];
    // Run as a plain entry point, not `node --test`: under --test a file that registers 0 tests is itself one passing
    // test, while run directly it prints no summary at all, so an empty guard fails closed.
    const r = spawnSync(process.execPath, ['--test-reporter=tap', guard], {
      cwd: root, env, encoding: 'utf8', timeout: opts.timeoutMs ?? 120_000, maxBuffer: 64 * 1024 * 1024,
    });
    const summary = parseTapSummary(r.stdout);
    const verdict = r.error ? { ok: false, detail: `did not finish: ${r.error.message}` } : judgeGuardRun(r.status, summary);
    rows.push({ guard, scars, ok: verdict.ok, exit: r.status, summary, detail: verdict.detail });
  }
  const executed = rows.filter((r) => (r.summary.tests ?? 0) > 0).length;
  return { schema: 'siso.scar-guards/1', guards: rows.length, executed, ok: rows.every((r) => r.ok) && (rows.length === 0 || executed > 0), rows };
}
