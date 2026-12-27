#!/usr/bin/env node
// siso-ui: one small CLI an agent uses to LOOK at a built UI and poke it, DEV and loopback only.
//   siso-ui.ts snapshot   --url <page> [--full] [--json] [--html]  compact ARIA YAML (>= 5x smaller than HTML)
//   siso-ui.ts smoke      --url <page> [--routes /a,/b] [--viewports 1280x800,390x844] [--max-clicks 3] [--json]
//   siso-ui.ts aria-click --url <page> --name <label> [--role r] [--nth n]  click one control + diff snapshot
//   siso-ui.ts screenshot --url <page> --out <file.png>  needs --driver agent-browser or --driver playwright
//   siso-ui.ts cut-off    --url <page> [--routes /a,/b] [<page>...] [--aside <css>] [--json]  opens it with its data refused: does it admit it? (cut-off.ts)
//   siso-ui.ts api-get    <path> --url <origin>          GET <origin><path>, same-origin only, status + body
// Safety: dev-fuzz-guard runs BEFORE any driver starts and on every redirect hop / sub-request. No bypass flag.
// Drivers: http (zero-dep fetch + HTML->ARIA), agent-browser (real Chromium + @e refs), or playwright.
// `snapshot --json` also emits the controls in ui-structure-lock's shape, so `lockFeature` / `verifyLock` take them directly.
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { createAgentBrowserDriver, parseAgentBrowserRefs } from './agent-browser-driver.ts';
import { loadAuthHeaders } from './auth-headers.ts';
import type { Browser } from './chrome.ts';
import { formatCutReport, runCutOff } from './cut-off.ts';
import { assertDrillOrigin, classifyOrigin } from './dev-fuzz-guard.ts';
import { decodePng, diffImages, encodePng } from './pixel-diff.ts';
import {
  EMPTY_LAYOUT_PROBE,
  formatPixelJudgement,
  judgePixels,
  makeJudgeSide,
  parseJudgeProbePayload,
  type JudgeSide,
} from './pixel-judge.ts';
import { diffAria } from './route-har-replay.ts';
import { formatSmokeReport, parseRoutes, parseViewports, runSmoke } from './smoke.ts';
import { auditMatrixReceiptFile, auditRepoUi } from './ui-parity-vaccines.ts';
import { controlsOf, type Control } from './ui-structure-lock.ts';
import { main as runPressMain } from './bin/run-press.ts';

