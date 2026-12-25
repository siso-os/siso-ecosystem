// The rule of oss_gate_fast.blood in TypeScript: a first look at text that is about to be published, for private terms, private keys and
// tokens. It says where and what kind, never the value. It reports too much rather than too little, and clean is not a pass: the full gate
// (bin/siso-oss-check.ts) also reads history, encodings and terms spelled in disguise.
import { UNREAD, type Answer } from './answer.core.ts';

interface Finding { readonly line: number; readonly rule: 'private-term' | 'private-key' | 'known-token' | 'high-entropy'; readonly tag: string }
/** What a token starts with, how many characters must follow, and its kind. */
export const SHAPES: ReadonlyArray<readonly [starts: string, least: number, tag: string]> = [
  ['ghp_', 36, 'github-token'], ['gho_', 36, 'github-token'], ['ghu_', 36, 'github-token'], ['ghs_', 36, 'github-token'], ['ghr_', 36, 'github-token'],
  ['github_pat_', 60, 'github-token'], ['AKIA', 16, 'aws-access-key'], ['ASIA', 16, 'aws-access-key'],
  ['xoxa-', 10, 'slack-token'], ['xoxb-', 10, 'slack-token'], ['xoxo-', 10, 'slack-token'], ['xoxp-', 10, 'slack-token'],
  ['xoxr-', 10, 'slack-token'], ['xoxs-', 10, 'slack-token'], ['sk_live_', 16, 'stripe-live-key'], ['rk_live_', 16, 'stripe-live-key'],
  ['AIza', 35, 'google-api-key'], ['npm_', 36, 'npm-token'], ['sk-ant-', 20, 'anthropic-key'], ['sk-proj-', 20, 'openai-key'], ['eyJ', 17, 'jwt'],
];
const KNOWN = SHAPES.map(([starts, least, tag]) => ({ re: new RegExp(`(?<!\\w)${starts}[\\w-]{${least}}`), tag }));
/** A lockfile's checksum is random and public: its name and exactly as many characters as that hash has. */
const CHECKSUM = new Map([['sha256-', 50], ['sha384-', 71], ['sha512-', 93]]);
const LETTER = 'a-z0-9\\x80-\\xff';
const lower = (s: string): string => s.replace(/[A-Z]/g, (c) => c.toLowerCase());

/** Whole words in any ASCII case, whatever stands between their letters: Oster-Dam, oster_dam and OSTER DAM. */
const termPattern = (term: string): RegExp => {
  const letters = lower(term).replace(new RegExp(`[^${LETTER}]`, 'g'), '');
  return new RegExp(`(?<![${LETTER}])${letters.split('').join(`[^${LETTER}]*`)}(?![${LETTER}])`);
};

/** Random-looking: all three kinds of character, few repeats (2^H2 of 11.3 or more, in whole numbers) and mixed, not words in camelCase. */
export function isRandom(run: string): boolean {
  if (run.length < 20 || CHECKSUM.get(run.slice(0, 7)) === run.length) return false;
  const seen = run.slice(0, 1024), n = seen.length, groups = seen.match(/[a-z]+|[A-Z]+|\d+|[^a-zA-Z\d]+/g) ?? [];
  const repeats = seen.split('').toSorted().join('').match(/(.)\1*/g) ?? [];
  const squares = repeats.reduce((sum, same) => sum + same.length ** 2, 0);
  return /[a-z]/.test(seen) && /[A-Z]/.test(seen) && /\d/.test(seen) && n * n * 10 >= squares * 113 && (groups.length - 1) * 20 >= (n - 1) * 9;
}

/** `siso.oss-gate/1 terms=N`, N lines with a private term each, then the text. The terms come in on stdin: `ps` shows arguments. */
export function ossGate(input: string): Answer {
  const [header = '', ...rest] = input.split('\n'), terms = /^siso\.oss-gate\/1 terms=(\d{1,4})$/.exec(header)?.[1];
  if (terms === undefined || rest.length <= Number(terms)) return UNREAD;
  const deny = rest.slice(0, Number(terms)).map(termPattern), text = rest.slice(Number(terms)), findings: Finding[] = [];
  if (deny.some((d) => d.test(''))) return UNREAD; // a term without a letter would find everything or nothing
  for (const [i, raw] of text.entries()) {
    const add = (rule: Finding['rule'], tag: string): void => { findings.push({ line: i + 1, rule, tag }); };
    const line = lower(raw), key = raw.indexOf('-----BEGIN ');
    for (const [n, d] of deny.entries()) if (d.test(line)) add('private-term', `term#${n + 1}`);
    if (key >= 0 && raw.includes('PRIVATE KEY', key)) add('private-key', 'pem');
    for (const [run] of raw.matchAll(/[\w+/-]+/g)) {
      const known = KNOWN.find((k) => k.re.test(run));
      if (known !== undefined) add('known-token', known.tag);
      else if (isRandom(run)) add('high-entropy', `token(${run.length})`);
    }
  }
  const ok = findings.length === 0;
  return { exit: ok ? 0 : 1, out: `${JSON.stringify({ tool: 'oss_gate_fast', ok, bytes: text.join('\n').length, findings })}\n` };
}
