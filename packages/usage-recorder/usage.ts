// The server's half: checks what a browser sent, keeps it in one table, and answers the people who may read it.
//
//   const usage = createUsage(db, { apps: { shop: { pages: ['/', '/orders/:id'] } }, who, mayRead })
//   const answer = await usage.handle(request)   // null: not for us, carry on
//
// Three walls:
//   1. Who and role come from `who(request)`, the product's own session. A batch that names a person is refused.
//   2. A page is kept only as one from the product's own list, so no id, token or name in an address reaches the table.
//   3. A count that cannot be kept is lost. The browser gets the same answer, and only `onLost` is told.
import { BATCH, holdsName, isId, PAGE_MAX, pagePattern, plainLabel } from './recorder.ts';
import type { Width } from './recorder.ts';

export interface Person { readonly id: string; readonly role: string; /** The tenant, where a product has more than one. */ readonly scope?: string }
export interface AppRule {
  /** The app's own pages, such as `/orders/:id`. Any other address is counted under OTHER_PAGE. */
  readonly pages: readonly string[];
  /** Keep the pages and drop the presses. */
  readonly pagesOnly?: boolean;
  /** Take counts from people who are not signed in. */
  readonly signedOut?: boolean;
}
type Later<T> = T | Promise<T>;
export interface Settings {
  readonly apps: Readonly<Record<string, AppRule>>;
  /** Who this request is from, by the product's own session. Null: nobody is signed in. */
  readonly who: (request: Request) => Later<Person | null>;
  /** Whether this person may read everybody's usage. */
  readonly mayRead: (person: Person) => Later<boolean>;
  /** A time when this person's presses are not to be kept, whatever their browser sends. */
  readonly pagesOnly?: (person: Person | null, app: string) => Later<boolean>;
  /** The tenant's people. Their names are cut from labels, shown to a reader, and found by `?who=`. Never stored. */
  readonly people?: (scope: string) => Later<readonly { readonly id: string; readonly name: string }[]>;
  /** The tenant that people who are not signed in count under. */
  readonly signedOutScope?: string;
  readonly path?: string;
  /** Days before single events become daily totals. */
  readonly keepDays?: number;
  readonly now?: () => number;
  readonly onLost?: (error: unknown) => void;
}
/** One statement, with $1, $2 as its values, giving rows as objects. */
export interface UsageDb { query(sql: string, values: readonly (string | number | null)[]): Promise<readonly unknown[]> }

export interface CleanEvent {
  readonly id: string; readonly kind: 'page' | 'press'; readonly page: string; readonly at: number;
  readonly from: string | null; readonly control: string | null;
}
export interface CleanBatch { readonly app: string; readonly width: Width; readonly events: readonly CleanEvent[] }
export interface Filter { readonly days: number; readonly app?: string | undefined; readonly role?: string | undefined; readonly who?: string | undefined }
export interface Summary {
  readonly days: number; readonly since: string; readonly views: number; readonly presses: number; readonly people: number;
  readonly pages: readonly { readonly app: string; readonly page: string; readonly views: number; readonly people: number; readonly last: string }[];
  readonly controls: readonly { readonly app: string; readonly page: string; readonly control: string; readonly presses: number; readonly people: number }[];
  readonly steps: readonly { readonly app: string; readonly from: string; readonly to: string; readonly times: number }[];
  /** On the product's list, and opened by nobody in this time. */
  readonly unused: readonly { readonly app: string; readonly page: string }[];
  readonly byRole: readonly { readonly role: string; readonly views: number; readonly presses: number; readonly people: number }[];
  readonly byPerson: readonly {
    readonly id: string | null; readonly name: string | null; readonly role: string; readonly views: number; readonly presses: number; readonly last: string;
  }[];
  readonly daily: readonly { readonly day: string; readonly views: number; readonly presses: number }[];
}
export interface UsageServer {
  handle(request: Request): Promise<Response | null>;
  /** For a product whose server has no `Request`: the same checks, with the person it already knows. */
  record(person: Person | null, message: unknown): Promise<number>;
  summary(scope: string, filter: Filter): Promise<Summary>;
  /** Turns old events into daily totals. `record` does it once a day by itself. */
  tidy(): Promise<void>;
}

export const PATH = '/api/usage';
export const OTHER_PAGE = '(another page)';
export const SIGNED_OUT = 'signed out';
const DAY = 86_400_000, LATE_DAYS = 7, MAX_BYTES = 32 * 1024, A_MINUTE = 120, LINES = 100, NAMES_MS = 300_000;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const only = (v: Record<string, unknown>, keys: readonly string[]): boolean => Object.keys(v).every((k) => keys.includes(k));
const isWidth = (v: unknown): v is Width => v === 'phone' || v === 'tablet' || v === 'desktop';
const isText = (v: unknown): v is string => typeof v === 'string' && v.length <= 500;

