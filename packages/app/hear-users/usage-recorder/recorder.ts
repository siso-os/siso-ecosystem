// Which pages people open and which controls they press, and nothing else. The browser's half; it imports nothing.
//
//   startUsage({ app: 'shop', endpoint: '/api/usage' })
//
// Who is asking is for the server to know from its session: nothing here names a person.
// Never sent: typed text or any value, a query string, a hash, an id in an address, a label with a digit or a sign in it, the
// name of a control in a row, list or cell or beside a picture (people live there), and any label holding a name from `knownNames`.
// Those presses are sent as their kind, such as [button]. `data-use="Open profile"` names a control on purpose, `data-use-data`
// marks a box as holding data, and nothing inside `data-use-off` is recorded.
// A failure here is silent. A dead server costs one batch: nothing is asked twice, and what waits stops at MAX_QUEUE.

export type Width = 'phone' | 'tablet' | 'desktop';
export interface UsageEvent {
  readonly id: string; readonly kind: 'page' | 'press'; readonly page: string; readonly at: number; readonly control?: string; readonly from?: string;
}
export interface UsageBatch { readonly app: string; readonly width: Width; readonly events: readonly UsageEvent[] }
export interface UsageOptions {
  /** One of the apps the server was told about. */
  readonly app: string;
  readonly endpoint: string;
  /** The page, where the address does not say it. Null: this is not a page. */
  readonly page?: () => string | null;
  /** True: pages are recorded and presses are not. A function is asked at every press, for a time when nobody should be watched. */
  readonly pagesOnly?: boolean | (() => boolean);
  /** Names of people that may be on the screen. They stay here, and a label that holds one is not sent. */
  readonly knownNames?: () => readonly string[];
  /** For an app that signs in with a header and not a cookie. */
  readonly headers?: () => Readonly<Record<string, string>>;
  /** Clock for recorded events; defaults to the host clock. */
  readonly now?: () => number;
}
export interface Usage {
  /** A step the address does not show: recorded as `<page>/<step>`. */
  step(name: string): void;
  /** Sends what waits. */
  flush(): void;
  /** Batches that got no answer. */
  lost(): number;
  stop(): void;
}

export const MAX_QUEUE = 100;
export const BATCH = 25;
export const FLUSH_MS = 15_000;
export const PAGE_MAX = 160;

