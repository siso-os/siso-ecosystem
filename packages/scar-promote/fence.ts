// The OSS fence: what a client's scar must not carry into an open repo. Everything scaffolded passes it before it is returned.
// It is a second wall, before bin/siso-oss-check.ts reads the whole tree: strict, because refusing a harmless text costs a rewording.
import { findSecrets } from '../contract/contract.api.ts';

export type FenceRule = 'private-term' | 'address' | 'host' | 'email' | 'personal-path' | 'secret';
export interface FenceFinding {
  readonly rule: FenceRule;
  readonly where: string;
  /** Never the text itself: a report must not leak it. */
  readonly hint: string;
}
export interface FenceText { readonly path: string; readonly text: string }

const OCTETS = /(?<![\d.])\d{1,3}(?:\.\d{1,3}){3}(?![\d.])/g;
/** Loopback, unspecified and the three documentation ranges say nothing about anybody's network. */
const PUBLIC_EXAMPLE = /^(?:127\.|0\.0\.0\.0$|192\.0\.2\.|198\.51\.100\.|203\.0\.113\.)/;
const URL_HOST = /\b[a-z][a-z0-9+.-]*:\/\/(?:[^\s/@"'`]*@)?([^\s/:"'`?#]+)/gi;
const PRIVATE_HOST = /\b(?:[a-z0-9-]+\.)+(?:ts\.net|local|internal|lan|corp|intranet)\b/gi;
const EXAMPLE_HOST = /(?:^|\.)(?:example(?:\.(?:com|net|org))?|test|invalid|localhost)$/i;
const EMAIL = /[\w.%+-]+@([a-z0-9-]+(?:\.[a-z0-9-]+)+)/gi;
const PERSONAL = /(?:\/home\/|\/Users\/|[A-Z]:\\+Users\\+)[\w.-]+/;

const squash = (s: string): string => s.normalize('NFKC').toLowerCase().replaceAll(/[^\p{L}\p{N}]+/gu, '');
const words = (s: string): string => ` ${s.normalize('NFKC').replaceAll(/(\p{Ll})(\p{Lu})/gu, '$1 $2').toLowerCase().split(/[^\p{L}\p{N}]+/u).join(' ')} `;

/** The names in a deny file: one on a line, `#` starts a comment line. */
export const readDenyList = (text: string): string[] => text.split('\n').map((l) => l.trim()).filter((l) => l !== '' && !l.startsWith('#'));

/** `denyTerms` are the names of clients, brands and people. A long one is also found inside a word and across separators. */
export function checkOssFence(texts: readonly FenceText[], denyTerms: readonly string[]): FenceFinding[] {
  const out: FenceFinding[] = [];
  const terms = denyTerms.map((term, i) => ({ whole: words(term), joined: squash(term), n: i + 1 })).filter((t) => t.joined !== '');
  for (const { path, text } of texts) {
    // The path is shipped as well, and is the likeliest place for a name.
    const all = `${path}\n${text}`, asWords = words(all), asOne = squash(all);
    const add = (rule: FenceRule, hint: string): void => { out.push({ rule, where: path, hint }); };
    for (const t of terms) {
      if (asWords.includes(t.whole) || (t.joined.length >= 5 && asOne.includes(t.joined))) add('private-term', `term ${t.n} of the deny list`);
    }
    if ([...all.matchAll(OCTETS)].some((m) => !PUBLIC_EXAMPLE.test(m[0]))) add('address', 'an IP address: use 192.0.2.1');
    if ([...all.matchAll(URL_HOST)].some((m) => !EXAMPLE_HOST.test(m[1] ?? '') && !PUBLIC_EXAMPLE.test(m[1] ?? ''))) add('host', 'a URL: use example.com');
    if (PRIVATE_HOST.test(all)) add('host', 'a private host name');
    PRIVATE_HOST.lastIndex = 0;
    if ([...all.matchAll(EMAIL)].some((m) => !EXAMPLE_HOST.test(m[1] ?? ''))) add('email', 'an email address: use one at example.com');
    if (PERSONAL.test(all)) add('personal-path', 'a home folder');
    for (const s of findSecrets(all)) add('secret', s.what);
  }
  return out;
}
