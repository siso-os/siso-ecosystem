// What a program did last time, kept with everything it read, and given back only when the proved rule says that nothing it read has changed.
// An answer is a folder: answer.json (what it was asked, its inputs with their states, how it ended, what it left behind), out, err, and
// one file for each file it wrote. Values of variables are never kept: only their hashes, under a key that lives in the store.
import { createHmac, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parseJson } from '../contract/contract.api.ts';
import { sha256, stateOf } from './measure/inputs.ts';
import type { Input, RunShape } from './measure/inputs.ts';

/** The start of a program: all that is known before it runs. */
export interface Start {
  readonly file: string; readonly args: readonly string[]; readonly cwd: string;
  readonly io: readonly string[]; readonly stdin: string; // the hash of what is sent to it, '' for nothing
  readonly env: Readonly<Record<string, string>>;
}
/** One path the program made, changed or removed, as it was when the program ended. */
export type Left = readonly [path: string, what: 'gone' | 'file' | 'folder' | 'link', mode: number, body: string];
export interface Answer {
  readonly schema: 'siso.recall/1'; readonly code: number;
  readonly inputs: readonly Input[]; readonly states: readonly string[]; readonly left: readonly Left[]; readonly ms: number;
}
/** Decides whether two records are the same: packages/proved-skip/core, the rule proved in Rattle. */
export type Holds = (kept: Buffer, now: Buffer) => boolean;

const LIMIT = 64 << 20, PER_START = 4;
const raw = (s: string): Buffer => Buffer.from(sha256(s), 'hex');
/** The bytes the core is asked with: 1, then for each input the hash of its name and the hash of its state (32 zeros: not known). */
export function record(inputs: readonly Input[], states: readonly (string | null)[]): Buffer {
  const rows = inputs.flatMap(([kind, name], i) => { const s = states[i] ?? null; return [raw(`${kind}\t${name}`), s === null ? Buffer.alloc(32) : raw(s)]; });
  return Buffer.concat([Buffer.from([1]), ...rows]);
}

export class Answers {
  readonly root: string;
  readonly #key: string;
  constructor(root: string) {
    this.root = root;
    mkdirSync(root, { recursive: true, mode: 0o700 });
    const at = join(root, 'key');
    if (!existsSync(at)) { try { writeFileSync(at, randomBytes(32).toString('hex'), { flag: 'wx', mode: 0o600 }); } catch { /* another process was first */ } }
    this.#key = readFileSync(at, 'utf8');
  }
  hide(value: string): string { return createHmac('sha256', this.#key).update(value).digest('hex'); }
  #folder(s: Start): string { return join(this.root, this.hide(JSON.stringify([s.file, s.args, s.cwd, s.io, s.stdin]))); }
  /** The state of an input now. A variable's is hidden before it goes anywhere. */
  state(input: Input, s: Start): string | null {
    const [kind, name] = input, run: RunShape = { sealed: false, env: s.env, command: [s.file, ...s.args] };
    if (kind === 'U') return `${process.getuid?.()}:${process.getgid?.()}:${process.umask()}`;
    const now = stateOf([kind, name], run);
    return now !== null && kind === 'V' ? this.hide(now) : now;
  }
  /** The kept answer whose every input is now as it was then, with its folder; null when there is none. */
  find(s: Start, holds: Holds): { readonly at: string; readonly answer: Answer } | null {
    const folder = this.#folder(s);
    if (!existsSync(folder)) return null;
    for (const name of readdirSync(folder).filter((n) => !n.startsWith('.'))) {
      const at = join(folder, name), answer = this.#read(at);
      if (answer !== null && holds(record(answer.inputs, answer.states), record(answer.inputs, answer.inputs.map((i) => this.state(i, s))))) return { at, answer };
    }
    return null;
  }
  #read(at: string): Answer | null {
    try {
      const v = parseJson(readFileSync(join(at, 'answer.json'), 'utf8'));
      return typeof v === 'object' && v !== null && 'schema' in v && v.schema === 'siso.recall/1' ? v as Answer : null;
    } catch { return null; } // removed while we looked
  }
  /** Keeps an answer whole or not at all. The name is its inputs' record, so the same run kept twice is kept once. */
  keep(s: Start, a: Answer, out: Buffer, err: Buffer): void {
    const folder = this.#folder(s), name = sha256(record(a.inputs, a.states)), to = join(folder, name);
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    if (existsSync(to)) return;
    const part = mkdtempSync(join(folder, '.new-'));
    writeFileSync(join(part, 'out'), out);
    writeFileSync(join(part, 'err'), err);
    const left = a.left.map(([path, what, mode, body], i): Left => { if (what !== 'file') return [path, what, mode, body]; writeFileSync(join(part, String(i)), Buffer.from(body, 'latin1')); return [path, what, mode, String(i)]; });
    writeFileSync(join(part, 'answer.json'), JSON.stringify({ ...a, left }));
    for (const old of readdirSync(folder).filter((n) => !n.startsWith('.')).slice(PER_START - 1)) rmSync(join(folder, old), { recursive: true, force: true });
    try { renameSync(part, to); } catch { rmSync(part, { recursive: true, force: true }); }
  }
}

/** All that is at `path` now, as an answer keeps it. null: something that cannot be kept (a socket, a very big file, another owner). */
export function whatIsAt(path: string): Left[] | null {
  const s = lstatSync(path, { throwIfNoEntry: false });
  if (s === undefined) return [[path, 'gone', 0, '']];
  const mode = s.mode & 0o7777;
  if (s.uid !== process.getuid?.() || (s.isFile() && (s.size > LIMIT || s.nlink > 1))) return null;
  if (s.isSymbolicLink()) return [[path, 'link', mode, readlinkSync(path)]];
  if (s.isFile()) return [[path, 'file', mode, readFileSync(path, 'latin1')]];
  if (!s.isDirectory()) return null;
  const inside = readdirSync(path).toSorted().map((n) => whatIsAt(join(path, n)));
  return inside.includes(null) ? null : [[path, 'folder', mode, ''], ...inside.flatMap((x) => x ?? [])];
}
/** Puts back what the program left behind. Its inputs held, so each path is now as the program found it. */
export function putBack(at: string, left: readonly Left[]): void {
  for (const [path, what] of left) {
    const s = lstatSync(path, { throwIfNoEntry: false });
    if (s !== undefined && !(what === 'folder' && s.isDirectory())) rmSync(path, { recursive: true, force: true });
  }
  for (const [path, what, mode, body] of left) {
    if (what === 'gone') continue;
    mkdirSync(what === 'folder' ? path : dirname(path), { recursive: true });
    if (what === 'file') writeFileSync(path, readFileSync(join(at, body)));
    if (what === 'link') symlinkSync(body, path);
  }
  for (const [path, what, mode] of left.toReversed()) if (what === 'file' || what === 'folder') chmodSync(path, mode);
}