/** Part of an address that is an id, a token, a number or an email. Long plain words with dashes are a page's own name. */
export function isId(part: string): boolean {
  if (/^\d+$|@/.test(part)) return true;
  if (/^[a-z]{1,14}(-[a-z]{1,14})*(-?\d{1,2})?$/.test(part)) return false;
  return part.length > 15 || (part.length > 5 && /\d/.test(part));
}
const decoded = (path: string): string => { try { return decodeURIComponent(path); } catch { return path; } };
/** The address with each id as `:id`, and no query string or hash. */
export function pagePattern(address: string): string {
  const parts = decoded(address.replace(/[?#].*/s, '')).replace(/[?#].*/s, '').split('/').filter(Boolean);
  return `/${parts.map((p) => (/^:\w+$/.test(p) || isId(p) ? ':id' : p.replace(/[^\p{L}\p{M}\w.-]/gu, '_'))).join('/')}`.slice(0, PAGE_MAX);
}
/** A label that can be the screen's own words: one to five words of letters. */
export function plainLabel(text: string | null | undefined): string | null {
  const label = (text ?? '').replace(/\s+/g, ' ').trim();
  return label.length <= 40 && /^\p{L}[\p{L}\p{M}'’&+.,!? -]*$/u.test(label) && label.split(' ').length < 6 ? label : null;
}
const plain = (text: string): string => text.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().trim();
/** Whether a label holds a person's name, or any part of one that is three letters or longer. */
export function holdsName(label: string, names: readonly string[]): boolean {
  const said = ` ${plain(label).replace(/[^\p{L}]+/gu, ' ')} `;
  return names.some((name) => {
    const whole = plain(name).replace(/[^\p{L}]+/gu, ' ').trim();
    return whole !== '' && [whole, ...whole.split(' ').filter((w) => w.length > 2)].some((w) => said.includes(` ${w} `));
  });
}

/** The parts of a page's element this reads. */
export interface Element {
  readonly tagName: string;
  readonly parentElement: Element | null;
  readonly textContent: string | null;
  getAttribute(name: string): string | null;
  querySelector(selector: string): unknown;
}
const words = (list: string): Set<string> => new Set(list.split(' '));
const CONTROLS = words('button link tab menuitem menuitemradio menuitemcheckbox checkbox radio switch option combobox slider');
const FIELDS = words('field select option combobox');
const DATA = words('tr td th li article dd blockquote row gridcell cell listitem option treeitem log feed');
const MENUS = words('nav menu menubar tablist toolbar navigation radiogroup');

function kindOf(e: Element): string | null {
  const role = e.getAttribute('role') ?? '', tag = e.tagName.toLowerCase();
  if (CONTROLS.has(role)) return role;
  if (tag === 'button' || tag === 'select') return tag;
  if (tag === 'a' && e.getAttribute('href') !== null) return 'link';
  if (tag === 'summary') return 'toggle';
  if (tag === 'textarea') return 'field';
  if (tag === 'input') return /^(checkbox|radio|button|submit|range)$/.exec(e.getAttribute('type') ?? '')?.[0] ?? 'field';
  return e.getAttribute('data-use') === null ? null : 'control';
}
/** What may be said of the control a press landed on. Null: no control, or one inside `data-use-off`. */
export function controlOf(target: Element | null, names: readonly string[] = []): string | null {
  let control: Element | null = null, kind: string | null = null, data = false, menu = false;
  for (let e = target; e !== null; e = e.parentElement) {
    if (e.getAttribute('data-use-off') !== null) return null;
    if (control === null) {
      kind = kindOf(e);
      if (kind !== null) control = e;
    } else if (!menu) {
      const is = [e.tagName.toLowerCase(), e.getAttribute('role') ?? ''];
      menu = is.some((w) => MENUS.has(w)); // a row of a menu is the screen's own words
      data = !menu && (data || is.some((w) => DATA.has(w)) || e.getAttribute('data-use-data') !== null);
    }
  }
  if (control === null || kind === null) return null;
  const href = control.getAttribute('href')?.replace(/^\w+:\/\/[^/]*/, '');
  const hidden = data || FIELDS.has(kind) || (href !== undefined && pagePattern(href).includes(':id'))
    || control.querySelector('img,[data-avatar],[data-person]') !== null;
  const label = plainLabel(control.getAttribute('data-use'))
    ?? (hidden ? null : plainLabel(control.getAttribute('aria-label')) ?? plainLabel(control.getAttribute('title')) ?? plainLabel(control.textContent));
  return label === null || holdsName(label, names) ? `[${kind}]` : label;
}

type Listen = (type: string, f: (e: { readonly target?: unknown }) => void, how?: { capture: boolean; passive?: boolean }) => void;
type Go = (this: unknown, ...args: unknown[]) => unknown;
const JSON_TYPE = 'application/json';
const RUNNING = Symbol.for('siso.usage-recorder');
/** The parts of a browser window this uses. */
export interface Window {
  readonly location: { readonly pathname: string };
  readonly innerWidth: number;
  readonly history: { pushState: Go; replaceState: Go };
  readonly document: { readonly visibilityState: string; addEventListener: Listen; removeEventListener: Listen };
  readonly navigator: { sendBeacon?(url: string, body: Blob): boolean };
  readonly crypto: { getRandomValues(into: Uint8Array): Uint8Array };
  fetch(url: string, init: RequestInit): Promise<unknown>;
  addEventListener: Listen;
  removeEventListener: Listen;
  [RUNNING]?: Usage | undefined;
}
/** What is done beside the page's own work must never stop that work. */
const quietly = (f: () => void): boolean => { try { f(); return true; } catch { return false; } };
const newId = (w: Window): string => {
  const rng = w.crypto;
  return Array.from(rng.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');
};

/** Starts recording. A second call gives back the first recorder, and where there is no page it does nothing. */
export function startUsage(o: UsageOptions, w: Window = globalThis as typeof globalThis & Window): Usage {
  const running = w[RUNNING];
  if (running !== undefined) return running;
  const now = o.now ?? Date.now;
  let queue: UsageEvent[] = [], address: string | null = null, last: string | null = null, timer: ReturnType<typeof setTimeout> | undefined;
  let lost = 0;
  const undo: (() => void)[] = [];

  const ask = (body: string, headers?: Readonly<Record<string, string>>): void => {
    w.fetch(o.endpoint, { method: 'POST', body, keepalive: true, credentials: 'same-origin', headers: { 'content-type': JSON_TYPE, ...headers } })
      .catch(() => { lost++; });
  };
  const flush = (): void => { quietly(() => {
    clearTimeout(timer);
    timer = undefined;
    while (queue.length > 0) {
      const events = queue.slice(0, BATCH), width = w.innerWidth < 640 ? 'phone' : w.innerWidth < 1024 ? 'tablet' : 'desktop';
      queue = queue.slice(BATCH);
      const body = JSON.stringify({ app: o.app, width, events } satisfies UsageBatch), headers = o.headers?.();
      let sent = false;
      quietly(() => { sent = headers === undefined && w.navigator.sendBeacon?.(o.endpoint, new Blob([body], { type: JSON_TYPE })) === true; });
      if (!sent && !quietly(() => { ask(body, headers); })) lost++;
    }
  }); };
  const push = (e: Pick<UsageEvent, 'kind' | 'page' | 'control' | 'from'>): void => {
    if (undo.length === 0) return; // stopped, or on a server
    queue = [...queue, { id: newId(w), at: now(), ...e }].slice(-MAX_QUEUE);
    if (queue.length >= BATCH) flush();
    else timer ??= setTimeout(flush, FLUSH_MS);
  };
  const open = (page: string): void => {
    if (page === last) return;
    const from = last;
    last = page;
    push({ kind: 'page', page, ...(from === null ? {} : { from }) });
  };
  const look = (): void => { quietly(() => {
    const own = o.page === undefined ? w.location.pathname : o.page();
    const page = own === null ? null : pagePattern(own);
    if (page === null || page === address) return; // the address stands still while the steps of a form go by
    address = page;
    open(page);
  }); };
  const usage: Usage = {
    step: (name) => { quietly(() => { look(); open(pagePattern(`${address ?? ''}/${name.trim().replace(/\W+/g, '-').toLowerCase()}`)); }); },
    flush,
    lost: () => lost,
    stop: () => { for (const f of undo.splice(0)) quietly(f); flush(); w[RUNNING] = undefined; },
  };
  quietly(() => {
    if ((w.document as unknown) === undefined) return;
    w[RUNNING] = usage;
    const on = (at: Pick<Window, 'addEventListener' | 'removeEventListener'>, type: string, f: Parameters<Listen>[1], passive = false): void => {
      at.addEventListener(type, f, { capture: true, passive });
      undo.push(() => { at.removeEventListener(type, f, { capture: true }); });
    };
    for (const name of ['pushState', 'replaceState'] as const) {
      const real = w.history[name];
      const ours: Go = function (...args) {
        const out = real.apply(this, args);
        queueMicrotask(look);
        return out;
      };
      w.history[name] = ours;
      undo.push(() => { if (w.history[name] === ours) w.history[name] = real; }); // somebody else may have wrapped it since
    }
    on(w, 'popstate', () => { queueMicrotask(look); });
    on(w, 'pagehide', flush);
    on(w.document, 'visibilitychange', () => { if (w.document.visibilityState === 'hidden') flush(); });
    on(w.document, 'click', (e) => { quietly(() => {
      look();
      if (last === null || (typeof o.pagesOnly === 'function' ? o.pagesOnly() : o.pagesOnly) === true) return;
      const control = controlOf(e.target as Element | null, o.knownNames?.());
      if (control !== null) push({ kind: 'press', page: last, control });
    }); }, true);
    look();
  });
  return usage;
}
