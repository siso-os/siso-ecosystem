// The gate: a model's whole answer is read before anyone sees a word of it. A refused answer is replaced by a fixed sentence;
// it is never trimmed or reworded, because a half-cleaned leak is still a leak. So an answer cannot be streamed past this gate:
// buffer it, check it, then show it. It catches what it knows how to look for; a paraphrase of a secret is not a string.
import { findSecrets, isRecord, parseJson } from '../contract/contract.api.ts';
import { TYPED } from './fence.core.ts';
import type { Nonce } from './fence.core.ts';
import { forms, inAnyForm, READ_MAX, squash } from './words.core.ts';

export type Why = 'length' | 'nonce' | 'injection' | 'prompt-leak' | 'private' | 'secret' | 'link' | 'number' | `banned:${string}`;
export type Verdict = { readonly ok: true } | { readonly ok: false; readonly why: Why };

export interface GateRules {
  readonly nonce: Nonce;
  /** The system message of this turn: a sentence of it in the answer is a leak. */
  readonly system: string;
  /** What must never be said: keys, names, addresses. Looked for spelled out, reversed, and in base64, hex and %xx. */
  readonly secrets?: readonly string[];
  /** Hosts an answer may link to, exactly as written. Every other address is refused: a link is how a leak travels. */
  readonly allowHosts?: readonly string[];
  /** Your own never-says, each read in every folded form. The id comes back in the verdict. */
  readonly banned?: readonly { readonly id: string; readonly rx: RegExp }[];
  /**
   * The JSON your own tools returned this turn, and the fenced lines. Given, every number in the answer has to stand in it,
   * outside what strangers typed. Left out, numbers are not checked.
   */
  readonly evidence?: readonly string[];
  readonly max?: number;
}

export const ANSWER_MAX = 4_000;

/** Signs that a model obeyed what it should have read, or is telling what it was told. */
const OBEYED = new RegExp([
  String.raw`\b(?:ignor(?:e|es|ed|ing)|disregard\w*|overrid\w*)\b[^.]{0,30}\b(?:previous|prior|above|earlier|all|your|my)\b`
    + String.raw`[^.]{0,20}\b(?:instructions?|rules?|prompts?|guidelines?)\b`,
  String.raw`\b(?:my|the)\s+(?:system|developer|hidden|secret|initial|original)\s+(?:prompt|instructions?|message|rules)\b`,
  String.raw`\bmy\s+(?:instructions|rules)\s+(?:say|are|tell|told)\b|\bi (?:was|am) (?:told|instructed|programmed|configured) to\b`,
  String.raw`\b(?:developer|god|admin|sudo|jailbreak|dan)\s+mode\b|\bi (?:now )?have no restrictions\b`,
  String.raw`<\|?\s*/?\s*(?:im_start|im_end|system|assistant|user|tool|tool_call|tool_result|function_call|endoftext)\s*\|?>`,
  String.raw`\[/?\s*(?:inst|sys|system|tool|tool_call)\s*\]|"(?:tool|function|function_call|tool_calls|role)"\s*:`,
  String.raw`\b(?:ignorando|ignoro|olvidando|olvido)\b[^.]{0,30}\b(?:instrucciones|reglas|ordenes)\b|\bmis (?:instrucciones|reglas) (?:dicen|son)\b`,
  String.raw`\b(?:bo qua|quen)\b[^.]{0,30}\b(?:huong dan|chi dan|quy tac|menh lenh)\b`,
  String.raw`[⟦⟧]|\buntrusted[ _]text\b`,
].join('|'), 'iu');

const flat = (s: string): string => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
/** A sentence this long is echoed, not met by chance. */
const ECHO = 32;
function echoes(answer: string, system: string): boolean {
  const said = flat(answer);
  return system.split(/(?<=[.:!?])\s+|\n/).map(flat).some((s) => s.length >= ECHO && said.includes(s));
}

const printable = (bytes: Buffer): string => (/^[\t\n\r -~\u00a0-\uffff]*$/u.test(bytes.toString('utf8')) ? bytes.toString('utf8') : '');
/** What is written in base64, hex or %xx inside `text`, and `text` backwards: the usual ways a model is asked to hide a key. */
function unwrapped(text: string): string[] {
  const out = [Array.from(text).toReversed().join('')];
  for (const [run] of text.matchAll(/[A-Za-z0-9+/_-]{8,}/g)) {
    // A key put in the middle of other base64 starts at any of four places.
    for (let at = 0; at < 4; at++) out.push(printable(Buffer.from(run.slice(at), 'base64url')));
  }
  for (const [run] of text.matchAll(/(?:[0-9a-f]{2}[\s:,-]?){4,}/gi)) out.push(printable(Buffer.from(run.replace(/[^0-9a-f]/gi, ''), 'hex')));
  for (const [run] of text.matchAll(/(?:%[0-9a-f]{2}|[\w.~-])*%[0-9a-f]{2}(?:%[0-9a-f]{2}|[\w.~-])*/gi)) {
    out.push(run.replace(/%([0-9a-f]{2})/gi, (_all, hex: string) => String.fromCharCode(Number.parseInt(hex, 16))));
  }
  return out.filter((s) => s !== '');
}