/** The app's own page that `address` is, or OTHER_PAGE. */
export function pageOf(pages: readonly string[], address: string): string {
  const parts = (path: string): string[] => path.split('/').filter(Boolean), asked = parts(pagePattern(address));
  const same = (page: string): boolean => {
    const own = parts(page);
    return own.length === asked.length && own.every((p, i) => p.startsWith(':') || p === asked[i] || (asked[i] === ':id' && isId(p)));
  };
  return pages.find((page) => page === address) ?? pages.find(same) ?? OTHER_PAGE;
}
/** A browser's message with everything it may not say taken out, or null when it is not one. A field we did not ask for refuses it all. */
export function clean(message: unknown, apps: Settings['apps'], now: number, names: readonly string[] = []): CleanBatch | null {
  if (!isRecord(message) || !only(message, ['app', 'width', 'events'])) return null;
  const { app, width, events: sent } = message;
  const rule = typeof app === 'string' && Object.hasOwn(apps, app) ? apps[app] : undefined;
  if (typeof app !== 'string' || rule === undefined || !isWidth(width) || !Array.isArray(sent) || sent.length === 0 || sent.length > BATCH) return null;
  const events: CleanEvent[] = [];
  for (const e of sent as unknown[]) {
    if (!isRecord(e) || !only(e, ['id', 'kind', 'page', 'at', 'control', 'from'])) return null;
    const { id, kind, page, at, control = null, from = null } = e;
    if (typeof id !== 'string' || !/^[0-9a-f]{32}$/.test(id) || (kind !== 'page' && kind !== 'press') || !isText(page)) return null;
    if (typeof at !== 'number' || !Number.isFinite(at) || !(control === null || isText(control)) || !(from === null || isText(from))) return null;
    if (kind === 'press' && rule.pagesOnly === true) continue;
    const said = control !== null && /^\[[a-z]{2,16}\]$/.test(control) ? control : plainLabel(control);
    events.push({
      id, kind, page: pageOf(rule.pages, page), from: kind === 'page' && from !== null ? pageOf(rule.pages, from) : null,
      control: kind === 'page' ? null : said === null || holdsName(said, names) ? '[control]' : said,
      at: Math.trunc(Math.min(now, Math.max(now - LATE_DAYS * DAY, at))),
    });
  }
  return { app, width, events };
}

const ADD = `insert into usage_event (id, scope, person, role, app, kind, page, from_page, control, width, times, at_ms, daily)
  values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 1, $11, 0) on conflict (id) do nothing`;
// Nothing arrives for a day this old, so its totals are final: run twice, or by two servers at once, it counts once.
const ADD_UP = `insert into usage_event (id, scope, person, role, app, kind, page, from_page, control, width, times, at_ms, daily)
  select 'day' || cast(at_ms / 86400000 as text) || cast($2 as text) || scope || cast($2 as text) || coalesce(person, '') || cast($2 as text)
      || role || cast($2 as text) || app || cast($2 as text) || kind || cast($2 as text) || page || cast($2 as text)
      || coalesce(from_page, '') || cast($2 as text) || coalesce(control, '') || cast($2 as text) || width,
    scope, person, role, app, kind, page, from_page, control, width, cast(sum(times) as integer), at_ms / 86400000 * 86400000, 1
  from usage_event where daily = 0 and at_ms < $1
  group by scope, person, role, app, kind, page, from_page, control, width, at_ms / 86400000
  on conflict (id) do nothing`;
const READ = `select person, role, app, kind, page, from_page, control, at_ms / 86400000 as day, sum(times) as times, max(at_ms) as last
  from usage_event where scope = $1 and at_ms >= $2
  group by person, role, app, kind, page, from_page, control, at_ms / 86400000`;

/** The body as text, or null once it passes MAX_BYTES: the length a browser states can be missing or wrong. */
async function bodyOf(request: Request): Promise<string | null> {
  const reader = (request.body as ReadableStream<Uint8Array> | null)?.getReader(), words = new TextDecoder();
  let text = '', bytes = 0;
  for (let part = await reader?.read(); part?.done === false; part = await reader?.read()) {
    bytes += part.value.byteLength;
    if (bytes > MAX_BYTES) { await reader?.cancel(); return null; }
    text += words.decode(part.value, { stream: true });
  }
  return text + words.decode();
}
function parsed(text: string): unknown {
  try {
    const message: unknown = JSON.parse(text);
    return message;
  } catch { return null; }
}
const answer = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });

