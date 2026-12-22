// A site's owner hears when something fails for a real visitor: a crash, a refused request, an answer that never comes.
// Runs in a browser, a Cloudflare Worker and Node, and imports nothing.
//
//   In the page:    listen({ privacyPage: '/privacy' })
//   On the server:  const hear = hearUsers(sqlStore(db), { privacyPage: '/privacy', pages: ['/', '/shop/:id'], readKey })
//                   const answer = await hear(request)   // null: not for us, carry on
//
// Two walls:
//   1. What a visitor sent never reaches an agent. Anyone can post anything to a public address, and an agent could take it
//      for an order. A report gives the page (one from the site's own list), the kind of failure, the status, how many and
//      when, and nothing else. The words are stored with secrets cut out, for a person who opens the table.
//   2. It is off until the site says where it tells its visitors. Without `privacyPage` nothing is watched, stored or read.

export const KINDS = ['crash', 'refused', 'no-answer', 'unreachable', 'logged'] as const;
export type Kind = (typeof KINDS)[number];

/** What the page sends. */
export interface Seen { readonly kind: Kind; readonly status: number | null; readonly words: string }
/** What the server hears. `page` is from the site's own list, and `at` is the server's clock. */
export interface Fault { readonly at: number; readonly kind: Kind; readonly status: number | null; readonly page: string; readonly visitorWords: string }
/** The same fault on the same page, counted. */
export interface Counted {
  readonly page: string; readonly kind: Kind; readonly status: number | null; readonly times: number; readonly first: number; readonly last: number
}
/** What an owner, or their agent, is told. */
export interface ReportLine extends Omit<Counted, 'first' | 'last'> { readonly first: string; readonly last: string }

export interface Site {
  /** Where this site tells visitors that failures are recorded. Leave it out, and everything here is off. */
  readonly privacyPage?: string | undefined;
  /** The site's own pages, such as `/shop/:id`. A visitor's address is only ever reported as one of these. */
  readonly pages: readonly string[];
  /** The secret that opens the report, 32 characters or more. Leave it out, and nobody can read it over the web. */
  readonly readKey?: string | undefined;
  readonly path?: string;
  readonly now?: () => number;
  /** Told when faults could not be stored. The visitor's page is never told. */
  readonly onLost?: (faults: number) => void;
}
export interface FaultStore {
  add(faults: readonly Fault[]): Promise<void>;
  /** Everything heard on the UTC day of `at` and later. */
  since(at: number): Promise<readonly Counted[]>;
}

export const PATH = '/api/visitor-faults';
export const OTHER_PAGE = '(another page)';
/** An answer that takes this long is not coming, as far as the visitor is concerned. */
export const NO_ANSWER_MS = 30_000;
const DAY_MS = 86_400_000;
const KEEP_DAYS = 30, LINES_A_DAY = 200, WORDS_A_LINE = 4000, REPORT_LINES = 100;
const MAX_BATCH = 25, MAX_BYTES = 64 * 1024, MAX_WORDS = 1000, MIN_KEY = 32, LAST_DATE = Date.UTC(9999, 11, 31);

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
/** Only a refusal has a status: "crash 200" is something no page of ours sends. */
const isStatus = (kind: Kind, v: unknown): v is number => kind === 'refused' && typeof v === 'number' && Number.isInteger(v) && v >= 400 && v <= 599;
/** A page's address, so that a setting of null, "none" or "TODO" leaves it off. */
const isOn = (privacyPage: unknown): boolean => typeof privacyPage === 'string' && /^(?:\/|https?:\/\/)[!-~]*$/.test(privacyPage);

/** What each pattern cuts; a first group is kept, so a reader sees which secret it was. No look-behind: an iPhone before iOS 16.4
 *  cannot read a file that has one, and the page would lose all its code. Each must stay fast on any text: a visitor writes it. */