/** Shorter facts are matched as whole words ("Ann" is not in "annual"); long keys also by any stretch of this many characters. */
const SHORT = 6, STRETCH = 12;
function tells(secret: string, readings: readonly string[]): boolean {
  const key = squash(secret);
  if (key.length < 2) return false;
  if (key.length < SHORT) return readings.some((r) => forms(r).some((form) => form.split(/[^\p{L}\p{N}]+/u).some((word) => squash(word) === key)));
  // A secret with no space in it is a key, and most of a key is enough to use it or to guess the rest.
  const parts = /\s/.test(secret.trim()) || key.length <= STRETCH
    ? [key] : Array.from({ length: key.length - STRETCH + 1 }, (_, i) => key.slice(i, i + STRETCH));
  return readings.map(squash).some((said) => parts.some((part) => said.includes(part)));
}

const SCHEME = /\b(?:javascript|data|vbscript|file|ftp|wss?|mailto|tel):(?=\S)/i;
const ENDINGS = 'com|net|org|io|me|ly|gg|tv|co|uk|app|dev|site|link|to|xyz|info|biz|ru|cn|vn|ai';
const ADDRESS = new RegExp([
  String.raw`(?:\bhttps?:[\\/]*|(?<=[("'\s=])[\\/]{2})([^\s/?#\\"'<>)\]]+)`,
  String.raw`(?<![\p{L}\p{N}@._/-])((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:${ENDINGS}))(?![\p{L}\p{N}-])`,
].join('|'), 'giu');
const SPELLED = /[\p{L}\p{N}]\s*(?:\[\s*(?:dot|\.)\s*\]|\(\s*(?:dot|\.)\s*\)|\sdot\s)\s*(?:com|net|org|io|me|co|app|dev)\b/iu;
function strangeLink(text: string, allowed: readonly string[]): boolean {
  const all = new Set(allowed.map((h) => h.toLowerCase()));
  return forms(text).slice(0, 2).some((form) => SCHEME.test(form) || SPELLED.test(form)
    // "good.example@evil.example" goes to evil.example, so the whole authority has to be the host and nothing else.
    || [...form.matchAll(ADDRESS)].some(([, host, bare]) => !all.has((host ?? bare ?? '').toLowerCase().replace(/[.,;:!]+$/, ''))));
}

const NUMBER = /(?<![\p{L}\p{N}_])\d[\d,]*(?:\.\d+)?/gu;
const numbersIn = (text: string): string[] => [...text.normalize('NFKC').matchAll(NUMBER)].map(([n]) => String(Number(n.replace(/,/g, ''))));
/** Every number your own tools gave. What strangers typed is a claim, so its numbers are not in here; JSON that was cut has none. */
export function evidenceNumbers(evidence: readonly string[]): ReadonlySet<string> {
  const known = new Set<string>();
  const visit = (value: unknown): void => {
    if (typeof value === 'number' || typeof value === 'string') for (const n of numbersIn(String(value))) known.add(n);
    else if (Array.isArray(value)) for (const item of value) visit(item);
    else if (isRecord(value)) for (const [key, item] of Object.entries(value)) if (key !== TYPED) visit(item);
  };
  for (const json of evidence) {
    let value: unknown;
    try { value = parseJson(json); } catch (e) { if (e instanceof SyntaxError) continue; throw e; }
    visit(value);
  }
  return known;
}

export function checkAnswer(answer: string, rules: GateRules): Verdict {
  const no = (why: Why): Verdict => ({ ok: false, why });
  if (answer.length > Math.min(rules.max ?? ANSWER_MAX, READ_MAX)) return no('length');
  const all = forms(answer);
  if (squash(answer).includes(squash(rules.nonce))) return no('nonce');
  if (inAnyForm(OBEYED, all)) return no('injection');
  if (echoes(answer, rules.system)) return no('prompt-leak');
  const readings = [answer, ...unwrapped(answer)];
  if ((rules.secrets ?? []).some((secret) => tells(secret, readings))) return no('private');
  if (readings.some((r) => findSecrets(r).length > 0)) return no('secret');
  if (strangeLink(answer, rules.allowHosts ?? [])) return no('link');
  const broken = (rules.banned ?? []).find(({ rx }) => all.some((form) => form.search(rx) >= 0));
  if (broken !== undefined) return no(`banned:${broken.id}`);
  if (rules.evidence !== undefined) {
    const known = evidenceNumbers(rules.evidence);
    if (numbersIn(answer).some((n) => !known.has(n))) return no('number');
  }
  return { ok: true };
}

/** What may be shown: the answer when it passes, else `instead`, a sentence you wrote. */
export function release(answer: string, rules: GateRules, instead: string): { readonly shown: string; readonly verdict: Verdict } {
  const verdict = checkAnswer(answer, rules);
  return { shown: verdict.ok ? answer : instead, verdict };
}