interface Line {
  readonly person: string | null; readonly role: string; readonly app: string; readonly kind: string; readonly page: string;
  readonly from: string | null; readonly control: string | null; readonly day: number; readonly times: number; readonly last: number;
}
const textOr = (v: unknown): string | null => (typeof v === 'string' ? v : null);
/** A row as the database gave it: PostgreSQL drivers give large numbers as text. */
const lineOf = (r: unknown): Line => {
  if (!isRecord(r)) throw new Error('usage: the database gave a row that is not an object');
  return {
    person: textOr(r['person']), role: String(r['role']), app: String(r['app']), kind: String(r['kind']), page: String(r['page']),
    from: textOr(r['from_page']), control: textOr(r['control']), day: Number(r['day']), times: Number(r['times']), last: Number(r['last']),
  };
};
interface Tally { readonly line: Line; views: number; presses: number; last: number; readonly people: Set<string> }
/** The lines that share a key, added up, the largest first. */
function tally(lines: readonly Line[], key: (l: Line) => readonly unknown[]): Tally[] {
  const all = new Map<string, Tally>();
  for (const line of lines) {
    const id = JSON.stringify(key(line)), t = all.get(id) ?? { line, views: 0, presses: 0, last: 0, people: new Set<string>() };
    if (line.kind === 'page') t.views += line.times;
    else t.presses += line.times;
    t.last = Math.max(t.last, line.last);
    if (line.person !== null) t.people.add(line.person);
    all.set(id, t);
  }
  return [...all.values()].toSorted((a, b) => b.views + b.presses - a.views - a.presses || b.last - a.last);
}
const when = (ms: number): string => new Date(ms).toISOString();

