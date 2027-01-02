// Old bugs put back one after another in one thread: bin/guards-in-one.ts does it and says what its answer is worth.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseJson } from '../../contract/contract.api.ts';
import { removeCopy } from '../../truth/index.ts';
import { readPlants, unfit, type Plant } from './replant.ts';
import { guardEnv, SCAR_GUARD_ENV } from './repo-vaccines.ts';

export interface Ask { readonly id: string; readonly guard: string; readonly plant: Plant }
/** `red`: for each bug a guard noticed, the test that did. A bug that is not in it was not judged here. `why`: no bug was, and why. */
export interface Answer { readonly red: Readonly<Record<string, string>>; readonly why: string | null }

const PROGRAM = fileURLToPath(new URL('./bin/guards-in-one.ts', import.meta.url));
/**
 * Preview a batch of trusted guards for local feedback. Shared dependencies can keep state between runs.
 * Only replantScars in isolated copies provides release evidence. An interrupted preview discards the whole batch.
 */
export function askInOne(repo: string, asks: readonly Ask[], timeoutMs = 60_000): Answer {
  if (process.env[SCAR_GUARD_ENV] === '1') throw new Error('a guard cannot start another preview');
  const root = realpathSync(repo);
  const scars = readPlants(JSON.stringify({ scars: asks.map(({ id, guard, plant }) => ({ id, machineGuard: guard, plant })) }));
  for (const scar of scars) {
    const why = unfit(root, scar);
    if (why !== null) return { red: {}, why };
  }
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'siso-preview-')));
  try {
    const file = join(dir, 'asks.json'), out = join(dir, 'answer.json');
    writeFileSync(file, JSON.stringify(scars.map(({ key, guard, plant }) => ({ id: key, guard, plant }))));
    const { status, signal } = spawnSync(process.execPath, [PROGRAM, root, file, out, String(timeoutMs)],
      { cwd: root, env: guardEnv({ ...process.env, TMPDIR: dir }, dir), stdio: 'ignore', timeout: timeoutMs, killSignal: 'SIGKILL' });
    if (status === 0 && existsSync(out)) return parseJson(readFileSync(out, 'utf8')) as Answer;
    return { red: {}, why: signal === null ? `a run ended the process (exit ${String(status)})` : `the runs did not end in ${String(timeoutMs)} ms` };
  } finally { removeCopy(dir); }
}
