// What the code of a repo says about its program: the pages it names, the settings it reads and what its tests send. Nothing is run here.
import { basename } from 'node:path';
import { addresses } from './mounts.ts';

export type Code = readonly (readonly [string, string])[];
export interface Page { readonly path: string; readonly method: string }

const FORGOT = /forgot|lost|(?:request|send|mail)[\w-]*(?:reset|password)|(?:password|reset)-?(?:link|mail|request)/i;
const RESET = /reset|recover|(?:new|set|choose)-?password/i;
/** What pages are called that do this, and with which methods. Only where to look first: whoever tries them finds out (find-site.ts). */
const JOBS = {
  signUp: { name: /(?:sign-?up|register|join|(?:account|user|customer|member)s?)(?:\/email)?$/i, method: /^(?:POST|PUT)$/ },
  signIn: { name: /(?:log-?in|sign-?in|sessions?)(?:\/email)?$/i, method: /^(?:POST|PUT)$/ },
  signOut: { name: /(?:log-?out|sign-?out|sessions?)$/i, method: /./ },
  whoAmI: { name: /\/(?:me|whoami|(?:get-)?session|profile|account|user)$/i, method: /^GET$/ },
  change: { name: /password$/i, method: /^(?:POST|PUT|PATCH)$/ },
  forgot: { name: new RegExp(`${FORGOT.source}|${RESET.source}`, 'i'), method: /^(?:POST|PUT)$/ },
  reset: { name: RESET, method: /^(?:POST|PUT|PATCH)$/ },
} as const;
export type Job = keyof typeof JOBS;

