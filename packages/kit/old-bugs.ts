// A stamped repo's SCARS.json at work: each row carries its old bug, the kit puts it back in a throwaway copy, and the row's
// guard must go red. `verify` runs this in every repo on the kit, so a mistake written down once stays impossible there.
// `check:fast`, which runs on every turn, only reads: a row with no bug, one whose line has moved, one that is gone.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { scarRatchet } from '../formal/cores.api.ts';
import type { V2Finding } from '../gates/index.ts';
import { askInOne, goneSince, PUT_BACK, readPlants, replantScars, touchedSince, unfit, type PlantedScar } from '../scar-promote/vaccines/index.ts';

const LEDGER = 'SCARS.json', SEE = 'packages/kit/old-bugs.ts';
const HOW = 'add "plant": { "file": …, "search": …, "replace": … }, the one edit that puts the bug back';
const finding = (rule: string, message: string, fix: string): V2Finding => (
  { gate: 'kit', rule: `scars/${rule}`, file: LEDGER, line: 1, severity: 'error', message, fix, see: SEE, kind: 'safety' });

const told = (rule: string, key: string, guard: string, why: string): V2Finding => finding(rule, `${key} (${guard}): ${why}`,
  rule === 'missed' ? 'make that test fail while the bug is in, then take the bug out again' : HOW);

const inCi = (env: NodeJS.ProcessEnv): boolean => !/^(?:0|false|no)?$/i.test(env['CI'] ?? '');
/** What this change is compared with: the trunk where the branch left it. In CI that is the trunk's tip when it stands before the commit that is
 *  checked, for a merge queue may land several changes with one run and each may drop a row; else the commit before. null with no history to ask. */
function before(dir: string, env: NodeJS.ProcessEnv): string | null {
  const ask = (...args: readonly string[]): string | null => {
    const r = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
    return r.status === 0 ? r.stdout.trim() : null;
  };
  const commit = (ref: string): string | null => ask('rev-parse', '--verify', '--quiet', `${ref}^{commit}`);
  const ci = inCi(env), head = commit('HEAD');
  for (const trunk of ['origin/HEAD', 'origin/main', 'origin/master']) {
    const base = ask('merge-base', 'HEAD', trunk);
    if (base !== null && (!ci || (base !== head && base === commit(trunk)))) return base;
  }
  return ci ? commit('HEAD^1') : null;
}

interface OldBugs { readonly ran: number; readonly findings: readonly V2Finding[]; readonly lands: boolean }
/** The proved ratchet (packages/formal/scar-ratchet-core) says whether the change lands. Nobody can waive a guard here. `owed`: rows that went or
 *  carry no bug, of which a change may add none. `uncaught`: rows whose guard was not seen to notice the bug. `stopped`: why nothing was checked. */
function judged(ran: number, owed: readonly V2Finding[], uncaught: readonly V2Finding[] = [], stopped: readonly V2Finding[] = []): OldBugs {
  const { verdicts } = scarRatchet(0, [{ held: owed.length, skippedRequired: stopped.length, waivedGuards: uncaught.length,
    waiverBudget: 0, today: 0, waivedUntil: 0 }]);
  return { ran, findings: [...owed, ...uncaught, ...stopped], lands: verdicts[0] === 'ACCEPT' };
}
/** `only`: these rows and no other. `all`: whatever the change reaches. `read`: look at the list and the lines it names, and run nothing. */
interface Ask {
  readonly only?: readonly string[]; readonly all?: boolean; readonly read?: boolean;
  /** What puts the bugs back: a test may remember an answer it had. */
  readonly replant?: typeof replantScars;
}
/** Every row that would not notice its bug, or cannot show that it would. CI puts back every bug; a desk those the change can reach. */
export function oldBugs(dir: string, env: NodeJS.ProcessEnv = process.env, { only, all = false, read = false, replant = replantScars }: Ask = {}): OldBugs {
  const stopped = (f: V2Finding): OldBugs => judged(0, [], [], [f]);
  const base = before(dir, env), there = existsSync(join(dir, LEDGER));
  if (!there && only !== undefined) return stopped(finding('unknown', `there is no ${LEDGER}`, HOW));
  let rows: readonly PlantedScar[], gone: readonly V2Finding[];
  try {
    rows = there ? readPlants(readFileSync(join(dir, LEDGER), 'utf8')) : [];
    gone = base === null || only !== undefined ? []
      : goneSince(dir, base).map((key) => finding('gone', `${key} is gone, and with it the check that it stays fixed.`, PUT_BACK));
  } catch (e) {
    return stopped(finding('unreadable', `${LEDGER} cannot be read: ${e instanceof Error ? e.message : String(e)}`,
      'write it as { "schema": "siso.scars/1", "scars": [] }'));
  }
  const unknown = only?.filter((id) => !rows.some((r) => r.key === id)) ?? [];
  if (unknown.length > 0) return stopped(finding('unknown', `${unknown.join(', ')}: no such row`, `name an id from ${LEDGER}`));
  const asked = only === undefined ? rows : rows.filter((r) => only.includes(r.key));
  const bare = asked.filter((r) => r.plant === null && r.problem === null)
    .map((r) => finding('no-plant', `${r.key} does not carry its bug, so nothing shows that ${r.guard || 'a test'} would notice it.`, HOW));
  const planted = asked.filter((r) => r.plant !== null || r.problem !== null);
  const owed = [...gone, ...bare];
  if (read) {
    const root = realpathSync(dir);
    const moved = planted.map((r) => ({ r, why: unfit(root, r) })).flatMap(({ r, why }) => (why === null ? [] : [told('broken', r.key, r.guard, why)]));
    return judged(0, owed, moved);
  }
  const run = all || only !== undefined || base === null || inCi(env) ? planted : touchedSince(dir, base, planted, [LEDGER]);
  if (run.length === 0) return judged(0, owed);
  return judged(run.length, owed, replant(dir, run, rows).rows.filter((r) => r.status !== 'caught')
    .map((r) => told(r.status, r.scar, r.guard, r.detail)));
}

