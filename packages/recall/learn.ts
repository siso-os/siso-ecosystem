// From the recorder's trace of one program to what an answer needs: its inputs as they were BEFORE it changed anything, and what it left.
// Whatever cannot be known makes the answer one that is never kept, with the reason.
import { lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { changedMeanwhile, readTrace, sha256 } from './measure/inputs.ts';
import type { Input } from './measure/inputs.ts';
import { whatIsAt } from './answers.ts';
import type { Answers, Left, Start } from './answers.ts';

export interface Learned { readonly inputs: readonly Input[]; readonly states: readonly string[]; readonly left: readonly Left[]; readonly lost: readonly string[] }
const TYPE: Readonly<Record<string, string>> = { 8: 'f', 4: 'd', a: 'l' }; // S_IFMT >> 12, in hex as the recorder writes it
const within = (p: string, d: string): boolean => p === d || p.startsWith(`${d}/`);

export function learn(folder: string, s: Start, store: Answers, own: string, startedAt: number, alone: boolean): Learned {
  const old = new Map<string, Buffer>(), listing = new Map<string, Buffer>(), wrote = new Map<string, string>(), first = new Map<string, string>();
  const cache = s.env['NODE_COMPILE_CACHE'], lines: string[] = [], lost = new Set<string>();
  for (const l of readFileSync(join(folder, 'trace'), 'utf8').split('\n')) {
    const [kind = '', state = '', name] = l.split('\t');
    if (name === undefined || (cache !== undefined && cache !== '' && within(name, cache))) continue;
    if (kind === 'Z') { old.set(resolve(name), readFileSync(join(folder, state))); continue; }
    if (kind === 'Y') { listing.set(resolve(name), readFileSync(join(folder, state))); continue; }
    lines.push(l);
    if (kind === 'B') lost.add('is a server'); // its port is another one each time
    if ('OSLAXDIWK'.includes(kind)) { const p = resolve(name); if (kind === 'W' && !wrote.has(p)) wrote.set(p, state); if (!first.has(p)) first.set(p, state); }
  }
  const run = { sealed: false, env: s.env, command: [s.file, ...s.args] }, read = readTrace(lines.join('\n'), run);
  // For a whole test a change to what was there before is the end of it. Here the old bytes were set aside, so it is an input like any other.
  for (const l of read.lost) if (!l.startsWith('changes what was there before: ')) lost.add(l);
  if (s.stdin !== '' && /(?:^|\/)(?:ba|da|z)?sh$/.test(s.file)) lost.add('is a shell that may take its script from what it is sent');
  const device = (p: string): boolean => p.startsWith('/dev/') || p.startsWith('/proc/');
  const tops = [...wrote.keys()].filter((p) => !device(p)).toSorted();
  const under = (p: string): boolean => { for (let d = p; d !== '/'; d = dirname(d)) if (wrote.has(d)) return true; return false; };
  // Every path it changed is an input too: the answer can only be put back over what was there then.
  const inputs = new Map(read.inputs.map((i) => [i.join('\t'), i]));
  for (const p of tops) if (![...inputs.keys()].some((k) => k.endsWith(`\t${p}`)) && !made(p)) inputs.set(`O\t${p}`, ['O', p]);
  function made(p: string): boolean { for (let d = dirname(p); d !== '/'; d = dirname(d)) if (wrote.get(d) === '-') return true; return false; }
  inputs.set('U\t', ['U', '']);
  const states: string[] = [];
  for (const i of inputs.values()) {
    const [kind, p] = i;
    const now = (): string | null => {
      if (kind === 'U' || kind === 'V' || kind === 'H') return store.state(i, s);
      if (listing.has(p) && (kind === 'O' || kind === 'D') || under(p)) return before(kind, p);
      const st = lstatSync(p, { throwIfNoEntry: false });
      if (!alone && st !== undefined && !device(p) && st.ctimeMs > startedAt - 10) { lost.add(`changed by something else while it ran: ${p}`); return null; }
      return store.state(i, s);
    };
    const state = now();
    if (state === null) lost.add(`the state of an input is not known: ${kind} ${p}`);
    states.push(state ?? '');
  }
  /** What the state was before the program changed it, in the words of inputs.ts `stateOf`. */
  function before(kind: string, p: string): string | null {
    const was = first.get(p) ?? '?';
    if (was === '-') return '-';
    const [type = '', mode = '', size = ''] = was.split(':'), at = lstatSync(p, { throwIfNoEntry: false }), up = statSync(dirname(p), { throwIfNoEntry: false }), k = TYPE[type];
    if (kind === 'M' || k === undefined || (at !== undefined && at.uid !== process.getuid?.()) || at?.isSymbolicLink() || (up !== undefined && realpathSync(dirname(p)) !== dirname(p)) || up === undefined) return null;
    const m = `${k}${mode}:${process.getuid?.()}:${process.getgid?.()}`;
    if (kind === 'A') return m;
    if (kind === 'S' || kind === 'L') return k === 'f' ? `${m}:${size}` : k === 'd' ? m : null;
    if (k === 'd') { const l = listing.get(p); return l === undefined ? at?.isDirectory() ? store.state([kind, p], s) : null : `${m}:${sha256(names(l))}`; }
    const bytes = old.get(p);
    return k === 'f' && bytes !== undefined ? `${m}:${sha256(bytes)}` : null;
  }
  // What was there and is another now, and this program did not write it: somebody else did, while it ran.
  for (const p of changedMeanwhile({ ...read, inputs: read.inputs.filter(([kind, p]) => !under(p) && !(listing.has(p) && (kind === 'O' || kind === 'D' || kind === 'M'))) })) if (!device(p)) lost.add(`changed by something else while it ran: ${p}`);
  const left: Left[] = [];
  for (const p of tops) {
    if (left.some(([q]) => q === p)) continue;
    if (!within(p, own)) { lost.add(`writes outside the test's own folder: ${p}`); continue; }
    if (/(?:^|\/)(?:index|index\.lock)$/.test(p) && p.includes('.git/')) { lost.add('writes a git index, which holds file numbers and times'); continue; }
    const was = wrote.get(p) ?? '-', folderBefore = was.startsWith('4:'), now = whatIsAt(p);
    if (now === null) { lost.add(`leaves something that cannot be kept: ${p}`); continue; }
    if (folderBefore && now[0]?.[1] !== 'folder') { lost.add(`removes or moves a folder that was there: ${p}`); continue; }
    left.push(...(folderBefore ? now.slice(0, 1) : now));
  }
  return { inputs: [...inputs.values()], states, left, lost: [...lost] };
}
/** The recorder's old listing (type and name, each ended by a zero) in the words of `stateOf`: name, zero, type; sorted; one a line. */
function names(l: Buffer): string {
  return l.toString().split('\0').filter((e) => e !== '').map((e) => `${e.slice(1)}\0${e[0]}`).toSorted().join('\n');
}
