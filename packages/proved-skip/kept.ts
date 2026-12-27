// What is written down of a green run, and of its admission: that the same command was green in the other worlds too (worlds.core.ts). A pass of a
// fixed world without an admission is only looked at. A file that is not whole answers nothing, and nothing is a no.
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { isRecord, parseJson, writeFileWhole } from '../contract/contract.api.ts';
import { keptPassHolds } from '../formal/cores.api.ts';
import { sha256, stateOf } from './inputs.ts';
import type { Input, RunShape } from './inputs.ts';

/** What said that a run passed, each as a sha256: the files of this slice, and the node and the recorder that ran them. */
export interface By { readonly rule: string; readonly toolchain: string }
export interface Kept extends By { readonly inputs: readonly Input[]; readonly record: string }
const NOBODY: By = { rule: '', toolchain: '' };
/** The record the core compares, in hex. A state that could not be read is written as zeros, which the core never lets stand. */
export const recordOf = (passed: boolean, inputs: readonly Input[], states: readonly (string | null)[]): string =>
  (passed ? '01' : '00') + inputs.map(([kind, name], i) =>
    sha256(`${kind}\t${name}`) + (typeof states[i] === 'string' ? sha256(states[i]) : '00'.repeat(32))).join('');
/** The state in row `i` of a record. */
const stateIn = (record: string, i: number): string => record.slice(66 + i * 128, 130 + i * 128);

const isInput = (x: unknown): x is Input => Array.isArray(x) && x.length === 2 && x.every((w) => typeof w === 'string');
const word = (x: unknown): string => typeof x === 'string' ? x : '';
function whole(file: string): (Kept & { readonly of: unknown }) | null {
  if (!existsSync(file)) return null;
  let read: unknown;
  try { read = parseJson(readFileSync(file, 'utf8')); } catch { return null; }
  if (!isRecord(read)) return null;
  const { inputs, record, of } = read;
  if (!Array.isArray(inputs) || !inputs.every(isInput) || typeof record !== 'string' || record.length !== 2 + inputs.length * 128) return null;
  return { inputs, record, of, rule: word(read['rule']), toolchain: word(read['toolchain']) };
}
const passFile = (store: string, key: string): string => join(store, `${key}.json`);
const admissionFile = (store: string, key: string): string => join(store, `${key}.admitted.json`);

/** A kept pass, or null. */
export const keptIn = (store: string, key: string): Kept | null => whole(passFile(store, key));
export const forget = (store: string, key: string): void => { rmSync(passFile(store, key), { force: true }); };
export const keep = (store: string, key: string, inputs: readonly Input[], states: readonly (string | null)[], by = NOBODY): void => {
  writeFileWhole(passFile(store, key), JSON.stringify({ inputs, record: recordOf(true, inputs, states), ...by }));
};
/** The node and the recorder of this run. */
export const toolchainOf = (recorder: string): string => sha256(JSON.stringify([process.version, process.arch, sha256(readFileSync(recorder))]));
/** Does the kept pass stand for `now`, the record of its inputs as they are, when `by` asks? The proved rule (packages/formal/cache-invalidation-core)
 *  says so. A pass that nobody signed, or with a state that could not be read, stands for nothing. */
export const stands = (kept: Kept, now: string, by: By): boolean => keptPassHolds({ input: sha256(kept.record), rule: kept.rule, toolchain: kept.toolchain,
  corrupt: kept.inputs.length === 0 || kept.inputs.some((_, i) => /^0+$/.test(stateIn(kept.record, i))), passed: kept.record.startsWith('01') },
{ input: sha256(now), ...by });
/** Each thing the kept run took from outside, and the state it had. */
export const sawOf = (kept: Kept): Map<string, string> => new Map(kept.inputs.map(([kind, name], i) => [`${kind}\t${name}`, stateIn(kept.record, i)]));

/** Writes down that `kept` was green in the other worlds, with what those runs looked at and this one did not: they were green on that as it was. */
export function admit(store: string, key: string, kept: Kept, others: readonly Kept[]): void {
  const own = sawOf(kept), theirs = others.flatMap((o) => o.inputs.map((input, i) => [input.join('\t'), [input, stateIn(o.record, i)]] as const));
  const more = new Map(theirs.filter(([n]) => !own.has(n)));
  const rows = [...more.values()];
  writeFileWhole(admissionFile(store, key), JSON.stringify({ of: sha256(kept.record), inputs: rows.map(([input]) => input),
    record: `01${rows.map(([[kind, name], state]) => sha256(`${kind}\t${name}`) + state).join('')}` }));
}
export const takeBack = (store: string, key: string): void => { rmSync(admissionFile(store, key), { force: true }); };
/** Why the kept pass was not shown to hold in the other worlds, or no longer is; empty when it is. */
export function notAdmitted(store: string, key: string, kept: Kept, run: RunShape): string[] {
  const said = whole(admissionFile(store, key));
  if (said === null) return ['not shown to be green where the clock is sped up'];
  if (said.of !== sha256(kept.record)) return ['another pass than this one was shown to be green where the clock is sped up'];
  const now = recordOf(true, said.inputs, said.inputs.map((i) => stateOf(i, run)));
  return said.inputs.filter((_, i) => stateIn(now, i) !== stateIn(said.record, i)).map((i) => `${i.join(' ')} (seen in another world)`);
}