// A small HTML tree builder of our own (ui-structure-lock keeps its parser private): tags, attributes, text; scripts and comments dropped.
interface El { tag: string; attrs: Record<string, string>; kids: El[]; text: string; parent: El | null }
const VOID = new Set(['input', 'br', 'img', 'hr', 'meta', 'link', 'source', 'area', 'col', 'wbr']);
const TOKEN = /<!--[\s\S]*?-->|<(script|style)\b[\s\S]*?<\/\1\s*>|<\/([a-zA-Z][\w-]*)\s*>|<([a-zA-Z][\w-]*)((?:"[^"]*"|'[^']*'|[^>"'])*)>|([^<]+)/gi;
function parseHtml(html: string): El {
  const root: El = { tag: '#root', attrs: {}, kids: [], text: '', parent: null };
  let cur = root;
  for (const m of html.matchAll(TOKEN)) {
    if (m[2] !== undefined) { // closing tag: pop to the nearest matching open element
      const t = m[2].toLowerCase();
      for (let n: El | null = cur; n !== null && n !== root; n = n.parent) if (n.tag === t) { cur = n.parent ?? root; break; }
    } else if (m[3] !== undefined) {
      const tag = m[3].toLowerCase();
      const attrs: Record<string, string> = {};
      for (const a of (m[4] ?? '').matchAll(/([^\s=/"'>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g)) attrs[(a[1] ?? '').toLowerCase()] = unent(a[2] ?? a[3] ?? a[4] ?? '');
      const el: El = { tag, attrs, kids: [], text: '', parent: cur };
      cur.kids.push(el);
      if (!VOID.has(tag) && !m[0].endsWith('/>')) cur = el;
    } else if (m[5] !== undefined) cur.kids.push({ tag: '#text', attrs: {}, kids: [], text: m[5], parent: cur });
  }
  return root;
}

// ---- HTML -> ARIA YAML ----------------------------------------------------------------------------------------------------
const ENT: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
function unent(s: string): string { return s.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (m, e: string) => (e[0] === '#' ? String.fromCodePoint(e.charAt(1).toLowerCase() === 'x' ? Number.parseInt(e.slice(2), 16) : Number.parseInt(e.slice(1), 10)) : ENT[e.toLowerCase()] ?? m)); }
const squeeze = (s: string): string => unent(s).replace(/\s+/g, ' ').trim();
const rawText = (n: El): string => (n.tag === '#text' ? n.text : n.kids.map(rawText).join(''));
const textOf = (n: El): string => squeeze(rawText(n));
const attr = (n: El, k: string): string | undefined => n.attrs[k];
const MAX_TEXT = 120;
const clip = (s: string): string => (s.length > MAX_TEXT ? `${s.slice(0, MAX_TEXT - 1)}…` : s);

export interface AriaNode { role: string; name: string; attrs: Array<[string, string]>; children: AriaNode[]; el: El | null }

const SKIP_TAGS = new Set(['script', 'style', 'head', 'template', 'noscript', 'svg', 'canvas', 'iframe', 'object', 'meta', 'link', 'title']);
const INPUT_ROLE: Record<string, string> = { checkbox: 'checkbox', radio: 'radio', range: 'slider', number: 'spinbutton', search: 'searchbox', submit: 'button', button: 'button', reset: 'button', image: 'button' };
const LANDMARK: Record<string, string> = { main: 'main', nav: 'navigation', header: 'banner', footer: 'contentinfo', aside: 'complementary', form: 'form', dialog: 'dialog', ul: 'list', ol: 'list', li: 'listitem', table: 'table', tr: 'row', td: 'cell', th: 'columnheader', p: 'paragraph', article: 'article', section: 'region', fieldset: 'group' };
/** Roles whose accessible name is their own content; their subtree is not walked. */
const CONTENT_NAMED = new Set(['button', 'link', 'heading', 'tab', 'menuitem', 'option', 'switch']);
const CONTROL_LEAF = new Set(['textbox', 'checkbox', 'radio', 'slider', 'spinbutton', 'searchbox', 'combobox', 'listbox']);
const INTERACTIVE = new Set(['button', 'link', 'tab', 'menuitem', 'switch', 'checkbox', 'radio']);

const isHidden = (n: El): boolean => 'hidden' in n.attrs || attr(n, 'aria-hidden') === 'true' || /display\s*:\s*none|visibility\s*:\s*hidden/i.test(attr(n, 'style') ?? '') || (n.tag === 'input' && attr(n, 'type') === 'hidden');

function roleOf(n: El): string | null {
  const explicit = attr(n, 'role')?.split(/\s+/)[0];
  if (explicit !== undefined && explicit !== '' && !['presentation', 'none', 'generic'].includes(explicit)) return explicit;
  if (n.tag === 'input') return INPUT_ROLE[(attr(n, 'type') ?? 'text').toLowerCase()] ?? 'textbox';
  if (n.tag === 'textarea') return 'textbox';
  if (n.tag === 'select') return 'multiple' in n.attrs || Number(attr(n, 'size') ?? 0) > 1 ? 'listbox' : 'combobox';
  if (n.tag === 'button') return 'button';
  if (n.tag === 'a') return 'href' in n.attrs ? 'link' : null;
  if (n.tag === 'img') return 'alt' in n.attrs && attr(n, 'alt') !== '' ? 'img' : null;
  if (/^h[1-6]$/.test(n.tag)) return 'heading';
  if (n.tag === 'section' || n.tag === 'form' || n.tag === 'fieldset') return n.tag === 'section' && attr(n, 'aria-label') === undefined ? null : (LANDMARK[n.tag] ?? null);
  return LANDMARK[n.tag] ?? null;
}

const walkEls = (n: El, f: (n: El) => void): void => { f(n); for (const k of n.kids) walkEls(k, f); };

/** Parse once; hand back the ARIA tree. `build` closes over the id/label maps so names resolve like a browser's. */
function ariaTree(html: string): AriaNode[] {
  const root = parseHtml(html.replace(/<![^>]*>/g, ''));
  const byId = new Map<string, El>();
  const labelFor = new Map<string, string>();
  walkEls(root, (n) => { const id = attr(n, 'id'); if (id !== undefined) byId.set(id, n); if (n.tag === 'label' && attr(n, 'for') !== undefined) labelFor.set(attr(n, 'for') as string, textOf(n)); });

  const nameOf = (n: El, role: string): string => {
    const al = attr(n, 'aria-label');
    if (al !== undefined && al.trim() !== '') return squeeze(al);
    const by = attr(n, 'aria-labelledby')?.split(/\s+/).map((id) => { const r = byId.get(id); return r === undefined ? '' : textOf(r); }).join(' ').trim();
    if (by !== undefined && by !== '') return squeeze(by);
    const id = attr(n, 'id');
    const lab = id === undefined ? undefined : labelFor.get(id);
    if (lab !== undefined && n.tag !== 'a' && n.tag !== 'button') return lab;
    if (n.tag === 'input' && role === 'button') return squeeze(attr(n, 'value') ?? (attr(n, 'type') === 'image' ? attr(n, 'alt') ?? 'Submit' : attr(n, 'type') === 'reset' ? 'Reset' : 'Submit'));
    if (n.tag === 'input' || n.tag === 'textarea' || n.tag === 'select') {
      for (let p = n.parent; p !== null; p = p.parent) if (p.tag === 'label') return textOf({ ...p, kids: p.kids.filter((k) => k !== n) });
      return squeeze(attr(n, 'placeholder') ?? attr(n, 'title') ?? '');
    }
    if (n.tag === 'img') return squeeze(attr(n, 'alt') ?? '');
    if (n.tag === 'fieldset') { const lg = n.kids.find((k) => k.tag === 'legend'); return lg === undefined ? '' : textOf(lg); }
    if (n.tag === 'table') { const cap = n.kids.find((k) => k.tag === 'caption'); return cap === undefined ? '' : textOf(cap); }
    if (CONTENT_NAMED.has(role)) return textOf(n) || squeeze(attr(n, 'title') ?? '');
    return '';
  };

  const build = (n: El): AriaNode[] => {
    if (n.tag === '#text') { const s = squeeze(n.text); return s === '' ? [] : [{ role: 'text', name: clip(s), attrs: [], children: [], el: null }]; }
    if (SKIP_TAGS.has(n.tag) || isHidden(n)) return [];
    if (n.tag === 'legend' || n.tag === 'caption') return []; // consumed as the group's / table's name
    if (n.tag === 'label') return n.kids.flatMap(build).filter((k) => k.role !== 'text'); // its text names the control; a wrapped control stays
    const role = roleOf(n);
    if (role === null) return mergeText(n.kids.flatMap(build));
    const name = nameOf(n, role);
    const attrs: Array<[string, string]> = [];
    if (role === 'heading') attrs.push(['level', n.tag.slice(1)]);
    if (role === 'link') attrs.push(['href', attr(n, 'href') ?? '']);
    const field = attr(n, 'name') ?? attr(n, 'data-field');
    if (field !== undefined && (CONTROL_LEAF.has(role) || role === 'button')) attrs.push(['field', field]);
    if (n.tag === 'input' && attr(n, 'type') === 'password') attrs.push(['type', 'password']);
    else if ((n.tag === 'input' || n.tag === 'textarea') && attr(n, 'value') !== undefined && CONTROL_LEAF.has(role) && role !== 'checkbox' && role !== 'radio') attrs.push(['value', clip(squeeze(attr(n, 'value') ?? ''))]);
    if ('checked' in n.attrs) attrs.push(['checked', 'true']);
    if ('disabled' in n.attrs) attrs.push(['disabled', 'true']);
    if ('required' in n.attrs) attrs.push(['required', 'true']);
    if (n.tag === 'select') { const opts: string[] = []; walkEls(n, (o) => { if (o.tag === 'option') opts.push(textOf(o)); }); attrs.push(['options', String(opts.length)]); }
    if (CONTENT_NAMED.has(role) || CONTROL_LEAF.has(role) || role === 'img') return [{ role, name: clip(name), attrs, children: [], el: n }];
    const kids = mergeText(n.kids.flatMap(build));
    if (name === '' && kids.length === 0) return [];
    if (kids.length === 1 && kids[0]?.role === 'text' && name === '') return [{ role, name: kids[0].name, attrs, children: [], el: n }];
    return [{ role, name: clip(name), attrs, children: kids, el: n }];
  };

  return mergeText(root.kids.flatMap(build));
}

const mergeText = (nodes: AriaNode[]): AriaNode[] => {
  const out: AriaNode[] = [];
  for (const n of nodes) {
    const prev = out[out.length - 1];
    if (n.role === 'text' && prev?.role === 'text') out[out.length - 1] = { ...prev, name: clip(`${prev.name} ${n.name}`) };
    else out.push(n);
  }
  return out;
};

const render = (nodes: readonly AriaNode[], depth: number, out: string[]): void => {
  for (const n of nodes) {
    const pad = '  '.repeat(depth);
    if (n.role === 'text') { out.push(`${pad}- text: ${JSON.stringify(n.name)}`); continue; }
    const attrs = n.attrs.length === 0 ? '' : ` [${n.attrs.map(([k, v]) => (v === 'true' ? k : `${k}=${v}`)).join(', ')}]`;
    const head = `${pad}- ${n.role}${n.name === '' ? '' : ` ${JSON.stringify(n.name)}`}${attrs}`;
    out.push(n.children.length === 0 ? head : `${head}:`);
    render(n.children, depth + 1, out);
  }
};

/** HTML to compact ARIA YAML: roles, accessible names, field names, hrefs; no classes, styles, scripts or hidden nodes. */
export function ariaSnapshot(html: string): string {
  const out: string[] = [];
  render(ariaTree(html), 0, out);
  return `${out.join('\n')}\n`;
}

export interface Hit { role: string; name: string; node: AriaNode }
const flatten = (nodes: readonly AriaNode[], out: AriaNode[] = []): AriaNode[] => { for (const n of nodes) { out.push(n); flatten(n.children, out); } return out; };
/** Interactive controls in document order. */
export const listControls = (html: string): Hit[] => flatten(ariaTree(html)).filter((n) => INTERACTIVE.has(n.role) && n.el !== null).map((n) => ({ role: n.role, name: n.name, node: n }));
/** Controls whose accessible name is EXACTLY `name` (and `role`, when given). */
export const findControls = (html: string, name: string, role?: string): Hit[] => listControls(html).filter((h) => h.name === squeeze(name) && (role === undefined || h.role === role));

/** The page's controls in ui-structure-lock's shape: hand to lockFeature / verifyLock. */
const lockControls = (html: string): Control[] => controlsOf(html);

// ---- drivers ----------------------------------------------------------------------------------------------------------------
class RefusedError extends Error {
  constructor(message: string) { super(message); this.name = 'RefusedError'; }
}
class ControlError extends Error {
  constructor(message: string) { super(message); this.name = 'ControlError'; }
}

/** assertDrillOrigin, but a siso-ui REFUSED. */
function guardOrigin(url: string): void {
  try { assertDrillOrigin(url); } catch { throw new RefusedError(`siso-ui: REFUSED ${url}: ${classifyOrigin(url).reason}`); }
}

export interface UiDriver {
  readonly name: string;
  goto(url: string): Promise<void>;
  content(): Promise<string>;
  url(): string;
  click(target: { role: string; name: string; index: number }): Promise<void>;
  screenshot(path: string): Promise<void>;
  close(): Promise<void>;
  snapshotInteractive?(): Promise<string>;
  snapshotFull?(): Promise<string>;
  diffSnapshot?(): Promise<string>;
  errors?(opts?: { readonly clear?: boolean }): Promise<string>;
  console?(opts?: { readonly clear?: boolean }): Promise<string>;
  evalJs?(expression: string): Promise<string>;
  setViewport?(width: number, height: number): Promise<void>;
  clickRef?(ref: string): Promise<void>;
}

export type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;
/** Every request carries a deadline: a hung DEV server fails the command instead of hanging the agent. */
const FETCH_TIMEOUT_MS = 15_000;
const timedFetch: FetchFn = (u, i) => fetch(u, { ...i, signal: i?.signal ?? AbortSignal.timeout(FETCH_TIMEOUT_MS) });

/** fetch with manual redirects; every hop passes the origin guard before it is requested. */
async function guardedFetch(fetchImpl: FetchFn, url: string, init: RequestInit = {}, hop = 0): Promise<{ res: Response; url: string; body: string }> {
  if (hop > 5) throw new Error(`siso-ui: more than 5 redirects from ${url}`);
  guardOrigin(url);
  const res = await fetchImpl(url, { ...init, redirect: 'manual', signal: init.signal ?? AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  const loc = res.headers.get('location');
  if (res.status >= 300 && res.status < 400 && loc !== null) {
    const nextUrl = new URL(loc, url);
    const sameOrigin = nextUrl.origin === new URL(url).origin;
    const keep = res.status === 307 || res.status === 308;
    const nextHeaders = sameOrigin ? (init.headers ?? {}) : {};
    return guardedFetch(fetchImpl, nextUrl.toString(), keep && sameOrigin ? init : { headers: nextHeaders }, hop + 1);
  }
  return { res, url, body: await res.text() };
}

/** The built-in driver: fetch + HTML. Links navigate; a submit button submits its form; no JavaScript runs. */
export class HttpDriver implements UiDriver {
  readonly name = 'http';
  #url = '';
  #html = '';
  readonly #fetch: FetchFn;
  readonly #headers: Readonly<Record<string, string>>;
  constructor(fetchImpl: FetchFn = timedFetch, headers: Readonly<Record<string, string>> = {}) {
    this.#fetch = fetchImpl;
    this.#headers = headers;
  }
  async goto(url: string): Promise<void> {
    const r = await guardedFetch(this.#fetch, url, { headers: this.#headers });
    this.#url = r.url;
    this.#html = r.body;
  }
  content(): Promise<string> { return Promise.resolve(this.#html); }
  url(): string { return this.#url; }
  async click(t: { role: string; name: string; index: number }): Promise<void> {
    const hit = findControls(this.#html, t.name, t.role)[t.index];
    const el = hit?.node.el;
    if (hit === undefined || el === null || el === undefined) throw new ControlError(`siso-ui: no ${t.role} "${t.name}" on ${this.#url}`);
    if (hit.role === 'link') { await this.goto(new URL(attr(el, 'href') ?? '', this.#url).toString()); return; }
    let form: El | null = null;
    for (let p: El | null = el.parent; p !== null; p = p.parent) if (p.tag === 'form') { form = p; break; }
    const type = (attr(el, 'type') ?? (el.tag === 'button' ? 'submit' : 'button')).toLowerCase();
    if (form === null || type !== 'submit') throw new ControlError(`siso-ui: ${hit.role} "${t.name}" runs page JavaScript, which the http driver does not execute: use --driver playwright`);
    const params = new URLSearchParams();
    walkEls(form, (f) => {
      const nm = attr(f, 'name');
      if (nm === undefined || 'disabled' in f.attrs) return;
      if (f.tag === 'input') {
        const ty = (attr(f, 'type') ?? 'text').toLowerCase();
        if (ty === 'submit' || ty === 'button' || ty === 'reset' || ty === 'image' || ty === 'file') return;
        if ((ty === 'checkbox' || ty === 'radio') && !('checked' in f.attrs)) return;
        params.append(nm, attr(f, 'value') ?? (ty === 'checkbox' || ty === 'radio' ? 'on' : ''));
      } else if (f.tag === 'textarea') params.append(nm, rawText(f));
      else if (f.tag === 'select') {
        const opts: El[] = [];
        walkEls(f, (o) => { if (o.tag === 'option') opts.push(o); });
        const pick = opts.find((o) => 'selected' in o.attrs) ?? opts[0];
        if (pick !== undefined) params.append(nm, attr(pick, 'value') ?? textOf(pick));
      }
    });
    if (attr(el, 'name') !== undefined) params.append(attr(el, 'name') as string, attr(el, 'value') ?? '');
    const method = (attr(el, 'formmethod') ?? attr(form, 'method') ?? 'get').toUpperCase();
    const action = new URL(attr(el, 'formaction') ?? attr(form, 'action') ?? '', this.#url);
    if (method === 'GET') {
      action.search = params.toString();
      await this.goto(action.toString());
      return;
    }
    const r = await guardedFetch(this.#fetch, action.toString(), { method, headers: { ...this.#headers, 'content-type': 'application/x-www-form-urlencoded' }, body: params.toString() });
    this.#url = r.url;
    this.#html = r.body;
  }
  screenshot(): Promise<void> { return Promise.reject(new ControlError('siso-ui: screenshot needs a real browser: rerun with --driver playwright (the http driver has no renderer)')); }
  close(): Promise<void> { return Promise.resolve(); }
}

// Structural slices of Playwright: this file never imports it, so tsc and the tests need no browser install.
export interface PwRoute { request(): { url(): string }; abort(code?: string): Promise<void>; continue(): Promise<void> }
export interface PwLocator { click(): Promise<void>; count(): Promise<number>; nth(i: number): PwLocator }
export interface PwPage { goto(url: string): Promise<unknown>; content(): Promise<string>; url(): string; getByRole(role: string, o: { name: string; exact: boolean }): PwLocator; screenshot(o: { path: string; fullPage: boolean }): Promise<unknown>; route(glob: string, h: (r: PwRoute) => Promise<void>): Promise<void> }
export interface PwBrowser { newPage(): Promise<PwPage>; close(): Promise<void> }
export interface PwModule { chromium: { launch(o?: { headless: boolean }): Promise<PwBrowser> } }

const loadPlaywright = async (): Promise<PwModule> => {
  const spec = process.env['SISO_PLAYWRIGHT_MODULE'] ?? 'playwright';
  try { return (await import(spec)) as PwModule; } catch (e) { throw new ControlError(`siso-ui: --driver playwright needs the playwright package (npm i -D playwright && npx playwright install chromium): ${e instanceof Error ? e.message : String(e)}`); }
};

/** Real Chromium behind the same interface. Every request the page makes is checked against the DEV-only guard. */
export async function createPlaywrightDriver(load: () => Promise<PwModule> = loadPlaywright): Promise<UiDriver> {
  const pw = await load();
  const browser = await pw.chromium.launch({ headless: true });
  const page = await browser.newPage();
  await page.route('**/*', async (route) => {
    const u = route.request().url();
    if (/^(?:data|blob|about):/.test(u) || classifyOrigin(u).allowed) await route.continue();
    else await route.abort('blockedbyclient');
  });
  return {
    name: 'playwright',
    async goto(url) { guardOrigin(url); await page.goto(url); },
    content: () => page.content(),
    url: () => page.url(),
    async click(t) {
      const loc = page.getByRole(t.role, { name: t.name, exact: true });
      if ((await loc.count()) === 0) throw new ControlError(`siso-ui: no ${t.role} "${t.name}" on ${page.url()}`);
      await loc.nth(t.index).click();
    },
    async screenshot(path) { mkdirSync(dirname(path), { recursive: true }); await page.screenshot({ path, fullPage: true }); },
    close: () => browser.close(),
  };
}

// ---- api-get ----------------------------------------------------------------------------------------------------------------
const MAX_API_BYTES = 16384;
/** GET <origin><path>. The path must be origin-relative: a scheme or `//host` would be a second, unchecked destination. */
export async function apiGet(
  origin: string,
  path: string,
  fetchImpl: FetchFn = timedFetch,
  headers: Readonly<Record<string, string>> = {},
): Promise<{ status: number; contentType: string; body: string; truncated: boolean }> {
  if (!path.startsWith('/') || path.startsWith('//') || path.includes('\\') || /^\/*[a-z][a-z0-9+.-]*:/i.test(path)) throw new RefusedError(`siso-ui: REFUSED api-get path "${path}": it must be an origin-relative path like /v2/board`);
  const target = new URL(path, origin);
  if (target.origin !== new URL(origin).origin) throw new RefusedError(`siso-ui: REFUSED api-get path "${path}": it leaves ${new URL(origin).origin}`);
  const r = await guardedFetch(fetchImpl, target.toString(), { headers: { accept: 'application/json', ...headers } });
  const ct = r.res.headers.get('content-type') ?? '';
  let body = r.body;
  if (/json/.test(ct)) {
    try { const parsed: unknown = JSON.parse(r.body); body = JSON.stringify(parsed, null, 2); } catch (e) {
      if (!(e instanceof SyntaxError)) throw e; // a body that says json but is not: shown raw
    }
  }
  const truncated = Buffer.byteLength(body) > MAX_API_BYTES;
  return { status: r.res.status, contentType: ct, body: truncated ? `${Buffer.from(body).subarray(0, MAX_API_BYTES).toString('utf8')}\n… [truncated at ${MAX_API_BYTES} B]` : body, truncated };
}

// ---- CLI ------------------------------------------------------------------------------------------------------------------
const MAX_DIFF_LINES = 30;
export interface CliDeps {
  out: (s: string) => void;
  err: (s: string) => void;
  makeDriver: (name: string, headers?: Readonly<Record<string, string>>) => Promise<UiDriver>;
  fetch: FetchFn;
  openBrowser?: () => Promise<Browser>;
}
interface CutOffFlags { readonly routes?: string | undefined; readonly aside?: string | undefined; readonly json: boolean }
async function cutOff(url: string, v: CutOffFlags, more: readonly string[], deps: CliDeps): Promise<number> {
  try {
    const urls = [...parseRoutes(v.routes).map((r) => (r === '' ? url : new URL(r, url).toString())), ...more];
    const report = await runCutOff({ urls, aside: v.aside ?? '', ...(deps.openBrowser && { openBrowser: deps.openBrowser }) });
    deps.out(v.json ? `${JSON.stringify(report, null, 2)}\n` : formatCutReport(report));
    return report.ok ? 0 : 1;
  } catch (e) {
    deps.err(`${e instanceof Error ? e.message : String(e)}\n`);
    return 2; // not the page's fault: never read as "a bad page"
  }
}
const realDeps: CliDeps = {
  out: (s) => void process.stdout.write(s),
  err: (s) => void process.stderr.write(s),
  makeDriver: async (name, headers) => {
    if (name === 'agent-browser') return createAgentBrowserDriver({ headers });
    if (name === 'playwright') return createPlaywrightDriver();
    if (name === 'http') return new HttpDriver(timedFetch, headers);
    throw new Error(`unknown --driver "${name}" (http | playwright | agent-browser)`);
  },
  fetch: timedFetch,
};

interface PixelCliFlags {
  readonly baseline?: string | undefined;
  readonly candidate?: string | undefined;
  readonly heatmap?: string | undefined;
  readonly 'baseline-probe'?: string | undefined;
  readonly 'candidate-probe'?: string | undefined;
  readonly yiq?: string | undefined;
  readonly 'blank-share'?: string | undefined;
  readonly threshold?: string | undefined;
  readonly tolerance?: string | undefined;
  readonly exact: boolean;
  readonly json: boolean;
}

function parseOptionalNumber(raw: string | undefined, name: string, min: number, max: number): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < min || n > max) {
    throw new Error(`siso-ui: --${name} must be a number in ${min}..${max} (got ${raw})`);
  }
  return n;
}

function runPixelDiffCli(v: PixelCliFlags, deps: CliDeps): number {
  if (v.baseline === undefined || v.candidate === undefined) {
    deps.err('siso-ui: pixel-diff needs --baseline <a.png> --candidate <b.png>\n');
    return 2;
  }
  try {
    const yiqThreshold = parseOptionalNumber(v.yiq, 'yiq', 0, 1);
    const blankShare = parseOptionalNumber(v['blank-share'], 'blank-share', 0, 1);
    const baseline = decodePng(readFileSync(v.baseline));
    const candidate = decodePng(readFileSync(v.candidate));
    const res = diffImages(baseline, candidate, {
      exact: v.exact,
      ...(yiqThreshold !== undefined ? { yiqThreshold } : {}),
      ...(blankShare !== undefined ? { blankShare } : {}),
    });
    let heatmapWritten: string | null = null;
    if (v.heatmap !== undefined && res.heatmap !== null) {
      mkdirSync(dirname(v.heatmap), { recursive: true });
      writeFileSync(v.heatmap, encodePng(res.heatmap));
      heatmapWritten = v.heatmap;
    }
    const ok = res.refusals.length === 0 && (v.exact ? res.rawMismatched === 0 : res.perceptualMismatched === 0);
    if (v.json) {
      const payload = {
        ok,
        refusals: res.refusals,
        details: res.details,
        width: res.width,
        height: res.height,
        rawMismatched: res.rawMismatched,
        rawMismatchPct: res.rawMismatchPct,
        perceptualMismatched: res.perceptualMismatched,
        perceptualPct: res.perceptualPct,
        antialiased: res.antialiased,
        bbox: res.bbox,
        heatmapWritten,
      };
      deps.out(`${JSON.stringify(payload, null, 2)}\n`);
    } else {
      const state = ok ? 'PASS' : 'FAIL';
      const detail = res.refusals.length > 0 ? ` refusals=[${res.refusals.join(',')}]` : '';
      deps.out(
        `${state} siso-ui pixel-diff (${res.width}x${res.height}): `
          + `perceptual=${res.perceptualPct}% raw=${res.rawMismatchPct}% aa=${res.antialiased}${detail}\n`,
      );
    }
    return ok ? 0 : 1;
  } catch (e) {
    deps.err(`${e instanceof Error ? e.message : String(e)}\n`);
    return 2;
  }
}

function loadJudgeSide(label: string, pngPath: string, probePath: string | undefined): JudgeSide {
  const image = decodePng(readFileSync(pngPath));
  if (probePath === undefined) {
    return { label, image, probe: EMPTY_LAYOUT_PROBE, health: [] };
  }
  const { probe, events } = parseJudgeProbePayload(readFileSync(probePath, 'utf8'));
  return makeJudgeSide({ label, image, probe, events });
}

function runPixelJudgeCli(v: PixelCliFlags, deps: CliDeps): number {
  if (v.baseline === undefined || v.candidate === undefined) {
    deps.err('siso-ui: pixel-judge needs --baseline <a.png> --candidate <b.png>\n');
    return 2;
  }
  try {
    const thresholdPct = parseOptionalNumber(v.threshold, 'threshold', 0, 100);
    const landmarkTolerancePx = parseOptionalNumber(v.tolerance, 'tolerance', 0, 10_000);
    const yiqThreshold = parseOptionalNumber(v.yiq, 'yiq', 0, 1);
    const baseline = loadJudgeSide('baseline', v.baseline, v['baseline-probe']);
    const candidate = loadJudgeSide('candidate', v.candidate, v['candidate-probe']);
    const judgement = judgePixels(baseline, candidate, {
      exact: v.exact,
      ...(thresholdPct !== undefined ? { thresholdPct } : {}),
      ...(landmarkTolerancePx !== undefined ? { landmarkTolerancePx } : {}),
      ...(yiqThreshold !== undefined ? { yiqThreshold } : {}),
    });
    let heatmapWritten: string | null = null;
    if (v.heatmap !== undefined && judgement.diff.heatmap !== null) {
      mkdirSync(dirname(v.heatmap), { recursive: true });
      writeFileSync(v.heatmap, encodePng(judgement.diff.heatmap));
      heatmapWritten = v.heatmap;
    }
    if (v.json) {
      const diffSummary = {
        refusals: judgement.diff.refusals,
        details: judgement.diff.details,
        width: judgement.diff.width,
        height: judgement.diff.height,
        rawMismatched: judgement.diff.rawMismatched,
        rawMismatchPct: judgement.diff.rawMismatchPct,
        perceptualMismatched: judgement.diff.perceptualMismatched,
        perceptualPct: judgement.diff.perceptualPct,
        antialiased: judgement.diff.antialiased,
        bbox: judgement.diff.bbox,
      };
      const payload = {
        verdict: judgement.verdict,
        reasons: judgement.reasons,
        findings: judgement.findings,
        diff: diffSummary,
        baselineSha256: judgement.baselineSha256,
        candidateSha256: judgement.candidateSha256,
        heatmapWritten,
      };
      deps.out(`${JSON.stringify(payload, null, 2)}\n`);
    } else {
      deps.out(formatPixelJudgement(judgement));
    }
    return judgement.verdict === 'PASS' ? 0 : 1;
  } catch (e) {
    deps.err(`${e instanceof Error ? e.message : String(e)}\n`);
    return 2;
  }
}

const SISO_UI_USAGE = [
  'usage: siso-ui.ts snapshot|smoke|aria-click|cut-off|screenshot|api-get --url <url>',
  '     | siso-ui.ts audit --repo <dir> | matrix --trace <file>',
  '     | siso-ui.ts pixel-diff|pixel-judge --baseline <a.png> --candidate <b.png>',
  'flags: --driver http|agent-browser|playwright --full --json --html',
  '       --routes /a,/b --viewports 1280x800,390x844 --max-clicks 3',
  '       --header Name:Value --cookie-file <0600-file> --expect-status <N>',
  '       --heatmap <out.png> --baseline-probe <a.json> --candidate-probe <b.json>',
  '       --threshold <pct> --tolerance <px> --yiq <0..1> --blank-share <0..1> --exact',
].join('\n');

export async function runCli(argv: readonly string[], deps: CliDeps = realDeps): Promise<number> {
  if (argv[0] === 'press') {
    return runPressMain(argv.slice(1), { out: deps.out, err: deps.err });
  }
  let parsed;
  try {
    const cliOptions = {
      url: { type: 'string' }, name: { type: 'string' }, role: { type: 'string' }, nth: { type: 'string' },
      out: { type: 'string' }, repo: { type: 'string' }, trace: { type: 'string' },
      baseline: { type: 'string' }, candidate: { type: 'string' }, heatmap: { type: 'string' },
      'baseline-probe': { type: 'string' }, 'candidate-probe': { type: 'string' },
      yiq: { type: 'string' }, 'blank-share': { type: 'string' },
      threshold: { type: 'string' }, tolerance: { type: 'string' },
      routes: { type: 'string' }, aside: { type: 'string' }, viewports: { type: 'string' }, 'max-clicks': { type: 'string' },
      header: { type: 'string', multiple: true }, 'cookie-file': { type: 'string' }, 'expect-status': { type: 'string' },
      driver: { type: 'string' }, json: { type: 'boolean', default: false },
      exact: { type: 'boolean', default: false },
      html: { type: 'boolean', default: false }, full: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
      'require-embedded': { type: 'boolean', default: false },
    } as const;
    parsed = parseArgs({ args: [...argv], allowPositionals: true, strict: true, options: cliOptions });
  } catch (e) { deps.err(`siso-ui: ${e instanceof Error ? e.message : String(e)}\n`); return 2; }
  const { values, positionals } = parsed;
  if (values.help) { deps.out(`${SISO_UI_USAGE}\n`); return 0; }
  const cmd = positionals[0];
  if (cmd === 'audit') {
    const repo = values.repo ?? '.';
    const report = auditRepoUi(repo, {
      ...(values.trace ? { tracePath: values.trace } : {}),
      requireEmbeddedHost: values['require-embedded'],
    });
    deps.out(`${JSON.stringify(report, null, 2)}\n`);
    return report.ok ? 0 : 1;
  }
  if (cmd === 'matrix') {
    if (values.trace === undefined) { deps.err('siso-ui: matrix needs --trace <receipt.json>\n'); return 2; }
    const report = auditMatrixReceiptFile(values.trace, values['require-embedded']);
    deps.out(`${JSON.stringify(report, null, 2)}\n`);
    return report.ok ? 0 : 1;
  }
  if (cmd === 'pixel-diff') return runPixelDiffCli(values, deps);
  if (cmd === 'pixel-judge') return runPixelJudgeCli(values, deps);
  const url = values.url;
  if (cmd === undefined || !['snapshot', 'smoke', 'cut-off', 'aria-click', 'screenshot', 'api-get'].includes(cmd) || url === undefined) {
    deps.err(`${SISO_UI_USAGE}\n`);
    return 2;
  }
  if (cmd === 'cut-off') return cutOff(url, values, positionals.slice(1), deps);
  const driverName = values.driver ?? (cmd === 'smoke' ? 'agent-browser' : 'http');
  let authHeaders: Record<string, string> = {};
  try {
    authHeaders = loadAuthHeaders({ headers: values.header, cookieFile: values['cookie-file'] });
  } catch (e) { deps.err(`siso-ui: ${e instanceof Error ? e.message : String(e)}\n`); return 2; }
  let driver: UiDriver | null = null;
  try {
    guardOrigin(url); // before any driver exists
    if (cmd === 'api-get') {
      const path = positionals[1];
      if (path === undefined) { deps.err('siso-ui: api-get needs a path, e.g. api-get /v2/board --url http://127.0.0.1:3000\n'); return 2; }
      const expectStatus = values['expect-status'] === undefined ? undefined : Number(values['expect-status']);
      if (expectStatus !== undefined && (!Number.isInteger(expectStatus) || expectStatus < 100 || expectStatus > 599)) {
        deps.err(`siso-ui: --expect-status must be an integer 100..599 (got ${values['expect-status']})\n`); return 2;
      }
      const r = await apiGet(url, path, deps.fetch, authHeaders);
      deps.out(`HTTP ${r.status} ${r.contentType}\n${r.body}\n`);
      return expectStatus !== undefined ? (r.status === expectStatus ? 0 : 1) : (r.status >= 400 ? 1 : 0);
    }
    if (cmd === 'smoke') {
      const routes = parseRoutes(values.routes);
      const viewports = parseViewports(values.viewports);
      const maxClicks = values['max-clicks'] === undefined ? 3 : Number(values['max-clicks']);
      if (!Number.isInteger(maxClicks) || maxClicks < 0 || maxClicks > 20) {
        deps.err(`siso-ui smoke: --max-clicks must be an integer 0..20 (got ${values['max-clicks']})\n`);
        return 2;
      }
      driver = await deps.makeDriver(driverName, authHeaders);
      const report = await runSmoke({ url, driver, routes, viewports, maxClicks });
      deps.out(formatSmokeReport(report, values.json));
      return report.ok ? 0 : 1;
    }
    driver = await deps.makeDriver(driverName, authHeaders);
    await driver.goto(url);
    if (cmd === 'snapshot') {
      if (values.html) { deps.out(await driver.content()); return 0; }
      const d = driver;
      const hasSnap = values.full ? d.snapshotFull !== undefined : d.snapshotInteractive !== undefined;
      const takeSnap = (): Promise<string> => (values.full && d.snapshotFull !== undefined
        ? d.snapshotFull()
        : (d.snapshotInteractive !== undefined ? d.snapshotInteractive() : Promise.resolve('')));
      if ((hasSnap || d.snapshotInteractive !== undefined) && !values.json) {
        const snap = await takeSnap();
        deps.out(`# ${d.url()}\n${snap.endsWith('\n') ? snap : `${snap}\n`}`);
        return 0;
      }
      const html = await d.content();
      const aria = (hasSnap || d.snapshotInteractive !== undefined) ? await takeSnap() : ariaSnapshot(html);
      const outObj = {
        url: driver.url(),
        bytesHtml: Buffer.byteLength(html),
        bytesAria: Buffer.byteLength(aria),
        aria,
        controls: lockControls(html),
      };
      deps.out(values.json ? `${JSON.stringify(outObj, null, 2)}\n` : `# ${driver.url()}\n${aria}`);
      return 0;
    }
    if (cmd === 'screenshot') {
      if (values.out === undefined) { deps.err('siso-ui: screenshot needs --out <file.png>\n'); return 2; }
      await driver.screenshot(values.out);
      deps.out(`screenshot: ${values.out}\n`);
      return 0;
    }
    // aria-click
    if (values.name === undefined) { deps.err('siso-ui: aria-click needs --name <label>\n'); return 2; }
    if ((driver.snapshotFull !== undefined || driver.snapshotInteractive !== undefined) && driver.diffSnapshot !== undefined) {
      const snap = driver.snapshotFull !== undefined
        ? await driver.snapshotFull()
        : (driver.snapshotInteractive !== undefined ? await driver.snapshotInteractive() : '');
      const refs = parseAgentBrowserRefs(snap);
      const byName = refs.filter((r) => r.name === values.name);
      const hits = values.role !== undefined
        ? byName.filter((r) => r.role === values.role?.toLowerCase())
        : (byName.some((r) => INTERACTIVE.has(r.role)) ? byName.filter((r) => INTERACTIVE.has(r.role)) : byName);
      if (hits.length === 0) {
        const have = refs.map((r) => `  ${r.role} ${JSON.stringify(r.name)} (${r.ref})`);
        deps.err(`siso-ui: no control named ${JSON.stringify(values.name)} on ${driver.url()}.\nControls:\n${have.join('\n') || '  (none)'}\n`);
        return 1;
      }
      const nth = values.nth === undefined ? 0 : Number(values.nth);
      if (hits.length > 1 && values.nth === undefined) {
        deps.err(`siso-ui: ${hits.length} controls named ${JSON.stringify(values.name)}; add --role or --nth <0-${hits.length - 1}>\n`);
        return 1;
      }
      const hit = hits[nth];
      if (hit === undefined) { deps.err(`siso-ui: --nth ${values.nth} out of range (0-${hits.length - 1})\n`); return 1; }
      if (driver.clickRef !== undefined) {
        await driver.clickRef(hit.ref);
      } else {
        await driver.click({ role: hit.role, name: hit.name, index: hits.slice(0, nth).filter((h) => h.role === hit.role).length });
      }
      const delta = await driver.diffSnapshot();
      deps.out(`clicked ${hit.role} ${JSON.stringify(hit.name)} (${hit.ref}) -> ${driver.url()}\n${delta.trim() || '(snapshot unchanged)'}\n`);
      return 0;
    }
    const html = await driver.content();
    const hits = findControls(html, values.name, values.role);
    if (hits.length === 0) {
      const have = listControls(html).map((h) => `  ${h.role} ${JSON.stringify(h.name)}`);
      deps.err(`siso-ui: no control named exactly ${JSON.stringify(values.name)}${values.role === undefined ? '' : ` with role ${values.role}`} on ${driver.url()}.\nControls here:\n${have.join('\n') || '  (none)'}\n`);
      return 1;
    }
    const nth = values.nth === undefined ? 0 : Number(values.nth);
    if (hits.length > 1 && values.nth === undefined) { deps.err(`siso-ui: ${hits.length} controls are named ${JSON.stringify(values.name)}; add --role or --nth <0-${hits.length - 1}>\n`); return 1; }
    const hit = hits[nth];
    if (hit === undefined) { deps.err(`siso-ui: --nth ${values.nth} is out of range (0-${hits.length - 1})\n`); return 1; }
    const before = ariaSnapshot(html);
    await driver.click({ role: hit.role, name: hit.name, index: hits.slice(0, nth).filter((h) => h.role === hit.role).length });
    const after = ariaSnapshot(await driver.content());
    const d = diffAria(before, after);
    const show = (mark: string, ls: readonly string[]): string => [...ls.slice(0, MAX_DIFF_LINES).map((l) => `${mark} ${l}`), ...(ls.length > MAX_DIFF_LINES ? [`${mark} … ${ls.length - MAX_DIFF_LINES} more line(s)`] : [])].join('\n');
    deps.out(`clicked ${hit.role} ${JSON.stringify(hit.name)} -> ${driver.url()}\n${d.same ? '(snapshot unchanged)' : `+${d.added.length} -${d.removed.length} lines\n${[show('>', d.added), show('<', d.removed)].filter((x) => x !== '').join('\n')}`}\n`);
    return 0;
  } catch (e) {
    deps.err(`${e instanceof Error ? e.message : String(e)}\n`);
    return 1;
  } finally {
    if (driver !== null) await driver.close();
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  process.exitCode = await runCli(process.argv.slice(2));
}
