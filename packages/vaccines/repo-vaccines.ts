// Repository Scar Vaccine Loader: compiles SCARS.json + built-in structural repo invariants into
// executable, self-testing ScarVaccine suites so `siso vaccines` runs real checks and fails on 0 vaccines.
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
