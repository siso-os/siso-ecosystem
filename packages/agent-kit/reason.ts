// reason: the first-principles card gate. A decision card states the problem in plain English, answers the five axioms in
// its own words, names what would prove it wrong and the zero-token guard that keeps it true. Fails closed on a missing,
// empty, copied or rubber-stamped answer: `yes`, `n/a`, a restated question or one answer pasted twice is not reasoning.
import { isRecord, unknownKeys } from '../contract/contract.api.ts';
import { isOneOf } from './types.ts';

export const AXIOM_IDS = ['AX-1', 'AX-2', 'AX-3', 'AX-4', 'AX-5'] as const;
export type AxiomId = (typeof AXIOM_IDS)[number];
export const AXIOMS: Readonly<Record<AxiomId, string>> = {
  'AX-1': 'Single source of truth: where is the one home for this fact or code, and which copy does it remove?',
  'AX-2': 'Live consumer and durability: who uses it today, and does it survive a crash, restart and handoff?',
  'AX-3': 'Real-physics boundary: which real artifact (disk, process, network, clock) proves it, not a mock?',
  'AX-4': 'Fail closed on uncertainty: on bad input or an unknown state, does it refuse rather than guess?',
  'AX-5': 'Zero-token machine guard: which deterministic check or compounding data keeps it true with no agent reading?',
};
const CARD_KEYS = ['problemInPlainEnglish', 'axiomsChecked', 'falsifier', 'zeroTokenGuard'];
const words = (s: string): Set<string> => new Set(s.toLowerCase().match(/[a-z0-9]+/g) ?? []);

/** Why `v` is not a real plain-English answer (null when it is): at least 24 characters and 4 distinct words (`yes`, `n/a`, `LGTM` fail). */
export function plainProblem(label: string, v: unknown): string | null {
  if (typeof v !== 'string' || v.trim() === '') return `${label} is missing or empty`;
  const s = v.trim();
  if (s.length < 24 || words(s).size < 4) return `${label} is a rubber stamp ("${s.slice(0, 40)}"): answer it in your own words`;
  return null;
}

/** Every problem with a reasoning card; empty means each axiom is genuinely answered and the card has a falsifier. */
export function checkReasonCard(raw: unknown): string[] {
  if (!isRecord(raw)) return ['card is not a JSON object'];
  const out = unknownKeys(raw, CARD_KEYS).map((k) => `unknown key "${k}"`);
  const add = (p: string | null): void => { if (p !== null) out.push(p); };
  for (const k of ['problemInPlainEnglish', 'falsifier', 'zeroTokenGuard']) add(plainProblem(k, raw[k]));
  const ax = raw['axiomsChecked'];
  if (!isRecord(ax)) return [...out, 'axiomsChecked must map AX-1..AX-5 to answers'];
  for (const k of Object.keys(ax)) if (!isOneOf(AXIOM_IDS, k)) out.push(`axiomsChecked has unknown axiom "${k}"`);
  const seen = new Map<string, AxiomId>();
  for (const id of AXIOM_IDS) {
    const v = ax[id];
    add(plainProblem(`axiomsChecked.${id}`, v));
    if (typeof v !== 'string') continue;
    const norm = [...words(v)].join(' ');
    const dup = seen.get(norm);
    if (dup !== undefined) out.push(`axiomsChecked.${id} repeats ${dup}: each axiom needs its own answer`);
    seen.set(norm, id);
    if (norm === [...words(AXIOMS[id])].join(' ')) out.push(`axiomsChecked.${id} restates the question`);
  }
  return out;
}
