// The rules of random.ts, with everything outside this file asked of a World: which edit comes next, what is compared and what is undone.
import { basename, dirname, join } from 'node:path';
import { mapBounded } from '../../../contract/contract.api.ts';
import { dice, kindsOf } from './kinds.ts';

/** Paths are whole. `null` is a file that is not there. */
export interface World {
  /** The checker's first line, its answer to `at`, `edit` and `drop`, and its errors in the tree it is at. */
  readonly line: () => Promise<string>; readonly ask: (question: string) => Promise<string>; readonly errors: () => Promise<string[]>;
  readonly quit: () => void;
  /** Microsoft's compiler: the errors of a tree from zero, and its files. */
  readonly truth: (tree: string) => Promise<string[]>; readonly files: (tree: string) => Promise<string[]>;
  readonly git: (tree: string, ...args: string[]) => Promise<string>;
  readonly read: (path: string) => string; readonly has: (path: string) => boolean; readonly write: (path: string, text: string | null) => void;
  readonly say: (text: string) => void;
}
interface Edit { readonly file: string; readonly was: string | null; readonly to: string | null }
interface Lane { readonly tree: string; files: readonly string[]; hubs: readonly string[]; readonly open: Map<string, string | null>; want: string }

/** Is every answer right after `count` random edits? */
export async function randomEdits(w: World, trees: readonly string[], seed: number, count: number): Promise<boolean> {
  const { rnd, pick, big } = dice(seed), KINDS = kindsOf({ rnd, pick, big });

  /** The files of the project, and those that many others import: half of the edits go there. */
  async function look(lane: Lane): Promise<void> {
    const own = (await w.files(lane.tree)).map((f) => f.trim()), top = `/${basename(lane.tree)}/`;
    const inTree = own.filter((f) => f.startsWith('/') && f.includes(top) && !f.includes('/node_modules/') && !f.includes('/.cache/'));
    lane.files = inTree.map((f) => f.slice(f.indexOf(top) + top.length));
    const uses = new Map<string, number>();
    for (const f of lane.files) {
      for (const m of w.read(join(lane.tree, f)).matchAll(/from '(\.[^']+)'/g)) {
        const to = join(dirname(f), m[1] ?? '');
        uses.set(to, (uses.get(to) ?? 0) + 1);
      }
    }
    lane.hubs = lane.files.filter((f) => (uses.get(f) ?? 0) >= 8);
  }
  let at: Lane | undefined, last = '';
  async function go(lane: Lane): Promise<string> {
    const line = at === lane ? '' : await w.ask(`at ${lane.tree}`);
    at = lane;
    return line;
  }
  /** `null` is a file that is not there. */
  async function put(lane: Lane, f: string, text: string | null): Promise<string> {
    w.write(join(lane.tree, f), text);
    await go(lane);
    return w.ask(`edit ${f}`);
  }
  function next({ tree, files, hubs }: Lane, kind: string): Edit | null {
    const file = trees.length > 1 && last !== '' && rnd() < 0.5 ? last : pick(rnd() < 0.5 && hubs.length > 0 ? hubs : files);
    if (file === undefined || !w.has(join(tree, file))) return null;
    const was = w.read(join(tree, file));
    if (kind === 'file deleted') return { file, was, to: null };
    if (kind === 'file created') {
      const name = pick([...was.matchAll(/export (?:const|function|class) (\w+)/g)])?.[1];
      if (name === undefined) return null;
      const to = `import { ${name} } from './${basename(file)}';\nexport const liveNew${rnd() < 0.5 ? '' : ': number'} = ${name};\n`;
      return { file: join(dirname(file), `live-new-${big()}.ts`), was: null, to };
    }
    const to = KINDS[kind]?.(was) ?? was;
    return to === was ? null : { file, was, to };
  }
  const SWITCH = 'branch switch', AGAIN = 'forgotten and asked again';
  const NAMES = [...Object.keys(KINDS), 'file deleted', 'file created', ...(trees.length > 1 ? [SWITCH, AGAIN] : [])];

  w.say(await w.line());
  const lanes: Lane[] = trees.map((tree) => ({ tree, files: [], hubs: [], open: new Map(), want: '' })), times: number[] = [];
  let done = 0, broken = 0, different = 0, compared = 0;
  const say = (row: Record<string, unknown>): void => { w.say(`${JSON.stringify(row)}\n`); };
  /** Microsoft's answer for the lane, and ours for all of them. */
  async function compare(lane: Lane, row: Record<string, unknown>, text: string | null = null): Promise<void> {
    await go(lane);
    const mine = await w.errors(), want = await w.truth(lane.tree);
    const extra = mine.filter((e) => !want.includes(e)), lost = want.filter((e) => !mine.includes(e)), same = extra.length + lost.length === 0;
    lane.want = want.join('\n');
    compared += 1;
    if (want.length > 0) broken += 1;
    if (!same) different += 1;
    const how = same ? {} : { extra: extra.slice(0, 6), lost: lost.slice(0, 6), text };
    const { line, ...head } = row;
    say({ ...head, errors: want.length, same, line, ...how });
    for (const other of lanes.filter((l) => l !== lane)) {
      await go(other);
      compared += 1;
      if ((await w.errors()).join('\n') !== other.want) { different += 1; say({ kind: 'another tree changed its answer', tree: basename(other.tree) }); }
    }
  }
  for (const lane of lanes) {
    await look(lane);
    const line = (await go(lane)).trim();
    if (lanes.length > 1) lane.want = (await w.errors()).join('\n');
    if (lanes.length > 1) say({ tree: basename(lane.tree), line });
  }
  if (lanes.length > 1) for (const lane of lanes) await compare(lane, { kind: 'as it is', line: basename(lane.tree) });
  const heads = lanes.length > 1 ? await mapBounded(trees, 4, (tree) => w.git(tree, 'rev-parse', 'HEAD')) : [];
  const clean = new Map(lanes.map((l) => [l, l.want]));
  const undo = async (lane: Lane): Promise<void> => {
    for (const [f, was] of lane.open) await put(lane, f, was);
    lane.open.clear();
    await go(lane);
    const left = (await w.errors()).join('\n');
    if (left !== clean.get(lane)) { different += 1; say({ kind: 'after undo', left: left.slice(0, 900) }); }
    lane.want = left;
  };
  async function turn(lane: Lane, kind: string): Promise<boolean> {
    if (kind === AGAIN) {
      await w.ask(`drop ${lane.tree}`);
      at = undefined;
      await compare(lane, { kind, tree: basename(lane.tree), line: (await go(lane)).trim() });
      return true;
    }
    if (kind === SWITCH) {
      await undo(lane);
      const from = await w.git(lane.tree, 'rev-parse', 'HEAD'), to = pick([...new Set(heads)].filter((h) => h !== from));
      if (to === undefined) return false;
      await w.git(lane.tree, 'checkout', '-q', '--detach', to);
      const files = (await w.git(lane.tree, 'diff', '--name-only', '--no-renames', from, to)).split('\n').filter((f) => /\.(?:[cm]?tsx?|json)$/.test(f));
      const line = (await w.ask(`edit ${files.join(' ')}`)).trim();
      await look(lane);
      await compare(lane, { kind, tree: basename(lane.tree), files: files.length, line });
      clean.set(lane, lane.want);
      return true;
    }
    const edit = next(lane, kind);
    if (!edit) return false;
    if (!lane.open.has(edit.file)) lane.open.set(edit.file, edit.was);
    last = edit.file;
    const line = (await put(lane, edit.file, edit.to)).trim();
    times.push(Number(/ ([\d.]+) ms/.exec(line)?.[1]));
    await compare(lane, { kind, ...(lanes.length > 1 ? { tree: basename(lane.tree) } : {}), file: edit.file, line }, edit.to);
    if (lane.open.size >= 3 || rnd() < 0.5) await undo(lane);
    return true;
  }
  for (let tries = 0; done < count && tries < 5000; tries++) {
    const always = lanes.length > 1 ? { 5: SWITCH, 10: AGAIN }[tries % 15] : undefined;
    const kind = always ?? pick(NAMES) ?? '', lane = lanes.length > 1 ? pick(lanes) : lanes[0];
    if (lane && await turn(lane, kind)) done += 1;
  }
  for (const lane of lanes) await undo(lane);
  w.quit();
  const sorted = times.toSorted((a, b) => a - b);
  const part = (p: number): string => String(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))]);
  const all = lanes.length > 1 ? ` of ${compared} answers from ${lanes.length} trees` : '';
  w.say(`seed ${seed}: ${done} edits, ${broken} with errors, ${different} different${all}; `
    + `median ${part(0.5)} ms, p90 ${part(0.9)}, slowest ${part(1)}\n`);
  return different === 0 && done === count;
}