/** What `verify` asks on this machine: everywhere it reads the list; it runs the guards in CI, and at a desk unless told to run no tests. */
export const oldBugsFor = (dir: string, env: NodeJS.ProcessEnv = process.env, noTest = false, replant = replantScars): readonly V2Finding[] => {
  const { lands, findings } = oldBugs(dir, env, { read: noTest && !inCi(env), replant });
  return lands ? [] : findings;
};

// Quick local feedback only. This path cannot issue the ratchet verdict used by verify.
function preview(dir: string, only: readonly string[] | undefined): number {
  const rows = readPlants(readFileSync(join(dir, LEDGER), 'utf8'));
  const selected = only === undefined ? rows : rows.filter((r) => only.includes(r.key));
  const unknown = only?.find((id) => !selected.some((r) => r.key === id));
  if (unknown !== undefined) throw new Error(`${unknown}: no such row`);
  if (selected.length === 0) throw new Error('no bugs to preview');
  const asks = selected.map(({ key, guard, plant, problem }) => {
    if (problem !== null || plant === null) throw new Error(`${key}: ${problem ?? 'no plant'}`);
    return { id: key, guard, plant };
  });
  const { red, why } = askInOne(dir, asks);
  if (why !== null) throw new Error(`preview discarded: ${why}`);
  for (const { id } of asks) process.stdout.write(`preview ${id}: ${Object.hasOwn(red, id) ? red[id] : 'no failed assertion'}\n`);
  return asks.every(({ id }) => Object.hasOwn(red, id)) ? 0 : 1;
}

/** `siso-kit.ts old-bugs <dir> [--only ID,..]`: the same check by itself, for the moment a mistake is written down. */
export function oldBugsMain(argv: readonly string[], print: (f: V2Finding) => string, replant = replantScars): number {
  let only: readonly string[] | undefined, dir: string | undefined;
  try {
    const options = { only: { type: 'string' }, preview: { type: 'boolean' } } as const;
    const { values, positionals } = parseArgs({ args: [...argv], allowPositionals: true, options });
    only = values.only?.split(',').map((id) => id.trim()).filter(Boolean); dir = positionals[0];
    if (dir === undefined || only?.length === 0) throw new Error('usage: siso-kit.ts old-bugs <dir> [--only ID,..] [--preview]');
    if (values.preview) return preview(resolve(dir), only);
  } catch (e) { process.stderr.write(`siso-kit: ${e instanceof Error ? e.message : String(e)}\n`); return 2; }
  const { ran, findings, lands } = oldBugs(resolve(dir), process.env, only === undefined ? { all: true, replant } : { only, replant });
  const sum = findings.length > 0 ? `${String(findings.length)} not noticed or not shown` : `${String(ran)} put back, ${String(ran)} noticed`;
  process.stdout.write(`${findings.map((f) => `${print(f)}\n`).join('')}old bugs: ${sum}\n`);
  return lands ? 0 : 1;
}
