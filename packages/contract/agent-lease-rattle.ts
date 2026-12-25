// agent-lease-rattle: who may write where, among agents that know nothing of each other. A lease holds one file or folder for one owner until it
// ends or is given back. The proved core (formal/agent-lease-core) decides; here names become numbers and the book is kept. Save the book that an
// answer brings before anybody is told, with a compare-and-swap: two answers to the same book are two books.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { invariant } from './assert.ts';
import { lowFirst, provedCore } from './bounded.ts';

/** `path`: a file, or a folder with all that lies beneath it. `id` was never the one of another lease and never will be. */
export interface AgentLease { readonly id: number; readonly owner: string; readonly path: string; readonly until: number }
/** `clock` and `epoch` only go up. */
export interface LeaseBook { readonly clock: number; readonly epoch: number; readonly leases: readonly AgentLease[] }
export const EMPTY_BOOK: LeaseBook = { clock: 0, epoch: 0, leases: [] };
export type LeaseSaid =
  | { readonly said: 'yes'; readonly lease: AgentLease; readonly book: LeaseBook }
  /** `by` runs, is of another owner, and shares a file with what was asked for. */
  | { readonly said: 'taken'; readonly by: AgentLease; readonly book: LeaseBook }
  /** Nobody has a running lease of that id under that name: it ended, was given back, or is somebody else's. */
  | { readonly said: 'not-yours'; readonly book: LeaseBook };

export const askLeaseCore = provedCore(() => readFileSync(join(import.meta.dirname, '../formal/agent-lease-core/agent-lease.wasm')));

function whole(n: number): number[] {
  invariant(Number.isSafeInteger(n) && n >= 0, `lease: ${n} is not a whole number`);
  return lowFirst(n, 7);
}
/** `op`: 0 the last lease of `leases` is asked for, 1 lease `of` is to run on, 2 it is given back. */
export function leaseQuestion(op: number, b: LeaseBook, leases: readonly AgentLease[], owner: string, of: number, now: number, ttlMs: number): number[] {
  const owners = [...new Set([owner, ...leases.map((l) => l.owner)])];
  const rows = leases.flatMap((l) => {
    const path = Buffer.from(l.path);
    return [owners.indexOf(l.owner), l.id, l.until].flatMap(whole).concat(lowFirst(path.length, 2), ...path);
  });
  return [op, ...[0, of, b.clock, now, ttlMs, b.epoch].flatMap(whole), ...lowFirst(leases.length, 2), ...rows];
}
function ask(op: number, b: LeaseBook, leases: readonly AgentLease[], owner: string, of: number, now: number, ttlMs: number): LeaseSaid {
  const said = Buffer.from(askLeaseCore(leaseQuestion(op, b, leases, owner, of, now, ttlMs)));
  invariant(said.length === 17 + 7 * leases.length, 'lease: the core did not take the question');
  const number = (at: number): number => said.readUIntLE(at, 6) + said.readUInt8(at + 6) * 2 ** 48;
  const word = said.readUInt8(0), clock = number(3), epoch = number(10), which = said.readUInt16LE(1);
  const after = leases.map((l, k) => ({ ...l, id: l.id === 0 ? epoch : l.id, until: number(17 + 7 * k) }));
  const book = { clock, epoch, leases: after.filter((l) => l.until > clock) }, lease = after[which];
  if (lease === undefined) return { said: 'not-yours', book };
  return word === 0 ? { said: 'yes', lease, book } : { said: 'taken', by: lease, book };
}

/** `path` for `owner` alone, from `now` on for `ttlMs`. */
export function claimLease(b: LeaseBook, owner: string, path: string, now: number, ttlMs: number): LeaseSaid {
  invariant(path.split('/').every((part) => part !== '' && part !== '.' && part !== '..'), `lease: ${path} is not a plain path`);
  invariant(ttlMs > 0, 'lease: a lease must run for some time');
  return ask(0, b, [...b.leases, { id: 0, owner, path, until: 0 }], owner, 0, now, ttlMs);
}
/** The lease runs for `ttlMs` from `now` on, or longer if it did already. One that ended is claimed again, not renewed. */
export const renewLease = (b: LeaseBook, owner: string, id: number, now: number, ttlMs: number): LeaseSaid => ask(1, b, b.leases, owner, id, now, ttlMs);
/** The path is free at once. */
export const releaseLease = (b: LeaseBook, owner: string, id: number, now: number): LeaseSaid => ask(2, b, b.leases, owner, id, now, 0);
