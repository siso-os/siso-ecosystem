// SPDX-License-Identifier: MIT
// Who of the changes that wait to land may start which check, and who may land. The rule is formal/landing-core, proved in Rattle; this file only
// turns names into numbers and back. Ask it under the one lock of all doors, with main read inside that lock.
//
// What the shell does in more than one action, and may stand still or die between:
//   ask / start a check             count it as running from the moment you ask. Late, it ends on files that are gone, and the core says `end`.
//   look at main / ask for a merge  NOT CLOSED: GitHub takes the change's commit and never main's. A landing by another door in that gap puts files on
//                                   main that nobody checked. The next look at main catches it: it is not what we `promised`, so `check it now`.
//   ask for a merge / see its end   write `asked` before you ask. Who asked may die and the merge still comes: nobody else lands until its end is seen.
//   merge / read main               keep the lock until you have written `promised` and read main. Whoever finds `asked` afterwards does it for you.
//   hold the lock / go on           the lock is a process's as long as it lives, however long it stands still. No time limit gives it to a second one.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isRecord } from '../contract/contract.api.ts';

/** One change that waits. Files are always git tree ids. `overtaken`: how often another landed before it while it stood in the line. */
export interface WaitingChange { readonly pr: number; readonly commit: string; readonly repair: boolean; readonly overtaken: number }
/**
 * One check, with the files it stands on and the files that main has with it. All of them, never only the newest of a commit.
 * `first`: the commit's own whole check. `cannot`: it does not merge with those files.
 */
export interface LineCheck {
  readonly commit: string; readonly first: boolean; readonly on: string; readonly makes: string;
  readonly state: 'running' | 'green' | 'red' | 'cannot' | 'died';
}
export interface LineFacts {
  readonly main: string;
  /** The newest answer of main's whole check is red: only repairs land. */
  readonly red: boolean;
  /** You hold the lock. */
  readonly held: boolean;
  /**
   * Somebody asked for the merge of the first of `line`, and nobody has seen yet how that ended. Write it down before you ask, and clear it when
   * the change is merged, is closed or has a newer commit. It outlives who asked: a merge that was asked for may still come. Until then keep that
   * change first in the line; no other lands.
   */
  readonly asked?: boolean;
  readonly room: number;
  /** First checks of others that wait for a place. */
  readonly waiting: number;
  readonly line: readonly WaitingChange[];
  readonly checks: readonly LineCheck[];
  /** What main should have since the last landing by this line. Has it other files, by whatever door, then they are checked at once. */
  readonly promised?: string;
}
/**
 * `land`: `files` is what main must have afterwards. `lock`: it could land: take the lock, see how an open merge ended, and ask again.
 * `check`, `first`, `guess`, `beside`: a check on `files` is wanted, and starts when `now`.
 * `runs`, `behind`, `main-red`, `first-runs`: nothing to do. `red`: its own check is red.
 */
const WORDS = ['', 'land', 'lock', 'runs', 'check', 'first', 'guess', 'beside', 'behind', 'main-red', 'first-runs', 'red'] as const;
export type LineWord = Exclude<(typeof WORDS)[number], ''>;
export interface LineAnswer {
  /** `check it now`: a check that makes main's files is wanted, and has its place. */
  readonly main: 'fine' | 'check it now' | 'check it, no room';
  readonly line: readonly { readonly pr: number; readonly commit: string; readonly word: LineWord; readonly now: boolean; readonly files: string }[];
  /** Running checks that can no longer help, or stand in the way of a first check. */
  readonly end: readonly LineCheck[];
}

interface Core { readonly memory: { readonly buffer: ArrayBuffer }; room(n: number): number; ask(at: number, n: number): bigint }
/** What we use of the global `WebAssembly`: Node's types leave it out. */
interface Wasm {
  readonly Module: new (bytes: Uint8Array) => unknown;
  readonly Instance: new (module: unknown, imports: Readonly<Record<string, never>>) => { readonly exports: unknown };
}
const isWasm = (x: unknown): x is Wasm => typeof x === 'object' && x !== null && 'Module' in x && 'Instance' in x;
const isCore = (x: unknown): x is Core => isRecord(x) && typeof x['room'] === 'function' && typeof x['ask'] === 'function' && isRecord(x['memory']);
let core: Core | undefined;
function load(): Core {
  const wasm: unknown = Reflect.get(globalThis, 'WebAssembly');
  if (!isWasm(wasm)) throw new Error('landing-line: this Node has no WebAssembly');
  const { exports } = new wasm.Instance(new wasm.Module(readFileSync(join(import.meta.dirname, '../formal/landing-core/landing.wasm'))), {});
  if (!isCore(exports)) throw new Error('landing-line: landing.wasm is not the core');
  return exports;
}
/** The rule's answer in bytes, for a question in bytes (formal/landing-core/src/main.rt says how they are laid out). */
export function askLandingCore(question: Uint8Array): Uint8Array {
  core ??= load();
  const at = core.room(question.length);
  new Uint8Array(core.memory.buffer, at, question.length).set(question);
  const said = core.ask(at, question.length);
  return new Uint8Array(core.memory.buffer, Number(said >> 32n), Number(said & 0xffffffffn)).slice();
}

const STATES = { died: 1, red: 2, cannot: 2, running: 3, green: 4 } as const;
const low = (n: number): [number, number] => [n % 256, Math.floor(n / 256)];
const small = (n: number): number => Math.max(0, Math.min(255, Math.floor(n)));

export function landingLine(facts: LineFacts): LineAnswer {
  const ids = new Map<string, number>(), names: string[] = [];
  const id = (kind: 'c' | 'f', name: string): [number, number] => {
    const key = kind + name;
    let n = ids.get(key);
    if (n === undefined) {
      n = names.length;
      if (n > 65_535) throw new Error('landing-line: more than 65,535 commits and trees in one question');
      ids.set(key, n);
      names.push(name);
    }
    return low(n);
  };
  const { line, checks, promised } = facts, main = id('f', facts.main);
  const answer = askLandingCore(Uint8Array.from([
    ...main, facts.red ? 1 : 0, (facts.held ? 1 : 0) + (facts.asked === true ? 2 : 0), small(facts.room), facts.waiting > 0 ? 1 : 0,
    ...(promised === undefined ? main : id('f', promised)), ...low(line.length), ...low(checks.length),
    ...line.flatMap((c) => [...id('c', c.commit), c.repair ? 1 : 0, small(c.overtaken)]),
    ...checks.flatMap((c) => [...id('c', c.commit), c.first ? 1 : 0, ...id('f', c.on), ...id('f', c.makes), STATES[c.state]]),
  ]));
  if (answer.length !== 1 + 4 * line.length + checks.length) throw new Error('landing-line: the core did not take the question');
  const at = (i: number): number => answer[i] ?? 0;
  return {
    main: at(0) === 0 ? 'fine' : at(0) === 1 ? 'check it now' : 'check it, no room',
    line: line.map((c, i) => {
      const from = 1 + 4 * i, word = WORDS[at(from)], files = names[at(from + 2) + 256 * at(from + 3)];
      if (word === undefined || word === '' || files === undefined) throw new Error('landing-line: the core said a word that is not known');
      return { pr: c.pr, commit: c.commit, word, now: at(from + 1) === 1, files };
    }),
    end: checks.filter((_, k) => at(1 + 4 * line.length + k) === 1),
  };
}
