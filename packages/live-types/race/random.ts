// Random edits of a real tree, the live checker against Microsoft's compiler from zero after each: node random.ts <program> <tree> <seed> <edits>
// About two edits in three break something. A row for each edit goes to stdout; the exit is 1 when any answer differed.
// <tree> can be several, with commas: worktrees of one repo, all in one program. Then half of the edits go to the path that another tree just
// changed, a tree also changes branch or is forgotten and asked again, and after each edit every other tree must still say what it said.
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { mapBounded } from '../../contract/contract.api.ts';
import { compiler, CONFIG, errorsIn, needed, run, TYPES } from './race.api.ts';

const [program = '', list = '', seed = '1', count = '20'] = process.argv.slice(2), MS = needed('MS'), trees = list.split(',');

/** The program over stdin: `edit <file>...` and `errors`. */
function live(): { line: () => Promise<string>; ask: (question: string) => Promise<string>; errors: () => Promise<string[]>; quit: () => void } {
  const p = spawn(program, ['stdio', CONFIG, ...(TYPES ? [TYPES] : [])], { cwd: trees[0], stdio: ['pipe', 'pipe', 'inherit'] });
  let have = Buffer.alloc(0), dead = false, wake = (): void => { /* nobody waits */ };
  p.stdout.on('data', (d: Buffer) => { have = Buffer.concat([have, d]); wake(); });
  p.on('exit', () => { dead = true; wake(); });
  const take = async (size: () => number): Promise<string> => {
    while (size() < 0 || have.length < size()) {
      if (dead) throw new Error('the live checker ended');
      await new Promise<void>((ok) => { wake = ok; });
    }
    const n = size(), text = have.subarray(0, n).toString();
    have = have.subarray(n);
    return text;
  };
  const line = (): Promise<string> => take(() => have.indexOf(10) + 1 || -1);
  const ask = (question: string): Promise<string> => { p.stdin.write(`${question}\n`); return line(); };
  const errors = async (): Promise<string[]> => { const n = Number((await ask('errors')).split(' ')[1]); return errorsIn(await take(() => n)); };
  return { line, ask, errors, quit: () => { p.stdin.write('quit\n'); } };
}