const SECRETS: readonly RegExp[] = [
  /()-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY(?: BLOCK)?-----|$)/g,
  /\b((?:set-)?cookies?\\?["']?\s*[:=]\s*|(?:proxy-)?authorization\\?["']?\s*[:=]\s*)[^\r\n]+/gi,
  /(:\/\/)[^\s/]+@/g,
  /\b((?:bearer|basic)\s+)[\w.~+/=:|%-]{6,}/gi,
  /\b((?:token|api-?key)\s+)(?=[\w.~+/=:|%-]*\d)[\w.~+/=:|%-]{6,}/gi,
  /()\beyJ[\w-]{6,}(?:\.[\w-]*){0,4}/g,
  /()\b(?:gh[oprsu]_|github_pat_|glpat-|npm_|shp(?:at|ca|pa|ss)_|sbp_|sb_secret_|hf_|re_|whsec_|[prs]k[-_]|xox[a-z]-|AKIA|ASIA|AIza|SG\.|SK)[\w.-]{12,}/g,
  /(^|[^\w.%+-])[\w.%+-]+@[\w-]+\.[\w.-]+/g,
  new RegExp('((?:token|session|secret|password|passwd|passphrase|pwd|pass|code|key|sig|signature|auth|ticket|credentials?|otp|cvc|cvv)\\\\?["\']?\\s*[:=]\\s*)'
    + '(?:\\\\?"(?:\\\\.|[^"\\\\])*(?:"|$)|\'(?:\\\\.|[^\'\\\\])*(?:\'|$)|[^\\s&#"\'][^\\s&#]*)', 'gi'),
  /()\+?\d[\d ().-]{7,}\d/g,
];
/** `text` with keys, tokens, emails and long numbers cut out. It lowers the harm of a leak; it does not make the text safe to obey. */
export function withoutSecrets(text: string): string {
  const clean = SECRETS.reduce((t, secret) => t.replace(secret, '$1[cut]'), text.slice(0, 4 * MAX_WORDS));
  return clean.length > MAX_WORDS ? `${clean.slice(0, MAX_WORDS)}…` : clean;
}

/** The site's own page that `address` is, or OTHER_PAGE: a visitor can put any words in an address. */
export function pageOf(pages: readonly string[], address: string): string {
  if (!address.startsWith('/')) return OTHER_PAGE;
  const parts = (path: string): string[] => path.split(/[?#]/, 1).join('').split('/').filter(Boolean);
  const asked = parts(address);
  const same = (page: string): boolean => {
    const own = parts(page);
    return own.length === asked.length && own.every((part, i) => part.startsWith(':') || part === asked[i]);
  };
  return pages.find((page) => page === address) ?? pages.find(same) ?? OTHER_PAGE;
}

/** A page's message as faults, or null when it is not one. */
export function faultsOf(message: unknown, site: Pick<Site, 'pages'>, at: number): Fault[] | null {
  if (!isRecord(message) || typeof message['page'] !== 'string') return null;
  const page = pageOf(site.pages, message['page']), seen: unknown = message['seen'];
  if (!Array.isArray(seen) || seen.length === 0 || seen.length > MAX_BATCH) return null;
  const faults: Fault[] = [];
  for (const s of seen as unknown[]) {
    const kind = isRecord(s) ? KINDS.find((k) => k === s['kind']) : undefined;
    if (!isRecord(s) || kind === undefined || typeof s['words'] !== 'string') return null;
    const status = s['status'] ?? null;
    if (status !== null && !isStatus(kind, status)) return null;
    faults.push({ at, kind, status, page, visitorWords: withoutSecrets(s['words']) });
  }
  return faults;
}

const isWhen = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= LAST_DATE;
/** What an agent may read. It is built from a list of what is allowed, so a new field in a store is not passed on by accident. */
export function reportOf(heard: readonly Counted[], pages: readonly string[]): ReportLine[] {
  const lines = new Map<string, Counted>();
  for (const c of heard) {
    const kind = KINDS.find((k) => k === c.kind);
    if (kind === undefined || !isWhen(c.first) || !isWhen(c.last) || !Number.isSafeInteger(c.times) || c.times < 1) continue;
    const page = pages.includes(c.page) ? c.page : OTHER_PAGE, status = isStatus(kind, c.status) ? c.status : null;
    const id = `${kind} ${String(status)} ${page}`, line = lines.get(id) ?? { page, kind, status, times: 0, first: c.first, last: c.last };
    lines.set(id, { ...line, times: line.times + c.times, first: Math.min(line.first, c.first), last: Math.max(line.last, c.last) });
  }
  const when = (at: number): string => `${new Date(at).toISOString().slice(0, 16)}Z`;
  return [...lines.values()].toSorted((a, b) => b.times - a.times || b.last - a.last).map((l) => ({ ...l, first: when(l.first), last: when(l.last) }));
}

/** What was posted, or null when it is not JSON: `faultsOf` refuses null. */
function parsed(text: string): unknown {
  try {
    const message: unknown = JSON.parse(text);
    return message;
  } catch { return null; }
}
/** The body as text, or null once it passes `most` bytes: the length a visitor states can be missing or wrong. */
async function bodyOf(req: Request, most: number): Promise<string | null> {
  const reader = (req.body as ReadableStream<Uint8Array> | null)?.getReader(), words = new TextDecoder();
  let text = '', bytes = 0;
  for (let part = await reader?.read(); part?.done === false; part = await reader?.read()) {
    bytes += part.value.byteLength;
    if (bytes > most) { await reader?.cancel(); return null; }
    text += words.decode(part.value, { stream: true });
  }
  return text + words.decode();
}
async function sameKey(given: string, wanted: string): Promise<boolean> {
  const [a, b] = await Promise.all([given, wanted].map(async (k) => new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(k)))));
  return a !== undefined && b !== undefined && a.reduce((diff, byte, i) => diff | (byte ^ (b[i] ?? 0)), 0) === 0;
}
const answer = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });

