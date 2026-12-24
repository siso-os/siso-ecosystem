// What guards say when many of them run in one process: bin/guards-in-one.ts is that process, and says there what its answers are worth.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseJson } from '../contract/contract.api.ts';
import { judgeGuardRun, SCAR_GUARD_ENV } from './repo-vaccines.ts';
import type { GuardCounts } from './repo-vaccines.ts';

/** One run of a guard: as the repo is, or with one edit made while the file is loaded. */
export interface Ask {
  readonly id: string; readonly guard: string; readonly plant?: { readonly file: string; readonly search: string; readonly replace: string };
}
/** `counts`: of a run without a bug. `red`: the first test that failed on an assertion with the bug in; the run stops there. */
export interface Answer { readonly id: string; readonly counts: GuardCounts | null; readonly red: string | null }

const PROGRAM = fileURLToPath(new URL('./bin/guards-in-one.ts', import.meta.url));
/** The answers that came. None at all when the process did not end by itself, or found its copy of the repo changed. */
export function askInOne(repo: string, asks: readonly Ask[], timeoutMs: number, jobs = 4): readonly Answer[] {
  const dir = mkdtempSync(join(tmpdir(), 'siso-in-one-'));
  try {
    const file = join(dir, 'asks.json'), out = join(dir, 'answers.json');
    writeFileSync(file, JSON.stringify(asks));
    const env: NodeJS.ProcessEnv = { ...process.env, TZ: 'UTC', [SCAR_GUARD_ENV]: '1' };
    delete env['NODE_TEST_CONTEXT'];
    const { status } = spawnSync(process.execPath, [PROGRAM, repo, file, out, String(timeoutMs), String(jobs)], { cwd: repo, env, stdio: 'ignore' });
    return status === 0 && existsSync(out) ? parseJson(readFileSync(out, 'utf8')) as readonly Answer[] : [];
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

/** What those answers settle. A guard that is not green as it is settles nothing, and neither does one its bug left green. */
export function settled(
  asks: readonly Ask[], answers: readonly Answer[],
): { readonly clean: ReadonlyMap<string, GuardCounts>; readonly caught: ReadonlyMap<string, string> } {
  const by = new Map(answers.map((a) => [a.id, a]));
  const clean = new Map(asks.flatMap(({ id, guard, plant }): [string, GuardCounts][] => {
    const a = by.get(id);
    return plant === undefined && a !== undefined && a.counts !== null && judgeGuardRun(0, a.counts).ok ? [[guard, a.counts]] : [];
  }));
  const caught = new Map(asks.flatMap(({ id, guard, plant }): [string, string][] => {
    const red = by.get(id)?.red;
    return plant !== undefined && typeof red === 'string' && clean.has(guard) ? [[id, red]] : [];
  }));
  return { clean, caught };
}
