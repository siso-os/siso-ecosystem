// "Green twice" across jobs: each job writes down the clean runs it made and what they ran on; `joinGreens` counts them for every feature.
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { isRecord, parseFeatureMap, parseJson, readJsonOrNull } from '../../contract/contract.api.ts';
import type { Feature } from '../../contract/contract.api.ts';
import { treeSha } from './tree.ts';

export const GREENS_SCHEMA = 'siso.clean-runs/1';
/** The variables a test may turn on. Two runs under other values are not the same run twice. */
export const RUN_ENV = ['TZ', 'SISO_TIME_SCALE', 'PG_BIN', 'SISO_PG_TMP', 'NODE_OPTIONS'] as const;
/** What a run ran on. Two greens count together only when all of it is equal. */
export type Ground = Readonly<Record<'tree' | 'node' | 'platform' | 'arch' | (typeof RUN_ENV)[number], string>>;
/** `kept` says why a file has a pass although nothing ran it here. Such a pass is written down so that it can be refused by name. */
export interface CleanRun {
  readonly command: string; readonly exit: number | null; readonly harnessOk: boolean; readonly tests: number | null; readonly kept?: string;
}

export function groundOf(tree: string, env: NodeJS.ProcessEnv = process.env): Ground {
  return { tree, node: process.version, platform: process.platform, arch: process.arch, TZ: env['TZ'] ?? '',
    SISO_TIME_SCALE: env['SISO_TIME_SCALE'] ?? '', PG_BIN: env['PG_BIN'] ?? '', SISO_PG_TMP: env['SISO_PG_TMP'] ?? '',
    NODE_OPTIONS: env['NODE_OPTIONS'] ?? '' };
}

/** The commands a verifier is made of: `node --test` over some files gives each a process of its own, so it is one command a file. */
export function unitsOf(verifier: string): readonly string[] {
  const files = /^node --test((?: [\w./-]+\.test\.ts)+)$/.exec(verifier.trim())?.[1]?.trim().split(' ');
  return files === undefined ? [verifier] : [...new Set(files)].map((f) => `node --test ${f}`);
}

/** The test files that a verifier of this repo runs as `node --test FILE`. Such a run is a green for the feature only when it is made as that. */
export function namedFiles(repo: string): ReadonlySet<string> {
  const map = parseFeatureMap(readJsonOrNull(join(repo, 'feature-map.json')));
  const units = map.ok ? map.value.features.flatMap((f) => unitsOf(f.verifier)) : [];
  return new Set(units.flatMap((u) => /^node --test ([\w./-]+)$/.exec(u)?.[1] ?? []));
}

/** The file a job leaves: its clean runs, each with a name of its own, so the same run handed in twice is still one. `before` is the tree
 *  when the first run began: one that wrote into the repo leaves another tree, and then none of them says what it ran on. */
export function greensFile(repo: string, by: string, before: string, runs: readonly CleanRun[]): string {
  const after = treeSha(repo);
  const ground = groundOf(after === before ? after : `changed during the runs (${before} to ${after})`);
  return `${JSON.stringify({ schema: GREENS_SCHEMA, by, ground,
    runs: runs.map((r) => ({ id: randomUUID(), ...r })) }, null, 1)}\n`;
}

