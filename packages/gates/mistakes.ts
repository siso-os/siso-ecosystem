// Mistakes we have already paid for, found in any repo's JavaScript, TypeScript and Postgres migrations. Nothing to install:
// the kit's own rules need its toolchain, and most repos do not carry the kit. Agents do not look these up, and they make the
// same ones every time (S19-038, S19-040). So the code is read instead, and that works on a project we never saw (S19-041).
import { runInNewContext } from 'node:vm';
import { blank, lexJs, lineAt, lineStarts } from '../scan/scan.api.ts';
import { lintMigration, statements } from './gates/migrations-forward.ts';
import { findLesson, readLessons, type Lesson } from './lessons.ts';

let lessons: readonly Lesson[] | undefined; // read once, and only when there is code to look at

export interface Mistake {
  readonly rule: `lesson/${string}`
    | 'no-time-limit' | 'no-bound' | 'no-cap' | 'overlaps-itself' | 'secrets-in-text' | 'open-redirect' | 'csv-formula' | 'locks-the-table'
    | 'open-when-unset' | 'turns-people-away' | 'paid-without-the-key' | 'paid-too-early' | 'last-signature-wins' | 'never-starts'
    | 'two-hold-the-lock' | 'missing-setting-default' | 'weak-signature-check' | 'cache-without-ttl' | 'says-sent'
    | 'reader-waits-for-ever' | 'lost-when-the-page-closes' | 'not-a-number-gets-in' | 'percent-stops-it'
    | 'locks-of-every-database';
  readonly file: string;
  /** First and last line of the call or statement, so a caller can keep to the lines a change touched. */
  readonly line: number; readonly end: number;
  readonly message: string; readonly fix: string;
}

const CODE = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const TEST = /(?:^|\/)(?:tests?|__tests__|fixtures|vendor|dist|node_modules)\/|\.(?:test|spec)\.[^/]+$|\.min\.js$/;
/** A line this long was written by a bundler, and nobody can fix it there. */
const BUNDLED = /[^\n]{2000}/;
const MIGRATION = /(?:^|\/)migrations\/(?:.*\/)?[^/]+\.sql$/;

/** The arguments of the call whose `(` is at `open`, split at the commas between them, and where its `)` is. */
function args(code: string, open: number): { readonly list: readonly string[]; readonly close: number } {
  const list: string[] = [];
  let depth = 0, from = open + 1;
  for (let i = open; i < code.length; i++) {
    const c = code[i] ?? '';
    if ('([{'.includes(c)) depth++;
    else if (')]}'.includes(c)) depth--;
    if (depth === 0 || (depth === 1 && c === ',')) { list.push(code.slice(from, i).trim()); from = i + 1; }
    if (depth === 0) return { list: list.filter((a) => a !== ''), close: i };
  }
  return { list: [], close: code.length };
}