export function createUsage(db: UsageDb, settings: Settings): UsageServer {
  const { apps, keepDays = 90, now = Date.now } = settings;
  if (!Number.isInteger(keepDays) || keepDays <= LATE_DAYS) throw new Error(`usage: keepDays is a whole number above ${LATE_DAYS}`);
  for (const page of Object.values(apps).flatMap((a) => a.pages)) {
    if (!/^\/[^?#\s]*$/.test(page) || page.length > PAGE_MAX) throw new Error(`usage: not a page: ${page}`);
  }
  const known = new Map<string, { readonly at: number; readonly people: Awaited<ReturnType<NonNullable<Settings['people']>>> }>();
  const peopleOf = async (scope: string): Promise<readonly { readonly id: string; readonly name: string }[]> => {
    const had = known.get(scope);
    if (had !== undefined && now() - had.at < NAMES_MS) return had.people;
    const people = (await settings.people?.(scope)) ?? [];
    known.set(scope, { at: now(), people });
    return people;
  };
  let minute = 0, tidied = 0;
  const asked = new Map<string, number>();
  const tooMany = (person: Person | null): boolean => {
    const m = Math.floor(now() / 60_000), id = JSON.stringify([person?.scope, person?.id]);
    if (m !== minute) { minute = m; asked.clear(); }
    asked.set(id, (asked.get(id) ?? 0) + 1);
    return (asked.get(id) ?? 0) > A_MINUTE;
  };

  const tidy = async (): Promise<void> => {
    const before = (Math.floor(now() / DAY) - keepDays) * DAY;
    await db.query(ADD_UP, [before, '\u001f']);
    await db.query('delete from usage_event where daily = 0 and at_ms < $1', [before]);
  };
  const keep = async (person: Person | null, batch: CleanBatch): Promise<number> => {
    const quiet = (await settings.pagesOnly?.(person, batch.app)) === true, events = batch.events.filter((e) => !quiet || e.kind === 'page');
    const scope = person?.scope ?? (person === null ? settings.signedOutScope : undefined) ?? '', role = person?.role ?? SIGNED_OUT;
    for (const e of events) {
      await db.query(ADD, [e.id, scope, person?.id ?? null, role, batch.app, e.kind, e.page, e.from, e.control, batch.width, e.at]);
    }
    const today = Math.floor(now() / DAY);
    if (today !== tidied) { tidied = today; await tidy(); }
    return events.length;
  };
  const namesFor = async (person: Person | null): Promise<string[]> =>
    (await peopleOf(person?.scope ?? (person === null ? settings.signedOutScope : undefined) ?? '')).map((p) => p.name);

  const summary = async (scope: string, f: Filter): Promise<Summary> => {
    const people = await peopleOf(scope), names = new Map(people.map((p) => [p.id, p.name]));
    const since = (Math.floor(now() / DAY) - f.days + 1) * DAY, who = f.who?.toLowerCase();
    const wanted = who === undefined ? null : new Set([f.who, ...people.filter((p) => p.name.toLowerCase().includes(who)).map((p) => p.id)]);
    const lines = (await db.query(READ, [scope, since])).map(lineOf).filter((l) => (f.app === undefined || l.app === f.app)
      && (f.role === undefined || l.role === f.role) && (wanted === null || (l.person !== null && wanted.has(l.person))));
    const views = lines.filter((l) => l.kind === 'page'), presses = lines.filter((l) => l.kind === 'press');
    const opened = new Set(views.map((l) => JSON.stringify([l.app, l.page])));
    const total = (of: readonly Line[]): number => of.reduce((n, l) => n + l.times, 0);
    return {
      days: f.days, since: when(since), views: total(views), presses: total(presses), people: new Set(lines.flatMap((l) => l.person ?? [])).size,
      pages: tally(views, (l) => [l.app, l.page]).slice(0, LINES)
        .map((t) => ({ app: t.line.app, page: t.line.page, views: t.views, people: t.people.size, last: when(t.last) })),
      controls: tally(presses, (l) => [l.app, l.page, l.control]).slice(0, LINES)
        .map((t) => ({ app: t.line.app, page: t.line.page, control: t.line.control ?? '[control]', presses: t.presses, people: t.people.size })),
      steps: tally(views.filter((l) => l.from !== null && l.from !== l.page), (l) => [l.app, l.from, l.page]).slice(0, LINES)
        .map((t) => ({ app: t.line.app, from: t.line.from ?? '', to: t.line.page, times: t.views })),
      unused: Object.entries(apps).filter(([app]) => f.app === undefined || f.app === app)
        .flatMap(([app, rule]) => rule.pages.filter((page) => !opened.has(JSON.stringify([app, page]))).map((page) => ({ app, page }))),
      byRole: tally(lines, (l) => [l.role]).map((t) => ({ role: t.line.role, views: t.views, presses: t.presses, people: t.people.size })),
      byPerson: tally(lines, (l) => [l.person, l.role]).slice(0, LINES).map((t) => ({
        id: t.line.person, name: t.line.person === null ? null : names.get(t.line.person) ?? null, role: t.line.role,
        views: t.views, presses: t.presses, last: when(t.last),
      })),
      daily: tally(lines, (l) => [l.day]).toSorted((a, b) => a.line.day - b.line.day)
        .map((t) => ({ day: when(t.line.day * DAY).slice(0, 10), views: t.views, presses: t.presses })),
    };
  };

  const write = async (request: Request): Promise<Response> => {
    if (request.headers.get('sec-fetch-site') === 'cross-site') return answer(403, { error: 'another site' });
    const text = await bodyOf(request);
    if (text === null) return answer(413, { error: 'too long' });
    const message = parsed(text), batch = clean(message, apps, now());
    if (batch === null) return answer(422, { error: 'not a usage message' });
    try {
      const person = await settings.who(request);
      if (person === null && apps[batch.app]?.signedOut !== true) return answer(401, { error: 'sign in first' });
      if (tooMany(person)) return answer(429, { error: 'too many' });
      await keep(person, clean(message, apps, now(), await namesFor(person)) ?? batch);
    } catch (error) { settings.onLost?.(error); }
    return new Response(null, { status: 204 });
  };
  const read = async (request: Request, url: URL): Promise<Response> => {
    const person = await settings.who(request);
    if (person === null) return answer(401, { error: 'sign in first' });
    if ((await settings.mayRead(person)) !== true) return answer(403, { error: 'you may not read this' });
    const days = Number(url.searchParams.get('days') ?? 30), asks = (name: string): string | undefined => url.searchParams.get(name)?.trim() || undefined;
    if (!Number.isInteger(days) || days < 1 || days > 366) return answer(422, { error: 'days is a whole number from 1 to 366' });
    return answer(200, await summary(person.scope ?? '', { days, app: asks('app'), role: asks('role'), who: asks('who') }));
  };
  return {
    summary, tidy,
    record: async (person, message) => {
      const batch = clean(message, apps, now(), await namesFor(person));
      if (batch === null || (person === null && apps[batch.app]?.signedOut !== true)) return 0;
      return keep(person, batch);
    },
    handle: async (request) => {
      const url = new URL(request.url);
      if (url.pathname !== (settings.path ?? PATH)) return null;
      if (request.method === 'POST') return write(request);
      return request.method === 'GET' ? read(request, url) : answer(405, { error: 'GET or POST' });
    },
  };
}
