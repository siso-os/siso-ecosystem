// A stamped repo's SCARS.json at work: each row carries its old bug, the kit puts it back in a throwaway copy, and the row's
// guard must go red. `verify` runs this in every repo on the kit, so a mistake written down once stays impossible there.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import type { V2Finding } from '../gates/index.ts';
import { readPlants, replantScars, touchedSince, type PlantedScar } from '../vaccines/index.ts';

const LEDGER = 'SCARS.json', SEE = 'packages/kit/old-bugs.ts';
const HOW = 'add "plant": { "file": …, "search": …, "replace": … }, the one edit that puts the bug back';
const finding = (rule: string, message: string, fix: string): V2Finding => (
  { gate: 'kit', rule: `scars/${rule}`, file: LEDGER, line: 1, severity: 'error', message, fix, see: SEE, kind: 'safety' });

/** Where this branch left the trunk. null in CI, whose checkout has no history, and in a repo with no origin. */
function forkPoint(dir: string, env: NodeJS.ProcessEnv): string | null {
  if (env['CI'] !== undefined && env['CI'] !== '') return null;
  const r = spawnSync('git', ['-C', dir, 'merge-base', 'HEAD', 'origin/HEAD'], { encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim() : null;
}

/** On a branch at someone's desk, the rows the change can reach. In CI every row, which is what covers the rest. */
function due(dir: string, rows: readonly PlantedScar[], env: NodeJS.ProcessEnv): readonly PlantedScar[] {
  const base = forkPoint(dir, env);
  return base === null ? rows : touchedSince(dir, base, rows, [LEDGER]);
}

interface OldBugs { readonly ran: number; readonly findings: readonly V2Finding[] }
/** Every row that would not notice its bug, or cannot show that it would. `only`: these rows, whatever the change reaches. */
export function oldBugs(dir: string, env: NodeJS.ProcessEnv = process.env, only?: readonly string[]): OldBugs {
  const stopped = (f: V2Finding): OldBugs => ({ ran: 0, findings: [f] });
  if (!existsSync(join(dir, LEDGER))) return only === undefined ? { ran: 0, findings: [] } : stopped(finding('unknown', `there is no ${LEDGER}`, HOW));
  let rows: readonly PlantedScar[];
  try { rows = readPlants(readFileSync(join(dir, LEDGER), 'utf8')); } catch (e) {
    return stopped(finding('unreadable', `${LEDGER} cannot be read: ${e instanceof Error ? e.message : String(e)}`, 'write it as { "schema": "siso.scars/1", "scars": [] }'));
  }
  const unknown = only?.filter((id) => !rows.some((r) => r.key === id)) ?? [];
  if (unknown.length > 0) return stopped(finding('unknown', `${unknown.join(', ')}: no such row`, `name an id from ${LEDGER}`));
  const asked = only === undefined ? rows : rows.filter((r) => only.includes(r.key));
  const bare = asked.filter((r) => r.plant === null && r.problem === null)
    .map((r) => finding('no-plant', `${r.key} does not carry its bug, so nothing shows that ${r.guard || 'a test'} would notice it.`, HOW));
  const planted = asked.filter((r) => r.plant !== null || r.problem !== null);
  const run = only === undefined ? due(dir, planted, env) : planted;
  if (run.length === 0) return { ran: 0, findings: bare };
  return { ran: run.length, findings: [...bare, ...replantScars(dir, run, rows).rows.filter((r) => r.status !== 'caught').map((r) => finding(r.status,
    `${r.scar} (${r.guard}): ${r.detail}`, r.status === 'missed' ? 'make that test fail while the bug is in, then take the bug out again' : HOW))] };
}

/** `siso-kit.ts old-bugs <dir> [--only ID,..]`: the same check by itself, for the moment a mistake is written down. */
export function oldBugsMain(argv: readonly string[], print: (f: V2Finding) => string): number {
  let only: string | undefined, dir: string | undefined;
  try {
    const { values, positionals } = parseArgs({ args: [...argv], allowPositionals: true, options: { only: { type: 'string' } } });
    only = values.only; dir = positionals[0];
  } catch (e) { process.stderr.write(`siso-kit: ${e instanceof Error ? e.message : String(e)}\n`); return 2; }
  if (dir === undefined) { process.stderr.write('usage: siso-kit.ts old-bugs <dir> [--only ID,..]\n'); return 2; }
  const { ran, findings } = oldBugs(resolve(dir), { ...process.env, CI: '1' }, only?.split(','));
  const sum = findings.length > 0 ? `old bugs: ${String(findings.length)} not noticed or not shown\n` : `old bugs: ${String(ran)} put back, ${String(ran)} noticed\n`;
  process.stdout.write(findings.map((f) => `${print(f)}\n`).join('') + sum);
  return findings.length > 0 ? 1 : 0;
}
