// Bounded-exhaustive differential pass (Frontier-3 U1/E4): every command sequence up to depth 5 over a small alphabet
// that carries the boundary values (a 1-cent tip, an unknown room, a resend of the previous command id), run against
// the system and the reference model in lockstep. No seeds, no luck: the 11-action alphabet at depth 5 is 161,050 steps,
// measured at about 400k steps a second, and every counterexample it returns is the shortest one (breadth by depth).
// The oracle is either the model (compare outcome and state every step) or the invariants alone, so a test can show
// what the model catches that the invariants never see.
import { must, parseCents } from '../contract/index.ts';
import { requireRuns, VACUOUS } from '../contract/contract.api.ts';
import { newSession, stamp, violations } from './demo-session-core.ts';
import { divergence, modelReduce } from './model.ts';
import type { MonotonicMs } from '../contract/index.ts';
import type { Command, CommandDraft, Reducer, Session } from './demo-session-core.ts';

/** A command draft without its id (distributed over the union, so a tip keeps its cents). */
export type Move = CommandDraft extends infer C ? (C extends CommandDraft ? Omit<C, 'id'> : never) : never;
export type Action = { readonly label: string; readonly draft: Move } | { readonly label: 'resend' };

const tip = (room: string, cents: number): Move => ({ kind: 'tip', room, cents: must(parseCents(cents)) });
/** Two rooms, every transition, the boundary values and a resend: 11 actions. */
export const ALPHABET: readonly Action[] = [
  { label: 'go-live r0', draft: { kind: 'go-live', room: 'r0' } },
  { label: 'go-live r1', draft: { kind: 'go-live', room: 'r1' } },
  { label: 'start-private r0', draft: { kind: 'start-private', room: 'r0' } },
  { label: 'end-private r0', draft: { kind: 'end-private', room: 'r0' } },
  { label: 'go-off-air r0', draft: { kind: 'go-off-air', room: 'r0' } },
  { label: 'go-off-air r1', draft: { kind: 'go-off-air', room: 'r1' } },
  { label: 'tip r0 1', draft: tip('r0', 1) },
  { label: 'tip r1 5000', draft: tip('r1', 5000) },
  { label: 'tip r0 5000', draft: tip('r0', 5000) },
  { label: 'tip rX 1', draft: tip('rX', 1) },
  { label: 'resend' },
];

export type Oracle = 'model' | 'invariants';
export interface ExhaustiveResult {
  readonly oracle: Oracle; readonly depth: number; readonly steps: number
  /** The shortest failing sequence (action labels) and why, or null when every sequence held. */
  readonly counterexample: { readonly actions: readonly string[]; readonly why: string } | null
}

interface Node { readonly sut: Session; readonly model: Session; readonly last: Command | null; readonly path: readonly string[] }

/** Walks depth 1, then 2, ... so the first failure found is a shortest one. */
export function exhaustive(sut: Reducer, opts: { readonly depth: number; readonly oracle: Oracle; readonly alphabet?: readonly Action[] }): ExhaustiveResult {
  const alphabet = opts.alphabet ?? ALPHABET;
  requireRuns('exhaustive depth', opts.depth);
  if (alphabet.length === 0) throw new RangeError(`exhaustive has no actions to try: ${VACUOUS}`);
  let frontier: Node[] = [{ sut: newSession(['r0', 'r1']), model: newSession(['r0', 'r1']), last: null, path: [] }];
  let steps = 0;
  for (let d = 1; d <= opts.depth; d++) {
    const next: Node[] = [];
    for (const node of frontier) {
      for (const a of alphabet) {
        if (a.label === 'resend' && node.last === null) continue;
        const at = d as MonotonicMs;
        const c: Command = 'draft' in a ? stamp({ ...a.draft, id: `e${d}` }, at) : { ...(node.last as Command), at };
        const s = sut(node.sut, c);
        const m = modelReduce(node.model, c);
        steps++;
        const path = [...node.path, a.label];
        const broken = opts.oracle === 'invariants' ? violations(s.session) : [];
        const why = opts.oracle === 'model' ? divergence(s, m, c) : broken.length ? broken.join(',') : null;
        if (why !== null) return { oracle: opts.oracle, depth: opts.depth, steps, counterexample: { actions: path, why } };
        if (d < opts.depth) next.push({ sut: s.session, model: m.session, last: c, path });
      }
    }
    frontier = next;
  }
  return { oracle: opts.oracle, depth: opts.depth, steps, counterexample: null };
}
