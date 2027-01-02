// The gate on the gate: put a known mistake into a copy of the app and the walk has to find it, on that screen, for that reason.
// Your own files are never changed. A screen with no plant is a screen the walk has never been seen to fail on.
import { cpSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join, relative } from 'node:path';
import type { Parsed } from '../../contract/index.ts';
import { err, ok } from '../../contract/index.ts';
import { field, mapBounded } from '../../contract/contract.api.ts';
import type { ScreenMap } from './map.core.ts';
import type { WalkKind, WalkReport } from './walk.ts';

/** One mistake: in `file`, `search` (there exactly once) becomes `replace`, and `screen` must then show `fault`. */
export interface ScreenPlant {
  readonly id: string; readonly screen: string; readonly file: string; readonly search: string; readonly replace: string; readonly fault: WalkKind;
}
const FAULTS: readonly WalkKind[] = ['blank', 'words-on-words', 'cut-off', 'off-centre', 'mostly-empty', 'not-opened', 'never-came', 'known-is-gone'];

export function parseScreenPlants(raw: unknown): Parsed<readonly ScreenPlant[]> {
  if (!Array.isArray(raw) || raw.length === 0) return err('screen plants are a list, and an empty one proves nothing');
  const out: ScreenPlant[] = [];
  for (const [i, row] of raw.entries()) {
    const [id, screen, file, search, replace] = ['id', 'screen', 'file', 'search', 'replace'].map((k) => field(row, k));
    const fault = FAULTS.find((f) => f === field(row, 'fault'));
    if (typeof id !== 'string' || typeof screen !== 'string' || typeof file !== 'string' || typeof search !== 'string' || typeof replace !== 'string') {
      return err(`plant ${i + 1}: id, screen, file, search and replace are all text`);
    }
    if (fault === undefined) return err(`plant "${id}": "fault" is one of ${FAULTS.join(', ')}`);
    if (search === '' || search === replace) return err(`plant "${id}" changes nothing`);
    if (isAbsolute(file) || relative('.', file).startsWith('..')) return err(`plant "${id}": "file" is inside the app`);
    if (out.some((p) => p.id === id)) return err(`plant "${id}" is there twice`);
    out.push({ id, screen, file, search, replace, fault });
  }
  return ok(out);
}

export interface PlantRow { readonly id: string; readonly status: 'caught' | 'missed' | 'wrong-reason' | 'unfit'; readonly detail: string }
export interface PlantReport {
  readonly ok: boolean;
  readonly rows: readonly PlantRow[];
  /** Screens no plant is meant for. */
  readonly unplanted: readonly string[];
  /** What the walk said of the app as it is; it has to be clean. */
  readonly before: WalkReport;
}
export interface PlantOptions {
  /** The app's folder. Each plant gets a copy of it. */
  readonly app: string;
  readonly map: ScreenMap;
  readonly plants: readonly ScreenPlant[];
  /** Serve the app in `dir` and walk these screens of it. Take your server down before you answer. */
  readonly walk: (dir: string, screens: readonly string[]) => Promise<WalkReport>;
  readonly atOnce?: number;
}

function judge(plant: ScreenPlant, report: WalkReport): PlantRow {
  const seen = report.screens.find((s) => s.id === plant.screen)?.faults ?? [];
  if (seen.some((f) => f.kind === plant.fault)) return { id: plant.id, status: 'caught', detail: seen.find((f) => f.kind === plant.fault)?.line ?? '' };
  // A walk that goes red for another reason was lucky, and luck does not come back for the real bug.
  return seen.length === 0
    ? { id: plant.id, status: 'missed', detail: `"${plant.screen}" passed with the mistake in it` }
    : { id: plant.id, status: 'wrong-reason', detail: `wanted ${plant.fault}, got ${seen.map((f) => f.kind).join(', ')}` };
}

export async function provePlants(o: PlantOptions): Promise<PlantReport> {
  const box = realpathSync(mkdtempSync(join(tmpdir(), 'screen-plants-')));
  const copy = (name: string): string => {
    const dir = join(box, name);
    cpSync(o.app, dir, { recursive: true, filter: (from) => !['node_modules', '.git'].includes(basename(from)) });
    return dir;
  };
  const one = async (plant: ScreenPlant, i: number): Promise<PlantRow> => {
    if (!o.map.screens.some((s) => s.id === plant.screen)) return { id: plant.id, status: 'unfit', detail: `"${plant.screen}" is not on the map` };
    const dir = copy(`plant-${i}`), file = join(dir, plant.file), was = readFileSync(file, 'utf8'), times = was.split(plant.search).length - 1;
    if (times !== 1) return { id: plant.id, status: 'unfit', detail: `its text is in ${plant.file} ${times} times, not once` };
    writeFileSync(file, was.replace(plant.search, () => plant.replace));
    return judge(plant, await o.walk(dir, [plant.screen]));
  };
  try {
    const before = await o.walk(copy('as-it-is'), o.map.screens.map((s) => s.id));
    // On an app that already fails, every plant would look caught.
    const rows = before.ok ? await mapBounded(o.plants, o.atOnce ?? 2, one) : [];
    const unplanted = o.map.screens.map((s) => s.id).filter((id) => !o.plants.some((p) => p.screen === id));
    return { ok: before.ok && rows.length > 0 && unplanted.length === 0 && rows.every((r) => r.status === 'caught'), rows, unplanted, before };
  } finally { rmSync(box, { recursive: true, force: true }); }
}