/** The server's half. It answers its own path and gives null for every other one, and for every one while it is off. */
export function hearUsers(store: FaultStore, site: Site): (req: Request) => Promise<Response | null> {
  const now = site.now ?? Date.now;
  const write = async (req: Request): Promise<Response> => {
    if (req.headers.get('sec-fetch-site') === 'cross-site') return answer(403, { error: 'another site' });
    const text = Number(req.headers.get('content-length') ?? 0) > MAX_BYTES ? null : await bodyOf(req, MAX_BYTES);
    if (text === null) return answer(413, { error: 'too long' });
    const faults = faultsOf(parsed(text), site, now());
    if (faults === null) return answer(422, { error: 'not a fault message' });
    // The page cannot help it if we lost them, and an error would only make it ask again.
    try { await store.add(faults); } catch { site.onLost?.(faults.length); }
    return new Response(null, { status: 204 });
  };
  const read = async (req: Request, url: URL): Promise<Response> => {
    const key: unknown = site.readKey, given = /^Bearer (\S+)$/.exec(req.headers.get('authorization') ?? '')?.[1];
    if (typeof key !== 'string' || key.length < MIN_KEY || /[^!-~]/.test(key)) {
      return answer(503, { error: `reading is off: set a read key of ${MIN_KEY} plain characters or more, with no spaces` });
    }
    if (given === undefined || !(await sameKey(given, key))) return answer(401, { error: 'wrong key' });
    const days = Number(url.searchParams.get('days') ?? 7);
    if (!Number.isInteger(days) || days < 1 || days > KEEP_DAYS) return answer(422, { error: `days is a whole number from 1 to ${KEEP_DAYS}` });
    const lines = reportOf(await store.since(now() - days * DAY_MS), site.pages);
    const total = lines.reduce((n, l) => n + l.times, 0), faults = lines.slice(0, REPORT_LINES);
    return answer(200, { days, total, more: lines.length - faults.length, faults });
  };
  return async (req) => {
    const url = new URL(req.url);
    if (!isOn(site.privacyPage) || url.pathname !== (site.path ?? PATH)) return null;
    if (req.method === 'POST') return write(req);
    return req.method === 'GET' ? read(req, url) : answer(405, { error: 'GET or POST' });
  };
}

/** Cloudflare D1, or anything with its shape: node:sqlite needs five lines, shown in the test. */
export interface SqlDb { prepare(sql: string): { bind(...values: (string | number | null)[]): SqlStatement } }
export interface SqlStatement { run(): Promise<unknown>; all(): Promise<{ results: unknown[] }> }
export const FAULTS_TABLE = `create table if not exists visitor_fault (
  day integer not null, page text not null, kind text not null, status integer not null, -- 0: none
  times integer not null, first integer not null, last integer not null,
  visitor_words text not null, -- anyone can write anything here: for a person to read, never an agent
  primary key (day, page, kind, status)
);`;
const HEAR = `insert into visitor_fault (day, page, kind, status, times, first, last, visitor_words)
  select ?1, case when full then ?9 else ?2 end, ?3, case when full then 0 else ?4 end, ?5, ?6, ?7, ?8 from (
    select count(*) >= ?10 and not exists (select 1 from visitor_fault where day = ?1 and page = ?2 and kind = ?3 and status = ?4) as full
    from visitor_fault where day = ?1) where true
  on conflict (day, page, kind, status) do update set times = times + excluded.times, first = min(first, excluded.first),
    last = max(last, excluded.last), visitor_words = case when length(visitor_words) < ?11
      then visitor_words || char(10) || excluded.visitor_words else visitor_words end`;