/** Better Auth makes its pages itself, always the same ones. */
const BETTER = /\bbetterAuth\(/;
const BETTER_PAGES = ['sign-up/email', 'sign-in/email', 'sign-out', 'change-password', 'request-password-reset', 'reset-password'];
const PATH = /(['"`])(?:([A-Z]+) )?(\/[\w./:-]*)\1/g, METHOD = /\b(GET|POST|PUT|PATCH|DELETE)\b|\.(get|post|put|patch|delete)\(/;
const ON = /(\w+)\s*\.(?:get|post|put|patch|delete|all|route)\(\s*$/, HANGER = /\b(?:use|register|basePath|prefix)\W*$/;

/** Every page the code names, with the method that stands on the same line. Where none stands there, it may be looked at and it may be sent to. */
export function pagesIn(code: Code): readonly Page[] {
  const really = addresses(code);
  const said = code.flatMap(([file, text]) => text.split('\n').flatMap((line) => [...line.matchAll(PATH)].flatMap((m) => {
    const before = line.slice(0, m.index), [, big, small] = METHOD.exec(before.split(/[{};]/).at(-1) ?? '') ?? METHOD.exec(line) ?? [];
    const method = m[2] ?? (big ?? small ?? '').toUpperCase(), [, on] = ON.exec(before) ?? [], [, , , path = ''] = m;
    // A prefix is no page. `route` may say either: `app.route('/api', pages)` hangs pages under one, and `app.route('/login').post(…)` is a page.
    if (HANGER.test(before) || (/\broute\(\s*$/.test(before) && /^\s*,/.test(line.slice(m.index + m[0].length)))) return [];
    return (on === undefined ? [path] : really(file, on, path)).filter((at) => at !== '/').map((at) => ({ path: at, method }));
  })));
  // A path with an ending such as .css is a file.
  const known = said.filter((p) => p.method !== '');
  const loose = said.filter((p) => p.method === '' && !/\.\w+$/.test(p.path) && !known.some((k) => k.path === p.path));
  const theirs = code.some(([, text]) => BETTER.test(text)) ? BETTER_PAGES.map((p) => ({ path: `/api/auth/${p}`, method: 'POST' })) : [];
  const all = [...known, ...loose.flatMap(({ path }) => [{ path, method: 'POST' }, { path, method: 'GET' }]), ...theirs,
    ...(theirs.length === 0 ? [] : [{ path: '/api/auth/get-session', method: 'GET' }])];
  return all.filter((p, i) => all.findIndex(same(p)) === i);
}
export const same = (a: Page) => (b: Page): boolean => a.path === b.path && a.method === b.method;

/** The pages that may do this: first `likely`, those that have the name of it, and then all others that could. */
export function pagesFor(job: Job, all: readonly Page[]): { readonly likely: readonly Page[]; readonly others: readonly Page[] } {
  const { name, method } = JOBS[job], able = all.filter((p) => method.test(p.method));
  const likely = able.filter((p) => name.test(p.path) && !(job === 'signOut' && p.method !== 'DELETE' && /sessions?$/i.test(p.path)));
  // /password-reset sends the mail and /password-reset/confirm takes the link: the short one is tried first for the one, the long one for the other.
  const asks = (p: Page): number => Number(!FORGOT.test(p.path)) * 1000 + p.path.length;
  const sorted = job === 'forgot' ? likely.toSorted((a, b) => asks(a) - asks(b)) : job === 'reset' ? likely.toSorted((a, b) => asks(b) - asks(a)) : likely;
  return { likely: sorted, others: able.filter((p) => !likely.some(same(p)) && !(job === 'signOut' && p.method === 'GET')) };
}

const SETTING = /\b(?:process\.)?env(?:\.([A-Z][A-Z0-9_]*)|\[\s*['"]([A-Z][A-Z0-9_]*)['"]\s*\])/g, TAKEN_OUT = /\{([^{}]*)\}\s*=\s*process\.env\b/g;
/** The names of the settings that the code reads. */
export function settingsOf(code: Code): readonly string[] {
  const names = code.flatMap(([, text]) => [
    ...[...text.matchAll(SETTING)].map((m) => m[1] ?? m[2] ?? ''),
    ...[...text.matchAll(TAKEN_OUT)].flatMap((m) => (m[1] ?? '').match(/\b[A-Z][A-Z0-9_]*\b/g) ?? []),
  ]);
  return [...new Set(names)].toSorted();
}

interface Here { readonly port: string; readonly home: string; readonly mail: string; readonly folder: string }
/** What a setting with this name should be while a drill runs, or null when only its owner knows. Never something real. */
export function valueFor(name: string, { port, home, mail, folder }: Here): string | null {
  const ends = (words: string): boolean => new RegExp(`(?:^|_)(?:${words})$`).test(name), says = (words: string): boolean => new RegExp(words).test(name);
  if (/^(?:PATH|HOME|USER|SHELL|PWD|TMPDIR|NODE_\w+|npm_\w+)$/.test(name)) return null; // the computer's own: `node` is not found without PATH
  if (ends('PORT')) return port;
  if (says('MAIL|SMTP|RESEND|POSTMARK|SENDGRID') && ends('URL|HOST|API|ENDPOINT')) return mail;
  if (says('^(?:SITE|APP|PUBLIC|BASE|WEB|FRONTEND|HOME|SHOP)_') && ends('URL|ORIGIN|ADDRESS') || ends('ORIGIN')) return home;
  if (says('DB|DATABASE|SQLITE') && ends('URL|URI')) return `file:${folder}/data.db`;
  if (ends('DIR|FOLDER')) return folder;
  if (says('DB|DATABASE|SQLITE') || ends('FILE|PATH')) return `${folder}/${name.toLowerCase()}`;
  if (says('SECRET|KEY|TOKEN|PASS')) return 'made-up-for-the-drill-0123456789';
  return ends('URL|URI|HOST|ENDPOINT') ? 'http://127.0.0.1:9' : null;
}

const ASKS_TIME = /'now'|\bcurrent_timestamp\b|\bunixepoch\(/i, MOVED = /['"](?:node:sqlite|better-sqlite3)['"]/;
/** Whether the code asks a database what time it is, and one that a drill cannot make say another time: program.ts does it for these two. */
export const asksElsewhere = (code: Code): boolean => code.some(([, text]) => ASKS_TIME.test(text)) && !code.some(([, text]) => MOVED.test(text));

const LISTENS = /\blisten\(|\bserve\(/;
/** What you type to start the program, where its package.json does not say: the file with the name of one that also waits for visitors. */
export function mainOf(code: Code): string | undefined {
  const main = code.find(([f, text]) => /^(?:server|index|main|app)\.[cm]?[jt]s$/.test(basename(f)) && LISTENS.test(text))?.[0];
  return main === undefined ? undefined : `node ${main}`;
}

const OWN = /\/(?:me|my|mine|account|profile)\b/i;
/** Where a visitor leaves something, and the page that by its name lists them for somebody signed in: `POST /orders` and `GET /me/orders`,
 * `POST /book` and `GET /bookings`. */
export function keptIn(all: readonly Page[]): { readonly left: Page; readonly shown: Page } | undefined {
  const last = (p: Page): string => basename(p.path).toLowerCase(), free = all.filter((p) => !p.path.includes(':'));
  const lists = free.filter((p) => p.method === 'GET').toSorted((a, b) => Number(OWN.test(b.path)) - Number(OWN.test(a.path)));
  for (const left of free.filter((p) => p.method === 'POST')) {
    const shown = lists.find((p) => last(p).startsWith(last(left).replace(/s$/, '')));
    if (shown !== undefined) return { left, shown };
  }
  return undefined;
}

const QUOTED = /'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"/g;
/** Whether these are only words and numbers: nothing that must be worked out by running something. */
const plain = (object: string): boolean => /^(?:[\s{}[\],\d.-]|\w+\s*:|\b(?:true|false|null)\b)*$/.test(object.replace(QUOTED, '1'));

/** What the tests of a repo send with an address in it, as they wrote it. With `password` those that have one, or else those that have none. */
export function samplesIn(tests: Code, password: boolean): readonly string[] {
  const found = tests.flatMap(([, text]) => [...text.matchAll(/\{/g)].flatMap(({ index: at }) => {
    let deep = 0, end = at;
    do { deep += text[end] === '{' ? 1 : text[end] === '}' ? -1 : 0; end += 1; } while (deep > 0 && end < text.length);
    const object = text.slice(at, end);
    return deep === 0 && /\bemail\s*:/.test(object) && /\bpassword\s*:/.test(object) === password && plain(object) ? [object.replace(/\s+/g, ' ')] : [];
  }));
  return [...new Set(found)];
}