let state = Math.imul(Number(seed), 2654435761) >>> 0;
function rnd(): number {
  state = (state + 0x6d2b79f5) | 0;
  let t = Math.imul(state ^ (state >>> 15), 1 | state);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
const pick = <T>(all: readonly T[]): T | undefined => all[Math.floor(rnd() * all.length)];
const big = (): string => String(Math.floor(rnd() * 1e6));

/** Changes one random match, or nothing when there is none. */
function change(text: string, find: RegExp, to: (m: RegExpExecArray) => string): string {
  const m = pick([...text.matchAll(find)]);
  return m ? text.slice(0, m.index) + to(m) + text.slice(m.index + m[0].length) : text;
}
const BODY = /\)(?:: [\w<>[\] |.]+)? (?:=> )?\{\n/g, DECLARED = /export (const|function|class|interface|type) (\w+)/g;
const KINDS: Readonly<Record<string, (text: string) => string>> = {
  comment: (t) => change(t, /\n\n/g, () => `\n// live ${big()}\n\n`),
  'body: statement added': (t) => change(t, BODY, (m) => `${m[0]}  void ${big()};\n`),
  'body: value changed': (t) => change(t, /\b\d+\b(?=[;,)])/g, () => String(Math.floor(rnd() * 90) + 10)),
  'body: wrong assignment': (t) => change(t, BODY, (m) => `${m[0]}  const live: number = 'a'; void live;\n`),
  'export added': (t) => `${t}\nexport const live${big()} = { a: 1, b: 'x' };\n`,
  'export renamed': (t) => change(t, DECLARED, (m) => `${m[0]}Live`),
  'export taken away': (t) => change(t, DECLARED, (m) => m[0].slice('export '.length)),
  'signature: annotated type changed': (t) =>
    change(t, /\): (string|number|boolean)\b/g, () => `): ${pick(['string', 'number', 'boolean', 'bigint']) ?? ''}`),
  'signature: parameter added': (t) => change(t, /export function \w+\(/g, (m) => `${m[0]}live: number, `),
  'type: optional member added': (t) => change(t, /export interface \w+[^{\n]*\{/g, (m) => `${m[0]} readonly liveMember?: number;`),
  'type: needed member added': (t) => change(t, /export interface \w+[^{\n]*\{/g, (m) => `${m[0]} readonly liveMember: number;`),
  'type: member type changed': (t) =>
    change(t, /(\w+\??): (string|number|boolean)(?=[;,\n ])/g, (m) => `${m[1] ?? ''}: ${pick(['string', 'number', 'boolean', 'Date']) ?? ''}`),
  'type: member removed': (t) => change(t, /\n {2}(?:readonly )?\w+\??: [^\n{}()]+;(?=\n)/g, () => ''),
  'type: literal changed': (t) => change(t, /\| '([\w-]+)'/g, (m) => `| '${m[1] ?? ''}_x'`),
  'inferred: return changed': (t) => change(t, /=> ([\w.]+)(?=[;,)\n])/g, (m) => `=> String(${m[1] ?? ''})`),
  'inferred: value changed': (t) => change(t, /\n(?:export )?const \w+ = (?=[^\n]*;\n)/g, (m) => `${m[0]}1 as unknown as Date ?? `),
  'import: name dropped': (t) => change(t, /import (?:type )?\{ (\w+), /g, (m) => m[0].replace(`${m[1] ?? ''}, `, '')),
  'import: wrong path': (t) => change(t, /from '(\.[^']+)\.ts'/g, (m) => `from '${m[1] ?? ''}-live.ts'`),
  'import: added': (t) =>
    (t.includes("from 'node:os'") ? t : `import { cpus as liveCpus } from 'node:os';\n${t}\nexport const liveCount: number = liveCpus().length;\n`),
  'syntax error': (t) => (rnd() < 0.3 ? change(t, /\);\n/g, () => ';\n') : t),
};
const checker = live();
interface Edit { readonly file: string; readonly was: string | null; readonly to: string | null }
interface Lane { readonly tree: string; files: readonly string[]; hubs: readonly string[]; readonly open: Map<string, string | null>; want: string }
const read = (tree: string, f: string): string => readFileSync(join(tree, f), 'utf8');

/** The files of the project, and those that many others import: half of the edits go there. */
async function look(lane: Lane): Promise<void> {
  const own = (await compiler(MS, lane.tree, ['--listFilesOnly'])).out.split('\n').map((f) => f.trim()), top = `/${basename(lane.tree)}/`;
  const inTree = own.filter((f) => f.startsWith('/') && f.includes(top) && !f.includes('/node_modules/') && !f.includes('/.cache/'));
  lane.files = inTree.map((f) => f.slice(f.indexOf(top) + top.length));
  const uses = new Map<string, number>();
  for (const f of lane.files) {
    for (const m of read(lane.tree, f).matchAll(/from '(\.[^']+)'/g)) {
      const to = join(dirname(f), m[1] ?? '');
      uses.set(to, (uses.get(to) ?? 0) + 1);
    }
  }
  lane.hubs = lane.files.filter((f) => (uses.get(f) ?? 0) >= 8);
}
let at: Lane | undefined, last = '';
async function go(lane: Lane): Promise<string> {
  const line = at === lane ? '' : await checker.ask(`at ${lane.tree}`);
  at = lane;
  return line;
}
/** `null` is a file that is not there. */
async function put(lane: Lane, f: string, text: string | null): Promise<string> {
  if (text === null) rmSync(join(lane.tree, f)); else writeFileSync(join(lane.tree, f), text);
  await go(lane);
  return checker.ask(`edit ${f}`);
}
function next({ tree, files, hubs }: Lane, kind: string): Edit | null {
  const file = trees.length > 1 && last !== '' && rnd() < 0.5 ? last : pick(rnd() < 0.5 && hubs.length > 0 ? hubs : files);
  if (file === undefined || !existsSync(join(tree, file))) return null;
  const was = read(tree, file);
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
const git = async (tree: string, ...args: string[]): Promise<string> => {
  const r = await run('git', ['-C', tree, ...args], tree);
  if (r.code !== 0) throw new Error(`git ${args.join(' ')}: ${r.err}`);
  return r.out.trim();
};
const SWITCH = 'branch switch', AGAIN = 'forgotten and asked again';
const NAMES = [...Object.keys(KINDS), 'file deleted', 'file created', ...(trees.length > 1 ? [SWITCH, AGAIN] : [])];

process.stdout.write(await checker.line());
const lanes: Lane[] = trees.map((tree) => ({ tree, files: [], hubs: [], open: new Map(), want: '' })), times: number[] = [];
let done = 0, broken = 0, different = 0, compared = 0;
const say = (row: Record<string, unknown>): void => { process.stdout.write(`${JSON.stringify(row)}\n`); };
/** Microsoft's answer for the lane, and ours for all of them. */
async function compare(lane: Lane, row: Record<string, unknown>, text: string | null): Promise<void> {
  await go(lane);
  const mine = await checker.errors(), want = errorsIn((await compiler(MS, lane.tree)).out);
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
    if ((await checker.errors()).join('\n') !== other.want) { different += 1; say({ kind: 'another tree changed its answer', tree: basename(other.tree) }); }
  }
}
for (const lane of lanes) {
  await look(lane);
  const line = (await go(lane)).trim();
  if (lanes.length > 1) lane.want = (await checker.errors()).join('\n');
  if (lanes.length > 1) say({ tree: basename(lane.tree), line });
}
if (lanes.length > 1) for (const lane of lanes) await compare(lane, { kind: 'as it is', line: basename(lane.tree) }, null);
const heads = lanes.length > 1 ? await mapBounded(trees, 4, (tree) => git(tree, 'rev-parse', 'HEAD')) : [];
const clean = new Map(lanes.map((l) => [l, l.want]));
const undo = async (lane: Lane): Promise<void> => {
  for (const [f, was] of lane.open) await put(lane, f, was);
  lane.open.clear();
  await go(lane);
  const left = (await checker.errors()).join('\n');
  if (left !== clean.get(lane)) { different += 1; say({ kind: 'after undo', left: left.slice(0, 900) }); }
  lane.want = left;
};
async function turn(lane: Lane, kind: string): Promise<boolean> {
  if (kind === AGAIN) {
    await go(lane);
    await checker.ask(`drop ${lane.tree}`);
    at = undefined;
    await compare(lane, { kind, tree: basename(lane.tree), line: (await go(lane)).trim() }, null);
    return true;
  }
  if (kind === SWITCH) {
    await undo(lane);
    const from = await git(lane.tree, 'rev-parse', 'HEAD'), to = pick([...new Set(heads)].filter((h) => h !== from));
    if (to === undefined) return false;
    await git(lane.tree, 'checkout', '-q', '--detach', to);
    const files = (await git(lane.tree, 'diff', '--name-only', '--no-renames', from, to)).split('\n').filter((f) => /\.(?:[cm]?tsx?|json)$/.test(f));
    const line = (await checker.ask(`edit ${files.join(' ')}`)).trim();
    await look(lane);
    await compare(lane, { kind, tree: basename(lane.tree), files: files.length, line }, null);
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
for (let tries = 0; done < Number(count) && tries < 5000; tries++) {
  const always = lanes.length > 1 ? { 5: SWITCH, 10: AGAIN }[tries % 15] : undefined;
  const kind = always ?? pick(NAMES) ?? '', lane = lanes.length > 1 ? pick(lanes) : lanes[0];
  if (lane && await turn(lane, kind)) done += 1;
}
for (const lane of lanes) await undo(lane);
checker.quit();
const sorted = times.toSorted((a, b) => a - b);
const part = (p: number): string => String(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))]);
const all = lanes.length > 1 ? ` of ${compared} answers from ${lanes.length} trees` : '';
process.stdout.write(`seed ${seed}: ${done} edits, ${broken} with errors, ${different} different${all}; `
  + `median ${part(0.5)} ms, p90 ${part(0.9)}, slowest ${part(1)}\n`);
process.exitCode = different > 0 || done < Number(count) ? 1 : 0;