/** One counted line a day for each page, kind and status, kept 30 days. Someone who posts all day raises a number: they cannot fill
 *  the disk or push out what other visitors met. Past 200 lines in a day, the rest is counted under "another page". */
export function sqlStore(db: SqlDb): FaultStore {
  const dayOf = (at: number): number => Math.floor(at / DAY_MS);
  return {
    async add(faults) {
      const lines = new Map<string, Fault[]>();
      for (const f of faults) {
        const id = JSON.stringify([dayOf(f.at), f.page, f.kind, f.status]);
        lines.set(id, [...(lines.get(id) ?? []), f]);
      }
      for (const same of lines.values()) {
        const [f] = same, times = same.map((s) => s.at);
        if (f === undefined) continue;
        await db.prepare(HEAR).bind(dayOf(f.at), f.page, f.kind, f.status ?? 0, same.length, Math.min(...times), Math.max(...times),
          same.map((s) => s.visitorWords).join('\n').slice(0, WORDS_A_LINE), OTHER_PAGE, LINES_A_DAY, WORDS_A_LINE).run();
      }
      await db.prepare('delete from visitor_fault where day < ?1').bind(dayOf(Math.max(...faults.map((f) => f.at))) - KEEP_DAYS).run();
    },
    async since(at) {
      const { results } = await db.prepare(`select page, kind, status, sum(times) as times, min(first) as first, max(last) as last
        from visitor_fault where day >= ?1 group by page, kind, status`).bind(dayOf(at)).all();
      return results.flatMap((r): Counted[] => {
        const kind = isRecord(r) ? KINDS.find((k) => k === r['kind']) : undefined;
        if (!isRecord(r) || kind === undefined || typeof r['page'] !== 'string' || typeof r['times'] !== 'number') return [];
        if (typeof r['first'] !== 'number' || typeof r['last'] !== 'number') return [];
        return [{ page: r['page'], kind, status: isStatus(kind, r['status']) ? r['status'] : null, times: r['times'], first: r['first'], last: r['last'] }];
      });
    },
  };
}

/** Set on a page that already listens. A page can load this file twice, so it is on the page and not in here. */
const LISTENING = Symbol.for('siso.hear-users');
/** The parts of a browser window this uses. */
export interface Page {
  readonly location: { readonly href: string; readonly origin: string; readonly pathname: string };
  readonly document: { readonly visibilityState: string; addEventListener(type: string, f: () => void): void };
  readonly navigator: { sendBeacon(url: string, body: Blob): boolean };
  readonly console: { error: (...said: unknown[]) => void };
  fetch: typeof fetch;
  addEventListener(type: string, f: (e: unknown) => void, capture?: boolean): void;
  [LISTENING]?: () => Promise<void>;
}
/** What we do beside the page's own work must never stop that work, whatever odd thing we are handed. */
const quietly = <T>(f: () => T): T | undefined => { try { return f(); } catch { return undefined; } };
const say = (e: unknown): string => {
  if (typeof e === 'string') return e;
  if (!(e instanceof Error)) return '';
  const stack: unknown = e.stack;
  return `${e.name}: ${e.message}\n${typeof stack === 'string' ? stack.split('\n').slice(0, 6).join('\n') : ''}`;
};
const named = (e: unknown, name: string): boolean => quietly(() => isRecord(e) && e['name'] === name) === true;
interface Asked { readonly ours: boolean; readonly path: string; readonly where: string; readonly signal: unknown }
/** Where a request goes, however it was asked for: a Request from another frame is not our `Request`. */
function askedFor(input: unknown, init: RequestInit | undefined, here: Page['location']): Asked {
  const request = isRecord(input) && typeof input['url'] === 'string' ? input : undefined;
  const address = request === undefined ? input : request['url'], signal = init?.signal ?? request?.['signal'];
  if (typeof address !== 'string' && !(address instanceof URL)) return { ours: true, path: '', where: 'a request', signal };
  const url = new URL(address, here.href), ours = url.origin === here.origin;
  return { ours, path: url.pathname, where: ours ? url.pathname : `${url.host}${url.pathname}`, signal };
}