/** `fetch(url)`, or `fetch(url, { ... })` with no `signal` in it. An options variable or a spread may hold one, so it is left alone. */
function unlimited([, options, more]: readonly string[]): boolean {
  if (more !== undefined || options === undefined) return more === undefined;
  return options.startsWith('{') && !args(options, 0).list.some((one) => /^(?:signal\b|\.\.\.|\[)/.test(one));
}

const NODE_HTTP = /\bfrom\s*(['"])(?:node:)?https?\1|\b(?:require|import)\s*\(\s*(['"])(?:node:)?https?\2\s*\)/;
/** A limit set somewhere else in the file: on the socket, or a timer that ends the request. */
const LIMITED_LATER = /\.setTimeout\s*\(|(?<![\w$.])setTimeout\s*\([^]{0,200}?\.(?:destroy|abort)\b/;

/** `https.request(url, { method }, done)` with everything written out and no limit in it. Options held in a variable may have one. */
function waitsForEver(list: readonly string[]): boolean {
  const given = list.filter((one) => !/^(?:async\b|function\b)|=>/.test(one)), objects = given.filter((one) => one.startsWith('{'));
  const plain = (one: string): boolean => one.startsWith('{') || /^['"`]|^new\s+URL\b/.test(one);
  if (!given.every((one, i) => plain(one) || (i === 0 && objects.length > 0))) return false;
  return given.length > 0 && !objects.some((one) => args(one, 0).list.some((field) => /^(?:signal\b|timeout\b|agent\b|\.\.\.|\[)/.test(field)));
}

/** `list.map(...)` where nothing says how long the list may be. Written out item by item, or cut to a number, it has a length. */
function unbounded(argument: string): boolean {
  const list = /^([^]*?)(?:\?\.|\.)\s*map\s*(?:<[^>()]*>)?\s*\(/.exec(argument)?.[1]?.trim();
  if (list === undefined || !/\b(?:fetch|request|axios|got|http\w*)\b\s*[.(]/.test(argument)) return false;
  return !(/^\[[^]*\]$/.test(list) && !list.includes('...')) && !/\.slice\(\s*0\s*,\s*\d+\s*\)$/.test(list);
}

/** The function `name` written in this file, from its name to its end. Empty when it comes from somewhere else. */
function local(code: string, name: string): string {
  const at = new RegExp(`\\b(?:function\\s+${name}\\b|(?:const|let|var)\\s+${name}\\s*=)`).exec(code);
  if (!at) return '';
  const line = /^[^{;]*;/.exec(code.slice(at.index)); // `const safe = (to) => pick(to);`
  if (line) return line[0];
  const open = code.indexOf('{', code.indexOf('(', at.index));
  return open < 0 ? '' : code.slice(at.index, args(code, open).close + 1);
}

/** It looks at a flag, or at the run before it, that it also sets: `if (busy) return; busy = true;` */
function takesTurns(body: string): boolean {
  const asked = [...body.matchAll(/\bif\s*\(([^{};]*)\)/g)].flatMap((m) => (m[1] ?? '').match(/[A-Za-z_$][\w$]*/g) ?? []);
  return asked.some((name) => new RegExp(`(?<![\\w$.])${name.replaceAll('$', '\\$')}\\s*=(?!=|>)`).test(body));
}

/** A timer that starts async work again without waiting for the last run. A name from another file may take turns by itself. */
function overlaps(code: string, callback: string): boolean {
  if (/^async\b/.test(callback)) return !takesTurns(callback);
  const name = /\bvoid\s+([A-Za-z_$][\w$]*)\s*\(/.exec(callback) ?? /\bPromise\.resolve\(\)\.then\(\s*([A-Za-z_$][\w$]*)\s*\)/.exec(callback)
    ?? /(?<![\w$.])([A-Za-z_$][\w$]*)\s*\([^()]*\)\s*\.(?:catch|then|finally)\b/.exec(callback);
  if (!name?.[1] || takesTurns(callback)) return false;
  const body = local(code, name[1]);
  return body === '' ? new RegExp(`\\((?:[^()]*,)?\\s*${name[1]}\\s*[,):?]`).test(code.slice(0, code.indexOf(callback))) : !takesTurns(body);
}

/** Both sides of the comparison whose sign is at `from` to `to`, each up to where its expression ends. */
function sides(code: string, from: number, to: number): readonly [number, number] {
  let start = from, end = to, depth = 0;
  for (; start > 0; start--) {
    const c = code[start - 1] ?? '';
    if (')]}'.includes(c)) depth++;
    else if ('([{'.includes(c) && --depth < 0) break;
    if (c === '\n' && code.slice(start, from).trim() === '') continue; // the sign stands on a line of its own
    if (depth === 0 && (/[;,?:=\n]/.test(c) || /(?:&&|\|\||\breturn)$/.test(code.slice(Math.max(0, start - 7), start)))) break;
  }
  for (depth = 0; end < code.length; end++) {
    const c = code[end] ?? '';
    if ('([{'.includes(c)) depth++;
    else if (')]}'.includes(c) && --depth < 0) break;
    if (depth === 0 && (/[;,?:]/.test(c) || (c === '\n' && code.slice(to, end).trim() !== '') || /^(?:&&|\|\|)/.test(code.slice(end, end + 2)))) break;
  }
  return [start, end];
}

const TYPED = /\bprocess\.argv\[1\]/, REAL_PLACE = /\bimport\.meta\.(?:url|filename)\b/;

/**
 * "Was I started directly?", asked by comparing the typed path with the real one. Through a link they differ, so the program does nothing,
 * and exit 0 reads as a pass. We mended it seven times in three projects within 17 days before a check came here.
 */
function neverStarts(said: string, code: string): readonly (readonly [number, number])[] {
  if (!TYPED.test(said)) return [];
  const kept = new Map([...said.matchAll(/\b(?:const|let|var)\s+([\w$]+)\s*=\s*([^;\n]+)/g)].map((m) => [m[1] ?? '', m[2] ?? '']));
  return [...code.matchAll(/[!=]==?/g)].flatMap((m) => {
    const [start, end] = sides(code, m.index, m.index + m[0].length), asked = said.slice(start, end);
    const all = `${asked} ${(asked.match(/[\w$]+/g) ?? []).map((name) => kept.get(name) ?? '').join(' ')}`;
    // What it falls back on, after `import.meta.main ??` or after it asked for the real path, is not the question.
    const second = /\bimport\.meta\.main\s*\?\?\s*$|realpath\w*\([^]{0,60}process\.argv\[1\]/i.test(said.slice(Math.max(0, start - 300), start));
    return TYPED.test(all) && REAL_PLACE.test(all) && !/realpath/i.test(all) && !second ? [[start, end] as const] : [];
  });
}

const KEY = /(?:token|secret|key|password|passwd|bearer|credential)s?['"]?\]?$/i;
const HERE = /(['"`])(?:127\.0\.0\.1|localhost|::1)\1/;
const REFUSES = /\b40[13]\b|unauthori[sz]ed|forbidden|\bthrow\b|\breturn\s+false\b/i;

const literal = (name: string): string => name.replaceAll(/[^\w\s'"]/g, '\\$&');

/** A key that whoever runs the program sets, not one that the caller sends along. */
function isSetting(text: string, name: string): boolean {
  if (!KEY.test(name)) return false;
  return /\benv\b/.test(name) || /^[A-Z][A-Z0-9_]*$/.test(name) || /^(?:this\.)?_?(?:config|cfg|settings|options|opts)\??\./.test(name)
    || new RegExp(`(?<![\\w$.])${literal(name)}\\s*(?::[^=;]*)?=(?!=)\\s*[^;,\\n]*\\benv\\b`).test(text);
}

/** The text with its comments gone and everything else in its place: a refusal in a comment refuses nobody. */
function without(text: string, spans: readonly number[]): string {
  let out = '', from = 0;
  for (let i = 0; i + 1 < spans.length; i += 2) {
    const start = spans[i] ?? 0, end = spans[i + 1] ?? 0;
    out += text.slice(from, start) + blank(text.slice(start, end));
    from = end;
  }
  return out + text.slice(from);
}

/** What an `if` does, whose `)` is at `close`: its block, or its one statement. */
function branch(said: string, code: string, close: number): string {
  const block = /^\s*\{/.exec(code.slice(close + 1, close + 100)), line = /^[^;\n]*/.exec(code.slice(close + 1));
  return said.slice(close + 1, block ? args(code, close + block[0].length).close : close + 1 + (line?.[0].length ?? 0));
}

/** The file asks what to do without the key (`!KEY`, `KEY ? 'on' : 'off'`, `if (KEY) … else`), or only this computer can reach it. */
function considered(said: string, name: string): boolean {
  return new RegExp(`!\\s*${name}(?![\\w$])|(?<![\\w$.])${name}\\s*\\?(?![.?])|\\bif\\s*\\(\\s*${name}\\s*\\)\\s*\\{[^{}]*\\}\\s*else\\b`).test(said)
    || HERE.test(said);
}

/** `if (KEY && given !== KEY) refuse`, or the same in two steps. While nobody has set the key, nobody is refused. Gives the name of the key. */
function openWhenUnset(said: string, code: string, open: number, close: number): string | null {
  const [, key = '', more = ''] = /^\s*([\w$.?]+(?:\[['"]\w+['"]\])?)\s*(?:&&\s*([^]+))?$/.exec(said.slice(open + 1, close)) ?? [];
  if (!isSetting(said, key)) return null;
  const then = branch(said, code, close), inner = more === '' ? /\bif\s*\(([^{};]*)\)([^]*)$/.exec(then) : null;
  const asks = inner?.[1] ?? more, name = literal(key);
  if (!/!==?|!\s*[\w$.]+\s*\(/.test(asks) || !new RegExp(`(?<![\\w$.])${name}(?![\\w$])`).test(asks) || !REFUSES.test(inner?.[2] ?? then)) return null;
  return considered(said, name) ? null : key;
}

/** The key that is missing, what is done then (`from` to `to`), and where the code around it ends. */
interface Lost { readonly key: string; readonly from: number; readonly to: number; readonly end: number }

/** Where the code goes while a key is missing: `if (!KEY) …`, `if (KEY) … else …`, or all that follows `if (KEY) { …; return … }`. */
function unset(said: string, code: string, open: number, close: number): Lost | null {
  const [, no = '', key = ''] = /^\s*(!?)\s*([\w$.?]+(?:\[['"]\w+['"]\])?)\s*$/.exec(said.slice(open + 1, close)) ?? [];
  if (!isSetting(said, key)) return null;
  const from = close + 1, to = from + branch(said, code, close).length;
  let end = to + 1;
  for (let depth = 0; end < code.length && depth >= 0; end++) depth += '([{'.includes(code[end] ?? '') ? 1 : ')]}'.includes(code[end] ?? '') ? -1 : 0;
  if (no) return { key, from, to, end };
  const other = /^[\s;]*else\b/.exec(code.slice(to + 1, end)), at = to + (other?.[0].length ?? 0);
  if (other) return { key, from: at, to: at + 1 + branch(said, code, at).length, end };
  return /\breturn\b[^;]*;?\s*$/.test(code.slice(from, to)) ? { key, from: to, to: end, end } : null;
}

const COMPLETED = /(['"`])checkout\.session\.completed\1/g;
const LETS_IN = /^\s*\{?\s*return\s+(?:true|(?:\w+\.)*next\(\s*\))\s*;?\s*$/;
const ASKS_WHO = /[!=]==?|\bheaders?\b|authorization|bearer|timingSafeEqual|verif/i;
const PAID = /(?<!un)paid\b|fulfil/i, SAYS_PAID = /(['"])paid\1/;

/** What people really type. A British postcode has six shapes. */
const REAL = {
  email: ['ann+home@example.com', 'ann@mail.example.com', 'ann@shop.example'],
  postcode: ['M1 1AE', 'B33 8TH', 'CR2 6XH', 'DN55 1PT', 'W1A 0AX', 'EC1A 1BB'],
  name: ['Zoë', "O'Brien", 'Anne-Marie', 'Nguyễn', '毛泽东'],
};
const ASK = {
  email: 'Ask for an @ with something before it and a dot after it (`/^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$/`), and send a mail to find out whether it works.',
  postcode: 'One or two letters, a digit, perhaps one more digit or letter, a space, a digit and two letters: `/^[A-Z]{1,2}\\d[A-Z\\d]? ?\\d[A-Z]{2}$/i`.',
  name: 'Take a name as it was typed and ask only that it is not empty. Make it safe where it is shown or stored, not here.',
};
const WHO = { email: 'the address', postcode: 'the postcode', name: 'people called' };

/** Which of these a pattern takes. Some patterns need hours to refuse 23 letters, so it gets two seconds. A tenth of one was too little: on a busy
 * computer a good pattern ran out of it, and then nothing was said about it. */
function takes(source: string, flags: string, all: readonly string[]): readonly string[] {
  try {
    const does: unknown = runInNewContext('all.map((one) => new RegExp(source, flags).test(one))', { source, flags, all }, { timeout: 2_000 });
    return Array.isArray(does) ? all.filter((_, i) => does[i] === true) : [];
  } catch { return []; }
}

/** What a pattern is for: the name of the field or the constant that holds it, or of what it is tried on. */
function judges(code: string, said: string, from: number, to: number): string {
  const tried = /^\.(?:test|exec)\(\s*(?:String\()?([\w$.?]+)/.exec(said.slice(to, to + 80))?.[1]?.replace(/(?:\?*\.(?:trim|to\w+Case|normalize))+$/, '')
    ?? /([\w$]+)\)?(?:\?*\.(?:trim|to\w+Case)\(\))*\?*\.match\(\s*$/.exec(said.slice(Math.max(0, from - 80), from))?.[1];
  if (tried !== undefined) return tried.split('.').at(-1) ?? '';
  return holder(code, said, from);
}

/** The name that a place in an object belongs to: `firstName: { pattern: { value: /.../ } }` and `register('firstName', { pattern: /.../ })`. */
function holder(code: string, said: string, at: number): string {
  let before = code.slice(Math.max(0, at - 300), at);
  for (let last = ''; last !== before;) { last = before; before = before.replace(/\([^()]*\)|\{[^{}]*\}/g, (s) => blank(s)); }
  const own = /^[^]*(?<![\w$]|:\s*)([\w$]+)['"]?\]?\s*(?::\s*RegExp\s*=|:|=(?![=>]))[^,;{}]*$/.exec(before)?.[1]; // the nearest one
  if (own !== undefined && !/^(?:pattern|value|regexp?|re|matches|format|rules?)$/i.test(own)) return own;
  const open = before.lastIndexOf('{'), up = Math.max(0, at - 300) + open;
  if (open < 0) return '';
  return /(['"])([\w.]+)\1\s*,\s*$/.exec(said.slice(Math.max(0, up - 80), up))?.[2] ?? holder(code, said, up);
}

/** Who a pattern refuses although it takes a plain one, and of what kind. A pattern for anything else refuses the plain one too. */
function turnedAway(what: string, source: string, flags: string): { readonly kind: keyof typeof REAL; readonly away: readonly string[] } | null {
  const alone = /^name_?(?:re|regexp?|pattern)?$/i.test(what); // of a person, a file or a room
  const kind = /e-?mail/i.test(what) ? 'email' : /post_?code/i.test(what) ? 'postcode'
    : alone || /(?:first|last|full|given|family|middle|sur|customer|person|contact|legal)_?name/i.test(what) ? 'name' : null;
  if (kind === null) return null;
  const plain = { email: 'ann@example.com', postcode: 'LS1 4DY', name: alone ? 'Ann Lee' : 'Ann' }[kind];
  const taken = takes(source, flags, [plain, 'Room 12', ...REAL[kind]]), away = REAL[kind].filter((one) => !taken.includes(one));
  if (!taken.includes(plain) || (alone && taken.includes('Room 12'))) return null;
  return away.some((one) => one !== '毛泽东') ? { kind, away } : null; // Latin letters only can be meant, not all of them never is
}

/** All headers as text: by themselves, or as one field beside others of a request that came in. */
const HEADERS = /\bJSON\.stringify\(\s*(?:(?:\w+\.)*headers\s*[,)]|\{[^{}]*?(?:\bheaders\s*:\s*|\.\.\.)(?:\w+\.)*req(?:uest)?\.headers\s*[,}])/g;
const LOCAL_ONLY = /127\.0\.0\.1|localhost|loopback/;
const NEXT = /\.get\(\s*(['"])(?:next|back|return|return_?to|redirect|redirect_?(?:to|uri|url)|continue|callback_?url)\1\s*\)/gi;

const SECRET_ENV = new RegExp(
  '(?:^|_)(?:API_KEY|AUTH_SECRET|JWT_SECRET|SESSION_SECRET|WEBHOOK_SECRET|SIGNING_SECRET|SIGNING_KEY|'
  + 'MASTER_KEY|ENCRYPTION_KEY|ADMIN_TOKEN|PRIVATE_KEY|DB_PASSWORD|CLIENT_SECRET)$',
);
const ENV_FALLBACK = /\b(?:process\.)?env(?:\.([A-Z][A-Z0-9_]*)|\[['"]([A-Z][A-Z0-9_]*)['"]\])\s*(?:\?\?|\|\|)\s*(['"`])([^'"`\n$]*)\3/g;
const CACHE_CONTROL = /(['"`])cache-control\1\s*[,:=]\s*(['"`])([^'"`\n]+)\2/gi;
const SIG_NAME = /\b(?:expected|computed|actual|given|received|header|req|raw)?_?(?:sig(?:nature)?|hmac)\b/i;

/** What only the raw text shows, because it sits in strings. `code` says where a comment or a string begins. */
function inText(text: string, code: string, add: (rule: Mistake['rule'], from: number, to: number, message: string, fix: string) => void): void {
  for (const m of text.matchAll(NEXT)) {
    // `safe(params.get('next'))`: a function from another file has the last word. One in this file is read: a test
    // for a leading `//` still lets `/\\evil.example` out. `new URL(...)` around the address itself does not count.
    const before = (code.slice(0, m.index).split('\n').at(-1) ?? '').replace(/\bnew\s+\w+\s*\((?:[^()]|\([^()]*\))*\)/g, ''), open = before.lastIndexOf('(');
    const caller = before.slice(0, open), by = /([A-Za-z_$][\w$]*)\s*$/.exec(caller)?.[1] ?? '';
    const wrapped = open > before.lastIndexOf(')') && by !== '' && !/^(?:if|while|switch|return)$/.test(by);
    const own = local(code, by); // it may look the address up in a list
    if (code[m.index] !== '.' || (wrapped && (own === '' || /\.(?:includes|has)\(/.test(own))) || /\.origin\b/.test(code)) continue;
    add('open-redirect', m.index, m.index + m[0].length, 'whoever wrote the link decides where the browser goes next, also to another site',
      'Resolve it with `new URL(next, home)` and send the browser there only when `.origin` is still ours. '
      + 'A test for a leading `/` lets `/\\evil.example` through.');
  }
  const quotes = /\.replace(?:All)?\(\s*(?:\/"\/g|'"'|"\\"")\s*,\s*(?:'""'|"\\"\\""|`""`)\s*\)/.exec(text);
  if (quotes && /csv/i.test(text) && !/\[[^\]\n]*=[^\]\n]*@[^\]\n]*\]|\[[^\]\n]*@[^\]\n]*=[^\]\n]*\]/.test(text)) {
    add('csv-formula', quotes.index, quotes.index + quotes[0].length,
      'a cell that begins with =, +, - or @ is run as a formula when a person opens this in Excel',
      "When a person may open it, put a `'` before any typed value that begins with one of `= + - @`, a tab or a line break.");
  }
  for (const m of text.matchAll(CACHE_CONTROL)) {
    if (code[m.index] === ' ' && !/^\s*$/.test(code.slice(m.index, m.index + 1))) continue;
    const value = (m[3] ?? '').toLowerCase();
    if (/\b(?:public|private)\b/.test(value) && !/\b(?:s-maxage|max-age|no-store|no-cache|must-revalidate)\b/.test(value)) {
      add('cache-without-ttl', m.index, m.index + m[0].length,
        'this cache header names no greatest allowed age, so an old answer can be served without bound',
        'Set `max-age=<seconds>` (or `s-maxage=<seconds>`, `no-store`, `no-cache`, or `must-revalidate`) next to `public` or `private`.');
    }
  }
}

const ONLY_NEW = /^(['"`])(?:[wa]x|x[wa])\+?\1$|\bO_EXCL\b/;
const MADE = /(?<![\w$])(?:(?:fs|fsp|promises)\.)*(open|openSync|writeFile|writeFileSync)\s*\(/g;
const REMOVED = /(?<![\w$])(?:(?:fs|fsp|promises)\.)*(?:rm|rmSync|unlink|unlinkSync)\s*\(/g;
const ASKS_ALIVE = /\bprocess\.kill\s*\([^()]*,\s*0\s*\)/;

/** The path a call makes only when nothing is there yet: `openSync(path, 'wx')`, `writeFileSync(path, pid, { flag: 'wx' })`. */
function madeOnlyNew(said: string, open: number, call: string): string | null {
  const [path = '', second, third] = args(said, open).list, flags = call.startsWith('open') ? second : /\bflag\s*:\s*([^,}]+)/.exec(third ?? '')?.[1];
  return path !== '' && flags !== undefined && ONLY_NEW.test(flags.trim()) ? path : null;
}

/**
 * A lock file that names its holder, made where it stands and so empty for a moment, and taken from a dead holder by reading it and removing it.
 * A second process reads nobody, or a dead one, and removes the lock that the first has just taken: both go in. Mended in two projects on one
 * day; it happened in 295 of 1,245 rounds of two real processes started together. Written beside and linked into place, it is left alone.
 */
function twoHoldTheLock(code: string, said: string): readonly (readonly [number, number])[] {
  if (!ASKS_ALIVE.test(said)) return [];
  const alive = [...said.matchAll(/\b(?:function\s+([\w$]+)|(?:const|let|var)\s+([\w$]+)\s*=)/g)]
    .map((d) => d[1] ?? d[2] ?? '').filter((name) => name !== '' && ASKS_ALIVE.test(local(said, name)));
  const asksAlive = new RegExp([ASKS_ALIVE.source, ...alive.map((name) => `(?<![\\w$.])${name.replaceAll('$', '\\$')}\\s*\\(`)].join('|'));
  const removed = [...code.matchAll(REMOVED)].map((r) => ({ at: r.index, path: args(said, r.index + r[0].length - 1).list[0] ?? '' }));
  const seen = new Set<string>();
  return [...code.matchAll(MADE)].flatMap((m) => {
    const open = m.index + m[0].length - 1, path = madeOnlyNew(said, open, m[1] ?? '');
    if (path === null || seen.has(path)) return [];
    const name = literal(path).replaceAll(/\s+/g, '\\s*');
    if (new RegExp(`(?<![\\w$])(?:link|rename)(?:Sync)?\\s*\\(\\s*${name}\\s*,`).test(said)) return []; // made aside, then put in place
    if (!removed.some((r) => r.path === path && asksAlive.test(said.slice(Math.max(0, r.at - 400), r.at)))) return [];
    seen.add(path);
    return [[m.index, args(code, open).close] as const];
  });
}

/** The name says that it reaches people, and does not say that it only pretends to. */
const REACHES = /mail|email|sms|notify|sender|messaging/i;
const PRETENDS = /(?<![a-z])(?:dev|fake|mock|stub|dummy|noop|dry-?run|sandbox|preview|local|demo|examples?|console|memory|types?|schema)(?![a-z])/i;
const CLAIMS = /\b(?:sent|delivered)\s*:\s*true\b/g;
const ON_DISK = /(?<![\w$])(?:writeFile|appendFile)(?:Sync)?\s*\(|\bconsole\.(?:log|info)\s*\(/;
/** Anything that could carry a message away from this computer: a request, a socket, a program, a queue, a database, a client handed in. */
const CARRIES = new RegExp('\\b(?:fetch|axios|got|undici|WebSocket|spawn(?:Sync)?|exec(?:File)?(?:Sync)?|sendmail|createConnection|createTransport)\\b'
  + '|\\.\\s*(?:send\\w*|deliver\\w*|post|put|request|publish|enqueue|push\\w*|add|insert\\w*|query|run|execute|emit|notify|dispatch|connect|call|create)'
  + '\\s*(?:<[^>()]*>)?\\s*\\(|\\w*(?:transport|client|provider|gateway|queue|outbox)\\w*', 'i');
/** What an import may bring without bringing a way out. Anything else may do the sending. */
const HARMLESS = new RegExp('^(?:node:)?(?:fs|path|os|url|util|crypto|assert|events|timers|process|perf_hooks|buffer)(?:/promises)?$'
  + '|(?:^|[/.-])(?:log|logger|config|env|types?|schema|format|templates?|constants?|errors?)(?:\\.\\w+)?$', 'i');

/** `return { sent: true }` in a file that has written the message to disk or to the log and has no way to send it. */
function saysSent(file: string, code: string, said: string): readonly number[] {
  const name = file.split('/').at(-1) ?? '';
  if (!REACHES.test(name) || PRETENDS.test(file) || !ON_DISK.test(code) || CARRIES.test(code)) return [];
  const used = said.replaceAll(/\bimport\s+type\b[^;'"]*(['"])[^'"\n]*\1/g, '');
  const from = [...used.matchAll(/\b(?:from|import|require\s*\(|import\s*\()\s*(['"])([^'"\n]+)\1/g)].map((m) => m[2] ?? '');
  if (!from.every((one) => HARMLESS.test(one))) return [];
  return [...code.matchAll(CLAIMS)].map((m) => m.index).filter((at) => {
    let open = at - 1;
    for (let depth = 0; open >= 0; open--) {
      if (')]}'.includes(code[open] ?? '')) depth++;
      else if ('([{'.includes(code[open] ?? '') && depth-- === 0) break;
    }
    return /(?:\breturn|=>\s*\(|\bresolve\s*\(|\bjson\s*\()\s*$/.test(code.slice(Math.max(0, open - 40), Math.max(0, open))); // an answer, not a type
  });
}

const ASKS_OVER_HTTP = /(?<![\w$.])(?:https?\.)?(?:request|get|https?Request|https?Get)\s*\(/g;
/** `(answer: IncomingMessage, res: ServerResponse) {` */
const HANDED_BOTH = /\(\s*([\w$]+)\s*:\s*(?:http\.)?IncomingMessage\s*,\s*[\w$]+\s*:\s*(?:http\.)?ServerResponse\b[^(){}]*\)[^(){};]*\{/g;
/** Ends the reader, or hears of the end, some other way than the one `pipe` gives. */
const hearsTheEnd = (name: string): RegExp =>
  new RegExp(`(?<![\\w$.])${literal(name)}\\s*\\.(?:on|once|addListener)\\(\\s*['"](?:close|aborted|error)['"]`
    + `|\\b(?:pipeline|finished)\\s*\\([^;]*(?<![\\w$.])${literal(name)}(?![\\w$])`);

/**
 * `http.get(url, (answer) => answer.pipe(res))`. When the server behind dies in the middle of its answer, `pipe` neither ends nor closes `res`, and
 * whoever reads it waits for ever. Tried on Node 24: still waiting after 3 s, and told after 54 ms with `pipeline`.
 */
function leavesTheReaderWaiting(code: string, said: string): readonly (readonly [number, number])[] {
  if (!NODE_HTTP.test(said)) return [];
  /** Where `name` is piped into a response between `from` and `to`, and nothing there hears of its end. */
  const piped = (name: string, from: number, to: number): readonly (readonly [number, number])[] => {
    if (hearsTheEnd(name).test(said.slice(from, to))) return [];
    const at = new RegExp(`(?<![\\w$.])${literal(name)}\\.pipe\\(\\s*(?:\\w+\\.)*(?:res|response|reply|raw)\\s*[,)]`).exec(code.slice(from, to));
    return at === null ? [] : [[from + at.index, from + at.index + at[0].length]];
  };
  const asked = [...code.matchAll(ASKS_OVER_HTTP)].flatMap((m) => {
    const open = m.index + m[0].length - 1, { list, close } = args(code, open);
    const name = /^(?:async\s+)?(?:\(\s*([\w$]+)\s*(?::[^(),]*)?\)\s*=>|([\w$]+)\s*=>|function\b[^(]*\(\s*([\w$]+))/.exec(list.at(-1) ?? '');
    return piped(name?.[1] ?? name?.[2] ?? name?.[3] ?? '-', open, close);
  });
  const handed = [...code.matchAll(HANDED_BOTH)].flatMap((m) => {
    const open = m.index + m[0].length - 1, name = m[1] ?? '';
    return /^req/i.test(name) ? [] : piped(name, open, args(code, open).close); // a request sent back is an echo
  });
  return [...new Map([...asked, ...handed].map((one) => [one[0], one])).values()];
}

const PAGE_CLOSES = /\b(?:addEventListener\s*\(\s*(['"])(?:pagehide|beforeunload|unload)\1\s*,|on(?:pagehide|beforeunload|unload)\s*=(?!=))\s*/g;

/** A `fetch` in what runs while the page closes: the browser ends it with the page, unless it says `keepalive`. */
function cutOffWithThePage(code: string, said: string): readonly (readonly [number, number])[] {
  const found = [...said.matchAll(PAGE_CLOSES)].filter((m) => code[m.index] !== ' ').flatMap((m) => { // ' ': in a comment or a string
    const from = m.index + m[0].length, name = /^([A-Za-z_$][\w$]*)\s*[,);\n]/.exec(code.slice(from))?.[1];
    const open = m[1] === undefined ? code.indexOf('{', from) : code.indexOf('(', m.index), body = name === undefined ? '' : local(code, name);
    const [start, end] = name === undefined ? [from, args(code, open).close] : [code.indexOf(body), code.indexOf(body) + body.length];
    return [...code.slice(start, end).matchAll(/(?<![\w$.])(?:(?:globalThis|window)\.)?fetch\s*\(/g)].flatMap((f) => {
      const at = start + f.index, { list, close } = args(code, at + f[0].length - 1), options = list[1];
      const kept = options !== undefined && (!options.startsWith('{') || args(options, 0).list.some((one) => /^(?:keepalive\b|\.\.\.|\[)/.test(one)));
      return list.length === 0 || kept ? [] : [[at, close] as const];
    });
  });
  return [...new Map(found.map((one) => [one[0], one])).values()];
}

/** What a caller typed or sent. A count from a database is a number, and a web server has read `content-length` before we do. */
const OUTSIDE = /\b(?:req|request|query|params|searchParams|body|formData)\b(?!\s*\()/, SURE = /content-length|\.query\s*\(|\brows\b|\.(?:length|size)\b/i;
const READ_AS_NUMBER = String.raw`(?:Number|parseFloat|(?:Number\.)?parse(?:Int|Float))`;
/** Anything that tells a number from no number, or puts one in its place. */
const KNOWS_NUMBERS = /isNaN|isFinite|is(?:Safe)?Integer|\\d|\bz\.|\bMath\.(?:min|max)\b/;

/**
 * `if (Number(body.seats) > 8) refuse`. NaN is not more than anything, nor less, so what is no number at all gets past every such limit.
 */
function letsNaNIn(said: string, code: string, open: number, close: number): boolean {
  const asks = code.slice(open + 1, close), then = branch(said, code, close);
  if (!/[<>]/.test(asks.replaceAll('=>', '')) || !/\bthrow\b|\b4[0-2]\d\b|\breturn\s+false\b/.test(then)) return false;
  const start = Math.max(0, open - 600), before = code.slice(start, open), around = said.slice(Math.max(0, open - 600), close);
  if (KNOWS_NUMBERS.test(around) || /!/.test(asks.replaceAll(/!==?/g, ''))) return false;
  const inline = [...asks.matchAll(new RegExp(`(?<![\\w$.])${READ_AS_NUMBER}\\s*\\(`, 'g'))].some((m) => {
    const from = m.index + m[0].length - 1, end = args(asks, from).close;
    const given = said.slice(open + 1 + from, open + 1 + end);
    return OUTSIDE.test(given) && !SURE.test(given) && (/^\)\s*[<>]/.test(asks.slice(end)) || /[<>]=?\s*$/.test(asks.slice(0, m.index)));
  });
  if (inline) return true;
  return [...before.matchAll(new RegExp(`\\b(?:const|let)\\s+([\\w$]+)\\s*=\\s*(${READ_AS_NUMBER}\\s*\\([^;\\n]*\\))\\s*(?:;|\\n)`, 'g'))]
    .some((m) => {
      const [all, name = '', read = ''] = m, given = said.slice(start + m.index, start + m.index + all.length);
      return OUTSIDE.test(given) && !SURE.test(given) && args(read, read.indexOf('(')).close === read.length - 1
      && new RegExp(`(?<![\\w$.])${literal(name)}\\s*[<>]|[<>]=?\\s*${literal(name)}(?![\\w$.(])`).test(asks);
    });
}

/** The whole string around a place in it: `code` holds nothing there. */
function wholeString(code: string, said: string, at: number): readonly [number, number] {
  let from = at, to = at;
  while (from > 0 && (code[from - 1] ?? '').trim() === '') from--;
  while (to < code.length && (code[to] ?? '').trim() === '') to++;
  return [from + said.slice(from, to).search(/\S/), from + said.slice(from, to).trimEnd().length];
}

/** Whether an error thrown at `at` is caught by a `try` around it in this file. */
function caught(code: string, at: number): boolean {
  for (let i = at - 1, depth = 0; i >= 0; i--) {
    if (code[i] === '}') depth++;
    else if (code[i] === '{' && depth-- === 0) { depth = 0; if (/\btry\s*$/.test(code.slice(Math.max(0, i - 12), i))) return true; }
  }
  return false;
}

/** `decodeURIComponent(url.pathname)` in a server of node:http that catches nothing: it throws on `/%`, and an error nobody catches ends the program. */
function endsOnAPercent(code: string, said: string): readonly number[] {
  const made = /\bcreateServer\s*\(/.exec(code);
  if (!made || HERE.test(said)) return []; // on this computer alone, only its owner can ask for `/%`
  const handler = code.slice(made.index, args(code, made.index + made[0].length - 1).close);
  if (!handler.includes('=>') && !/\bfunction\b/.test(handler)) return []; // made elsewhere, and so may the net be
  if (/\btry\b|\.catch\s*\(/.test(handler) || /\buncaughtException\b/.test(said)) return [];
  return [...code.matchAll(/(?<![\w$.])decodeURI(?:Component)?\s*\(/g)].filter((m) => {
    const open = m.index + m[0].length - 1;
    return /\bpathname\b|\b(?:req|request)\.url\b|\bcookie/i.test(code.slice(open, args(code, open).close)) && !caught(code, m.index);
  }).map((m) => m.index);
}

function inCode(file: string, text: string): Mistake[] {
  const { code, comments } = lexJs(text, file.endsWith('x')), starts = lineStarts(text), found: Mistake[] = [];
  const said = without(text, comments);
  const add = (rule: Mistake['rule'], from: number, to: number, message: string, fix: string): void => {
    found.push({ rule, file, line: lineAt(starts, from), end: lineAt(starts, to), message, fix });
  };
  for (const one of lessons ??= readLessons()) {
    for (const { from, to } of findLesson(one, text, file.endsWith('x'))) add(`lesson/${one.id}`, from, to, one.message, one.fix);
  }
  for (const m of code.matchAll(/(?<![\w$.]|function\s+)(?:globalThis\.)?fetch\s*\(/g)) {
    const { list, close } = args(code, m.index + m[0].length - 1);
    const handler = /^\s*(?::\s*[\w.]+(?:<[^;{]*>)?\s*)?\{/.test(code.slice(close + 1, close + 200)); // `fetch(request): Response {` makes one
    if (list.length === 0 || handler || !unlimited(list)) continue;
    add('no-time-limit', m.index, close, 'this request has no time limit: when the other side goes silent, the caller waits for ever',
      'Pass `signal: AbortSignal.timeout(5_000)`, or a time that suits the caller, and handle the error it throws.');
  }
  for (const m of NODE_HTTP.test(said) && !LIMITED_LATER.test(code) ? code.matchAll(/(?<![\w$.])https?\.(?:request|get)\s*\(/g) : []) {
    const open = m.index + m[0].length - 1, { close } = args(code, open);
    if (!waitsForEver(args(said, open).list)) continue;
    add('no-time-limit', m.index, close, 'this request has no time limit: when the other side goes silent, the caller waits for ever',
      'Pass `signal: AbortSignal.timeout(15_000)` in the options, and handle the error it gives. `timeout` alone only tells you: destroy the request then.');
  }
  for (const at of saysSent(file, code, said)) {
    add('says-sent', at, at, 'this says the message was sent, and all it did was write it to a file or a log',
      'Send it, and say so when the other side took it. Until then answer `sent: false` with the reason, or put `dev` or `fake` in the name of the file.');
  }
  for (const m of code.matchAll(/\bPromise\.(?:all|allSettled)\s*(?:<[^>()]*>)?\s*\(/g)) {
    const { list, close } = args(code, m.index + m[0].length - 1);
    if (!list[0] || !unbounded(list[0])) continue;
    add('no-bound', m.index, close, 'this sends one request for every item at the same time, however many there are',
      'Work through the list with a fixed number at once, such as 10.');
  }
  const reads = /\bfor\s+await\s*\(\s*(?:const|let|var)\s+\w+\s+of\s+(?:\w+\.)?(?:req|request)\s*\)|\b(?:req|request)\.on\(\s*(['"])data\1\s*,/g;
  for (const m of LOCAL_ONLY.test(text) ? [] : text.matchAll(reads)) {
    if (/^\s/.test(code.slice(m.index))) continue; // in a comment or a string
    const from = m.index + m[0].length, after = code.slice(from).trimStart(), block = /^[^;\n]*\{/.exec(after);
    const body = block ? after.slice(0, args(after, block[0].length - 1).close) : after.slice(0, after.search(/[;\n]|$/));
    if (!/\+=|\.push\(/.test(body) || /[<>]/.test(body.replaceAll('=>', ''))) continue;
    add('no-cap', m.index, m.index + m[0].length, 'this keeps everything the caller sends in memory, however much that is',
      'Count the bytes as they come in, and stop with status 413 above a size that suits the route, such as 1 MB.');
  }
  for (const m of code.matchAll(/\bsetInterval\s*\(/g)) {
    const { list, close } = args(code, m.index + m[0].length - 1);
    if (!list[0] || !overlaps(code, list[0])) continue;
    add('overlaps-itself', m.index, close, 'the timer starts the next run while the last one is still busy, so slow work is done twice at the same time',
      'Skip a turn while the last run is busy (`if (busy) return; busy = true;` and `finally { busy = false; }`), '
      + 'or start the next timer when the work is done.');
  }
  for (const m of code.matchAll(/\bif\s*\(/g)) {
    const open = m.index + m[0].length - 1, { close } = args(code, open), lost = unset(said, code, open, close);
    if (lost && (PAID.test(code.slice(lost.from, lost.to)) || SAYS_PAID.test(said.slice(lost.from, lost.to)))) {
      add('paid-without-the-key', m.index, close, `while ${lost.key} is not set, this counts an order as paid, and nobody has paid`,
        'Stop the program at the start, or answer 503, when the key is missing. A test sets a made-up key and talks to a pretend payment company. '
        + 'When an old test orders without paying, change that test.');
    }
    const lets = lost && LETS_IN.test(said.slice(lost.from, lost.to)) && ASKS_WHO.test(said.slice(lost.to, lost.end)) && !HERE.test(said);
    const key = lets ? lost.key : openWhenUnset(said, code, open, close);
    if (key === null) continue;
    add('open-when-unset', m.index, close, `while ${key} is not set, this lets everybody in, and nothing says so`,
      'Refuse when the key is missing (`if (!key || given !== key)`), or stop the program at the start and name the setting that is missing. '
      + 'When it is meant to be open without a key, print that at the start.');
  }
  for (const m of code.matchAll(/\/( +)\/([a-z]*)/g)) {
    const from = m.index + 1, source = text.slice(from, from + (m[1] ?? '').length);
    if (!/^\^[^]*\$$/.test(source)) continue; // it judges the whole text, not a part of it
    const it = turnedAway(judges(code, said, m.index, m.index + m[0].length), source, m[2] ?? '');
    if (it === null) continue;
    add('turns-people-away', m.index, m.index + m[0].length, `this refuses ${WHO[it.kind]} ${it.away.slice(0, 3).join(', ')}`, ASK[it.kind]);
  }
  for (const m of code.matchAll(HEADERS)) {
    const before = code.slice(0, m.index); // an argument or a field may go to a program that needs them. A sentence or a log does not.
    if (!m[0].includes('{') && !/(?:\$\{|\+)\s*$/.test(before) && !/\b(?:console|log|logger)\.\w+\([^;]*$/.test(before)) continue;
    add('secrets-in-text', m.index, m.index + m[0].length,
      'all headers go into the text, and with them the cookie, the token and the API key of whoever called',
      'Write only the headers you need by name, or hide the value of authorization, cookie and every name with token, key or secret in it. '
      + 'Do the same for the body and the address.');
  }
  for (const m of said.includes('payment_status') ? [] : said.matchAll(COMPLETED)) {
    const before = said.slice(0, m.index), after = said.slice(m.index + m[0].length); // a list of names to subscribe to acts on none of them
    if (!/(?:==|\bcase)\s*$/.test(before) && !/^\s*(?:==|:|\]\s*[:=]|[^\]\n]*\]\.includes\()/.test(after)) continue;
    add('paid-too-early', m.index, m.index + m[0].length,
      'the buyer has finished the page, but the money may still be on its way: nothing here reads payment_status',
      "Hand over when `session.payment_status` is not 'unpaid', and do the same on `checkout.session.async_payment_succeeded`. "
      + 'A bank payment finishes the page days before the money comes, or never pays.');
  }
  for (const m of code.matchAll(/\bObject\.fromEntries\s*\(/g)) {
    const { close } = args(code, m.index + m[0].length - 1), list = said.slice(m.index, close);
    if (!/\.split\(\s*(['"`]),\1/.test(list) || !/\.split\(\s*(['"`])=\1/.test(list) || !/\bcreateHmac\b|\bsubtle\b/.test(code)) continue;
    add('last-signature-wins', m.index, close, 'a signature header may hold two v1 parts, and this keeps only the last one',
      'Keep every v1 part, and accept the message when one of them matches. While you change the secret, both the old and the new one sign.');
  }
  for (const [from, to] of neverStarts(said, code)) {
    add('never-starts', from + code.slice(from, to).search(/\S/), to, 'started through a link, this file does nothing and exits 0, which reads as a pass',
      'Write `if (import.meta.main)` (Node 24.2 and newer), or compare `realpathSync(process.argv[1])` with `realpathSync(fileURLToPath(import.meta.url))`.');
  }
  for (const [from, to] of twoHoldTheLock(code, said)) {
    add('two-hold-the-lock', from, to, 'this lock is made empty and its holder written after; another process that reads it then, or reads a dead holder, '
      + 'removes it and goes in too', 'Write the pid to a file of your own beside it and `linkSync` that into place, so the lock never stands empty. '
      + 'Let only the holder of a second lock (`<lock>.clearing`) remove a dead one, after it reads the holder again.');
  }
  for (const m of said.matchAll(ENV_FALLBACK)) {
    const key = m[1] ?? m[2] ?? '';
    if (!SECRET_ENV.test(key) || code[m.index] === ' ') continue;
    add('missing-setting-default', m.index, m.index + m[0].length,
      `${key} falls back to a literal default instead of stopping the program when it is missing`,
      'Validate required settings at startup (for example with `parseEnv` from `packages/contract/env.ts`) and give no default to a secret or guard key.');
  }
  if (/\bcreateHmac\b|\bsubtle\.verify\b|\bconstructEvent\b/.test(code)) {
    for (const m of said.matchAll(/\bcreateHmac\s*\([^()]*\)\s*\.update\(\s*JSON\.stringify\(/g)) {
      if (code[m.index] === ' ') continue;
      add('weak-signature-check', m.index, m.index + m[0].length,
        'this signs re-serialized JSON instead of the exact raw bytes that arrived, so whitespace or key order breaks verification',
        'Verify the HMAC over the exact raw request bytes before parsing JSON.');
    }
    for (const m of code.matchAll(/[!=]==?/g)) {
      const [start, end] = sides(code, m.index, m.index + m[0].length), expr = said.slice(start, end);
      if (/\btypeof\b/.test(expr) || /\.(?:length|startsWith|endsWith)\b/.test(expr) || /\b(?:null|undefined)\b|['"`]{2}/.test(expr)) continue;
      if (!SIG_NAME.test(expr) && !/\bcreateHmac\b/.test(expr)) continue;
      if (/timingSafeEqual/.test(said.slice(Math.max(0, start - 120), end + 120))) continue;
      add('weak-signature-check', start + code.slice(start, end).search(/\S/), end,
        'this compares a signature with a plain equality operator instead of a constant-time comparison',
        'Compare the expected and received signatures as text of equal length with `crypto.timingSafeEqual`.');
    }
  }
  for (const [from, to] of leavesTheReaderWaiting(code, said)) {
    add('reader-waits-for-ever', from, to,
      'when the server behind this dies in the middle of its answer, `pipe` tells nobody, and whoever reads here waits for ever',
      'Use `pipeline(answer, res, () => {})` from node:stream in place of `answer.pipe(res)`: it closes each side when the other one goes.');
  }
  for (const [from, to] of cutOffWithThePage(code, said)) {
    add('lost-when-the-page-closes', from, to, 'this is sent while the page closes, and the browser ends it together with the page, so it may never arrive',
      'Pass `keepalive: true` (up to 64 KB), or use `navigator.sendBeacon`.');
  }
  for (const m of code.matchAll(/\bif\s*\(/g)) {
    const open = m.index + m[0].length - 1, { close } = args(code, open);
    if (!letsNaNIn(said, code, open, close)) continue;
    add('not-a-number-gets-in', m.index, close, 'what is not a number becomes NaN, every comparison with NaN is false, and so it gets past this limit',
      'Refuse it first: `if (!Number.isFinite(n) || n > MOST)`. For a whole number use `Number.isSafeInteger(n)`.');
  }
  for (const at of endsOnAPercent(code, said)) {
    add('percent-stops-it', at, at, 'an address with a single `%` in it makes this throw, nothing catches it, and the server stops for everybody',
      'Put it in a `try` and answer 400 when it throws.');
  }
  for (const m of said.matchAll(/\bfrom\s+(?:pg_catalog\.)?pg_locks\b/gi)) {
    const [from, to] = wholeString(code, said, m.index), sql = said.slice(from, to);
    if (!/\badvisory\b/i.test(sql) || /current_database|\bdatname\b|pg_backend_pid|\bpid\s*=\s*(?:\$|any\b)/i.test(sql)) continue;
    add('locks-of-every-database', from, to, 'pg_locks shows the locks of every database on the server, so a lock held in another one counts as held here',
      'Add `AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`.');
  }
  inText(text, code, add);
  return found;
}

const LOCKS: Readonly<Record<string, string>> = {
  'set-not-null': 'SET NOT NULL reads the whole table while nobody can read or write it',
  'constraint-not-valid': 'adding this constraint reads the whole table while nobody can write to it',
  'alter-column-type': 'changing the type can rewrite the whole table while nobody can read or write it',
};
const LINT = { priorFunctions: null, allowMarker: 'migration-allow', contractMarker: 'contract:', reasonMin: 10, runnerSetsTimeouts: true };

/**
 * NOT VALID and VALIDATE side by side. Many runners send a file as one transaction, and the lock of the first lasts until it ends.
 * On 8 million rows in Postgres 16 a reader waited 1,304 ms that way, and 64 ms with the two in files of their own.
 */
function provedAtOnce(file: string, text: string): Mistake[] {
  const added = new Set<string>(), found: Mistake[] = [];
  for (const { sql, line } of statements(text)) {
    const name = /\b(add|validate)\s+constraint\s+(?:if\s+not\s+exists\s+)?("[^"]+"|\w+)/i.exec(sql);
    if (/^\s*commit\b/i.test(sql)) added.clear();
    else if (name?.[2] && /^add$/i.test(name[1] ?? '') && /\bnot\s+valid\b/i.test(sql)) added.add(name[2]);
    else if (name?.[2] && /^validate$/i.test(name[1] ?? '') && added.has(name[2])) {
      found.push({ rule: 'locks-the-table', file, line, end: line,
        message: 'run as one transaction, this file keeps the table locked while VALIDATE CONSTRAINT reads all of it',
        fix: 'Move VALIDATE CONSTRAINT to a migration file of its own, after this one.' });
    }
  }
  return found;
}

function inMigration(file: string, text: string): Mistake[] {
  const locks = lintMigration(text, LINT).flatMap(({ rule, line }): Mistake[] => {
    const message = LOCKS[rule], before = text.split('\n').slice(0, line).join('\n');
    if (!message || (rule === 'set-not-null' && /\bvalidate\s+constraint\b/i.test(before))) return [];
    const fix = rule === 'alter-column-type' ? 'Add a new column, fill it in steps, switch the readers, then drop the old one.'
      : 'Set a lock_timeout, add it as `CHECK (...) NOT VALID` (or the constraint with NOT VALID), and run VALIDATE CONSTRAINT in the next migration file.';
    return [{ rule: 'locks-the-table', file, line, end: line, message, fix }];
  });
  return [...locks, ...provedAtOnce(file, text)].toSorted((a, b) => a.line - b.line);
}

/**
 * How each rule did on 47 findings in four real projects, judged by hand on 24 December 2026. `stop`: right every time, so a change that adds
 * one is refused. `lead`: wrong more often than right, so only somebody who asks for it sees it (`siso-mistakes`). The rest warn.
 */
export const PROVEN: Readonly<Partial<Record<Mistake['rule'], 'stop' | 'lead'>>> = {
  'never-starts': 'stop', 'locks-the-table': 'stop',
  'overlaps-itself': 'lead', 'open-redirect': 'lead', 'csv-formula': 'lead', 'no-bound': 'lead', 'no-cap': 'lead',
};

/**
 * Effective enforcement for any rule: `stop` refuses a change, `warn` reports without blocking, `lead` stays silent unless asked.
 * Promoted lessons start at `warn` and escalate to `stop` once graduated to `block` with verified zero-FP corpus evidence.
 */
export function enforcementOf(rule: Mistake['rule'], loaded?: readonly Lesson[]): 'stop' | 'warn' | 'lead' {
  const builtin = PROVEN[rule];
  if (builtin !== undefined) return builtin;
  if (rule.startsWith('lesson/')) {
    const id = rule.slice('lesson/'.length);
    const hit = (loaded ?? (lessons ??= readLessons())).find((l) => l.id === id);
    return hit?.enforcement === 'block' ? 'stop' : 'warn';
  }
  return 'warn';
}

/** What one file holds of the mistakes above, in the order they appear. Tests and generated files are left alone. */
export function knownMistakes(file: string, text: string): Mistake[] {
  if (MIGRATION.test(file)) return TEST.test(file) ? [] : inMigration(file, text);
  return CODE.test(file) && !TEST.test(file) && !BUNDLED.test(text) ? inCode(file, text).toSorted((a, b) => a.line - b.line) : [];
}