interface Row extends CleanRun { readonly id: string; readonly by: string; readonly ground: Ground }
/** The runs of one file, or why it cannot be read. */
function readRows(name: string, text: string): readonly Row[] | string {
  let raw: unknown;
  try { raw = parseJson(text); } catch { return `${name}: not JSON`; }
  if (!isRecord(raw) || raw['schema'] !== GREENS_SCHEMA || !isRecord(raw['ground']) || !Array.isArray(raw['runs'])) {
    return `${name}: not a ${GREENS_SCHEMA} file`;
  }
  const g = raw['ground'], word = (k: string): string => (typeof g[k] === 'string' ? g[k] : '(missing)');
  const ground: Ground = { tree: word('tree'), node: word('node'), platform: word('platform'), arch: word('arch'), TZ: word('TZ'),
    SISO_TIME_SCALE: word('SISO_TIME_SCALE'), PG_BIN: word('PG_BIN'), SISO_PG_TMP: word('SISO_PG_TMP'),
    NODE_OPTIONS: word('NODE_OPTIONS') };
  const rows: Row[] = [];
  for (const r of raw['runs']) {
    if (!isRecord(r) || typeof r['id'] !== 'string' || typeof r['command'] !== 'string') return `${name}: a run without a name or a command`;
    rows.push({ id: r['id'], command: r['command'], by: typeof raw['by'] === 'string' ? raw['by'] : name, ground,
      exit: typeof r['exit'] === 'number' ? r['exit'] : null, harnessOk: r['harnessOk'] === true, tests: typeof r['tests'] === 'number' ? r['tests'] : null,
      ...(r['kept'] === undefined ? {} : { kept: String(r['kept']) }) });
  }
  return rows;
}

const green = (r: Row): boolean => r.exit === 0 && r.harnessOk && r.tests !== 0 && r.kept === undefined;
/** What two grounds do not share, as `SISO_TIME_SCALE 4 / 8`. */
const differ = (a: Ground, b: Ground): string => Object.entries(a).flatMap(([k, v]) => {
  const other = Object.entries(b).find(([x]) => x === k)?.[1];
  return v === other ? [] : [`${k} ${v || '(none)'} / ${other === undefined || other === '' ? '(none)' : other}`];
}).join(', ');

export interface Joined { readonly commands: number; readonly bad: readonly string[] }
/** Every command of every feature, with two clean greens on `tree` and equal ground, or a line that names it and says what is wrong.
 *  One red run is enough for a line: a test that is green once and red once is not green. */
export function joinGreens(features: readonly Feature[], files: ReadonlyMap<string, string>, tree: string): Joined {
  const bad: string[] = [], runs = new Map<string, Row[]>(), seen = new Set<string>();
  for (const [name, text] of files) {
    const rows = readRows(name, text);
    if (typeof rows === 'string') { bad.push(rows); continue; }
    for (const r of rows) {
      if (seen.has(r.id)) continue;
      seen.add(r.id);
      runs.set(r.command, [...(runs.get(r.command) ?? []), r]);
    }
  }
  const how = (r: Row): string => (r.kept !== undefined ? `a kept pass, nothing ran: ${r.kept}`
    : `exit ${String(r.exit)}, ${String(r.tests)} tests${r.harnessOk ? '' : ', not all of them passed'}`);
  const said = (r: Row): string => `${r.by} (${how(r)})`;
  const commands = new Map<string, string[]>();
  for (const f of features) for (const c of unitsOf(f.verifier)) commands.set(c, [...(commands.get(c) ?? []), f.id]);
  for (const [command, ids] of commands) {
    const all = runs.get(command) ?? [], red = all.filter((r) => !green(r)), here = all.filter((r) => r.ground.tree === tree);
    const twice = here.some((r) => here.filter((x) => differ(r.ground, x.ground) === '').length > 1);
    const counts = [...new Set(here.map((r) => String(r.tests)))];
    const [a, b] = here, stray = all.find((r) => r.ground.tree !== tree);
    const why = red.length > 0 ? `not a clean green in ${red.map(said).join(', ')}`
      : counts.length > 1 ? `its greens did not run the same tests: ${here.map((r) => `${String(r.tests)} in ${r.by}`).join(', ')}`
      : twice ? '' : a && b ? `its greens ran on unlike ground: ${differ(a.ground, b.ground)}`
      : `${here.length} clean green on this commit, of the 2 it needs${stray ? `; ${stray.by} ran on another tree: ${stray.ground.tree}` : ''}`;
    if (why !== '') bad.push(`${command} (${ids.join(', ')}): ${why}`);
  }
  return { commands: commands.size, bad };
}
