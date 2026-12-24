// Random edits of a real tree, the live checker against Microsoft's compiler from zero after each: node random.ts <program> <tree> <seed> <edits>
// About two edits in three break something. A row for each edit goes to stdout; the exit is 1 when any answer differed.
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { compiler, CONFIG, errorsIn, needed, TYPES } from './race.api.ts';

const [program = '', tree = '', seed = '1', count = '20'] = process.argv.slice(2), MS = needed('MS');

/** The program over stdin: `edit <file>...` and `errors`. */
function live(): { line: () => Promise<string>; ask: (question: string) => Promise<string>; errors: () => Promise<string[]>; quit: () => void } {
  const p = spawn(program, ['stdio', CONFIG, ...(TYPES ? [TYPES] : [])], { cwd: tree, stdio: ['pipe', 'pipe', 'inherit'] });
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
const NAMES = [...Object.keys(KINDS), 'file deleted', 'file created'];

const checker = live();
process.stdout.write(await checker.line());
const own = (await compiler(MS, tree, ['--listFilesOnly'])).out.split('\n').map((f) => f.trim());
const inTree = own.filter((f) => f.startsWith('/') && !f.includes('/node_modules/') && !f.includes('/.cache/')), top = `/${basename(tree)}/`;
const files = inTree.map((f) => f.slice(f.indexOf(top) + top.length));
const read = (f: string): string => readFileSync(join(tree, f), 'utf8');
// Half of the edits go to files that many others import.
const uses = new Map<string, number>();
for (const f of files) {
  for (const m of read(f).matchAll(/from '(\.[^']+)'/g)) {
    const to = join(dirname(f), m[1] ?? '');
    uses.set(to, (uses.get(to) ?? 0) + 1);
  }
}
const hubs = files.filter((f) => (uses.get(f) ?? 0) >= 8);

/** `null` is a file that is not there. */
async function put(f: string, text: string | null): Promise<string> {
  if (text === null) rmSync(join(tree, f)); else writeFileSync(join(tree, f), text);
  return checker.ask(`edit ${f}`);
}
interface Edit { readonly file: string; readonly was: string | null; readonly to: string | null }
function next(kind: string): Edit | null {
  const file = pick(rnd() < 0.5 && hubs.length > 0 ? hubs : files);
  if (file === undefined || !existsSync(join(tree, file))) return null;
  const was = read(file);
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

const open = new Map<string, string | null>(), times: number[] = [];
let done = 0, broken = 0, different = 0;
const say = (row: Record<string, unknown>): void => { process.stdout.write(`${JSON.stringify(row)}\n`); };
const undo = async (): Promise<void> => {
  for (const [f, was] of open) await put(f, was);
  open.clear();
  const left = await checker.errors();
  if (left.length > 0) { different += 1; say({ kind: 'after undo', left: left.slice(0, 5) }); }
};
for (let tries = 0; done < Number(count) && tries < 5000; tries++) {
  const kind = pick(NAMES) ?? '', edit = next(kind);
  if (!edit) continue;
  if (!open.has(edit.file)) open.set(edit.file, edit.was);
  const line = (await put(edit.file, edit.to)).trim(), ms = Number(/ ([\d.]+) ms/.exec(line)?.[1]);
  const mine = await checker.errors(), want = errorsIn((await compiler(MS, tree)).out);
  const extra = mine.filter((e) => !want.includes(e)), lost = want.filter((e) => !mine.includes(e)), same = extra.length + lost.length === 0;
  done += 1;
  times.push(ms);
  if (want.length > 0) broken += 1;
  if (!same) different += 1;
  const how = same ? {} : { extra: extra.slice(0, 6), lost: lost.slice(0, 6), text: edit.to };
  say({ kind, file: edit.file, errors: want.length, same, line, ...how });
  if (open.size >= 3 || rnd() < 0.5) await undo();
}
await undo();
checker.quit();
const sorted = times.toSorted((a, b) => a - b);
const at = (part: number): string => String(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * part))]);
process.stdout.write(`seed ${seed}: ${done} edits, ${broken} with errors, ${different} different; median ${at(0.5)} ms, p90 ${at(0.9)}, slowest ${at(1)}\n`);
process.exitCode = different > 0 || done < Number(count) ? 1 : 0;
