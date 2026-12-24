// The forms a text is checked in, so a word dressed up to slip past a check is still the word: look-alike letters, digits
// for letters, spaced-out, dotted and zero-width spellings. Folding only feeds the checks; nothing folded is shown or kept.
import { foldForMatching } from '../contract/contract.api.ts';

/** Nothing past this is read, by a check or by a model: inert cuts there too. */
export const READ_MAX = 16_384;

/** Half of a surrogate pair: what a cut through an emoji leaves behind. */
const HALF = /\p{Cs}/gu;
const INVISIBLE = /\p{Default_Ignorable_Code_Point}/gu;
// Every control character but tab and newline, and the two Unicode line breaks.
const CONTROL = /[^\P{Cc}\t\n]|[\u2028\u2029]/gu;
/** Barred letters that no Unicode form takes apart: foldForMatching keeps them. */
const BARRED: Readonly<Record<string, string>> = { đ: 'd', ð: 'd', ħ: 'h', ł: 'l', ø: 'o' };
const BARRED_RX = /[đðħłø]/gu;

const DIGIT: Readonly<Record<string, string>> = { '0': 'o', '3': 'e', '4': 'a', '5': 's', '7': 't', '8': 'b', '@': 'a', $: 's', '|': 'l' };
/** A digit or symbol that touches a letter ("c4sh"), so "25 items" stays 25. */
const DRESSED = /(?<=\p{L})[013457-8@$|]|[013457-8@$|](?=\p{L})/gu;
const INNER = /(?<=\p{L})[._\-*·•‧∙'`~^+=:;,/\\]+(?=\p{L})/gu;
const SPACED = /(?<![\p{L}\p{N}])(?:\p{L}[\s._\-*·•‧∙,/\\]{1,3}){3,}\p{L}(?![\p{L}\p{N}])/gu;
const BETWEEN = /[_\-.*·•+~]+/g;

/** The first `max` characters, with no half character at the end. */
export const cut = (text: string, max: number): string => text.slice(0, max).replace(HALF, '');

/** Invisible and control characters out, NFKC, each run of spaces one space; line breaks stay. */
export function clean(text: string): string {
  return cut(text, READ_MAX).normalize('NFKC').replace(INVISIBLE, '').replace(CONTROL, ' ')
    .replace(/[^\S\n]+/g, ' ').replace(/ ?\n[ \n]*/g, '\n').trim();
}

const fold = (text: string, one: 'i' | 'l'): string =>
  foldForMatching(text.replace(INVISIBLE, '')).replace(BARRED_RX, (c) => BARRED[c] ?? c)
    .replace(DRESSED, (c) => (c === '1' ? one : DIGIT[c] ?? c));

/** The forms a word check runs over, the cleaned text first. A "1" is read as i and as l. */
export function forms(text: string): readonly string[] {
  const read = clean(text);
  const out = new Set([read]);
  for (const one of ['i', 'l'] as const) {
    const folded = fold(read, one);
    out.add(folded);
    // A tag only counts at the start of a line, and folding joins lines, so the lines are folded apart too.
    out.add(read.split('\n').map((line) => fold(line, one)).join('\n'));
    out.add(folded.replace(SPACED, (run) => run.replace(/[^\p{L}]/gu, '')).replace(INNER, ''));
    out.add(folded.replace(BETWEEN, ' '));
  }
  return [...out];
}

/** True when `rx` matches any form. Give it no `g` flag: a global pattern remembers where it stopped. */
export const inAnyForm = (rx: RegExp, all: readonly string[]): boolean => all.some((form) => rx.test(form));

/** Letters and digits alone, with every look-alike one letter (1, l and i too): how a private fact is found whatever stands between. */
export const squash = (text: string): string =>
  foldForMatching(text.replace(INVISIBLE, '')).replace(BARRED_RX, (c) => BARRED[c] ?? c).replace(/[^\p{L}\p{N}]/gu, '')
    .replace(/[0134578l]/g, (c) => (c === '1' || c === 'l' ? 'i' : DIGIT[c] ?? c));