/** The page's half. Call it before anything else on the page runs. Returns a function that sends what it holds now. */
export function listen(site: Pick<Site, 'privacyPage' | 'path'>, page: Page = globalThis as typeof globalThis & Page): () => Promise<void> {
  if (!isOn(site.privacyPage)) return async () => {};
  const already = page[LISTENING];
  if (already !== undefined) return already;
  const path = site.path ?? PATH, realFetch = page.fetch, realError = page.console.error.bind(page.console);
  const told = new Set<string>(), known = new Set<unknown>();
  let held: { page: string; seen: Seen }[] = [], waiting = false, failedSends = 0;

  /** The next faults of one page, in one message a closing browser will still carry. */
  const next = (): { page: string; seen: Seen[] } | undefined => {
    const [first] = held, seen: Seen[] = [];
    let bytes = 0;
    for (const h of held) {
      bytes += new TextEncoder().encode(JSON.stringify(h.seen)).length;
      if (h.page !== first?.page || seen.length === MAX_BATCH || (seen.length > 0 && bytes > 60_000)) break;
      seen.push(h.seen);
    }
    return first && { page: first.page, seen };
  };
  const send = async (closing = false): Promise<void> => {
    waiting = false;
    for (let batch = next(); batch !== undefined && failedSends < 3; batch = next()) { // a server that is down is not asked for ever
      const body = JSON.stringify(batch), these = held.slice(0, batch.seen.length);
      held = held.slice(these.length);
      try {
        if (!(closing && page.navigator.sendBeacon(path, new Blob([body], { type: 'application/json' })))) {
          const res = await realFetch.call(page, path, { method: 'POST', headers: { 'content-type': 'application/json' }, body, keepalive: closing });
          if (!res.ok) throw new Error(String(res.status));
        }
        failedSends = 0;
      } catch { failedSends++; held = [...these, ...held]; soon(); return; }
    }
  };
  const soon = (): void => {
    if (waiting) return;
    waiting = true;
    setTimeout(() => { void send(); }, 3000);
  };
  const saw = (kind: Kind, words: string, status: number | null = null): void => {
    const seen: Seen = { kind, status, words: withoutSecrets(words) }, where = page.location.pathname;
    const id = JSON.stringify([where, kind, status, seen.words.split('\n', 1)]); // without the stack, which differs each time
    if (told.has(id) || told.size >= 200) return; // a loop says the same thing every second
    told.add(id);
    held.push({ page: where, seen });
    soon();
  };

  page.addEventListener('error', (e) => { quietly(() => {
    const { error, message, target } = e as { error?: unknown; message?: unknown; target?: { src?: unknown; href?: unknown } | null };
    if (typeof message === 'string') saw('crash', quietly(() => say(error)) || message);
    else saw('unreachable', quietly(() => [target?.src, target?.href].find((at) => typeof at === 'string')) ?? 'a file of the page'); // it did not load
  }); }, true);
  page.addEventListener('unhandledrejection', (e) => { quietly(() => {
    const { reason } = e as { reason?: unknown };
    if (named(reason, 'AbortError') || known.has(reason)) return;
    saw('crash', quietly(() => say(reason)) || 'a promise was rejected');
  }); });
  const heard = async function (this: unknown, ...args: Parameters<typeof fetch>): Promise<Response> {
    const asked = quietly(() => askedFor(args[0], args[1], page.location)) ?? { ours: true, path: '', where: 'a request', signal: undefined };
    const tell = (kind: Kind, status?: number): void => { if (!(asked.ours && asked.path === path)) quietly(() => { saw(kind, asked.where, status); }); };
    const late = setTimeout(() => { tell('no-answer'); }, NO_ANSWER_MS);
    try {
      const res = await realFetch.apply(this ?? page, args);
      // Our own 401 or 404 can be normal. A service we rely on saying no (a wrong key) is our fault, and nothing throws.
      if (res.status >= (asked.ours ? 500 : 400)) tell('refused', res.status);
      return res;
    } catch (e) {
      if (known.size < 200) known.add(e);
      if (named(e, 'TimeoutError')) tell('no-answer');
      // The page itself stopped asking, and it may give any reason it likes.
      else if (!named(e, 'AbortError') && !(isRecord(asked.signal) && asked.signal['aborted'] === true)) tell('unreachable');
      throw e;
    } finally { clearTimeout(late); }
  };
  page.fetch = Object.assign(heard, realFetch);
  // Libraries report a fault here and carry on, so no error event ever fires.
  page.console.error = (...said) => {
    realError(...said);
    quietly(() => {
      const words = said.map((s) => quietly(() => say(s))).filter(Boolean).join(' ');
      if (words !== '') saw('logged', words);
    });
  };
  page.document.addEventListener('visibilitychange', () => { if (page.document.visibilityState === 'hidden') void send(true); });
  const now = (): Promise<void> => send();
  page[LISTENING] = now;
  return now;
}
