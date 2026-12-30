// press/page: drives one Chromium tab via Bedrock's chrome.ts CdpPage, resets to a clean state between presses,
// discovers visible pressable controls, dispatches real mouse/keyboard input, and captures words, pixels, DOM probes,
// errors, failed requests, and DOM mutation signals.
import { createHash } from 'node:crypto';
import { isRecord, parseJson } from '../../contract/contract.api.ts';
import type { Browser, CdpFields, CdpPage } from '../chrome.ts';
import { assertLoopbackOrigin, isLoopbackRequestUrl } from './safety.ts';
import { pageWords } from './words.ts';

/** Target of a press: the nth visible control of that kind with that accessible name (markup-independent). */
export interface Target {
  readonly kind: string;
  readonly name: string;
  readonly nth: number;
}

/** A discovered visible control on screen, with DOM group signature, coordinates, and dialog/form metadata. */
export interface Found extends Target {
  readonly group: string;
  readonly x: number;
  readonly y: number;
  readonly front: boolean;
  readonly field: boolean;
  readonly inDialog: boolean;
  /** It belongs to the frame every page shares: a menu or the banner. */
  readonly frame?: boolean | undefined;
  readonly selected: boolean;
}

/** Keyboard Escape press (used to test dismissing open dialogs/pop-ups). */
export const ESCAPE: Target = { kind: 'key', name: 'Escape', nth: 0 };

/** Fill all visible form fields in front of the user. */
export const FILL: Target = { kind: 'fill', name: 'every field', nth: 0 };

export interface FailedRequest {
  readonly method: string;
  readonly url: string;
  readonly status?: number | undefined;
  readonly errorText?: string | undefined;
}

export interface CutoffIssue {
  readonly kind: 'horizontal-overflow' | 'clipped-control' | 'clipped-text';
  readonly detail: string;
}

export interface DialogState {
  readonly open: boolean;
  readonly count: number;
  readonly label: string;
}

export interface DomSummary {
  readonly visibleTextLength: number;
  readonly domInteractiveCount: number;
  readonly cutoff: readonly CutoffIssue[];
  readonly dialog: DialogState;
}

export interface PressEffect {
  readonly mutated: boolean;
  readonly scrolled: boolean;
  readonly inputChanged: boolean;
  readonly historyChanged: boolean;
}

export interface Shot {
  readonly url: string;
  readonly words: string;
  readonly png: Uint8Array;
  readonly sha: { readonly picture: string; readonly words: string };
  readonly requests: readonly string[];
  readonly failedRequests: readonly FailedRequest[];
  readonly uncaughtErrors: readonly string[];
  readonly consoleErrors: readonly string[];
  readonly errors: readonly string[];
  readonly dom: DomSummary;
  readonly effect?: PressEffect | undefined;
}

export interface Screen {
  readonly width: number;
  readonly height: number;
  readonly mobile: boolean;
  readonly theme?: 'dark' | 'light' | undefined;
  readonly zone?: string | undefined;
  readonly leave?: readonly string[] | undefined;
}

const DEFAULT_FROZEN_NOW_MS = 1_767_225_600_000; // 2026-01-01T00:00:00Z
const DEFAULT_SEED = 0x5eed;
const QUIET_MS = 220;
const STEP_MS = 30_000;
const LOADED_MS = 6_000;
/** A press's own timers up to this delay are waited for, so a failure they throw lands on that press. */
const LATE_MS = 3_000;

const rec = (v: unknown): CdpFields => (isRecord(v) ? v : {});
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const list = (v: unknown): readonly unknown[] => (Array.isArray(v) ? v : []);
const sha20 = (v: string | Uint8Array): string => createHash('sha256').update(v).digest('hex').slice(0, 20);

const FREEZE_CSS = `*, *::before, *::after {
  animation-delay: 0s !important; animation-duration: 0s !important; animation-iteration-count: 1 !important;
  transition: none !important; caret-color: transparent !important; scroll-behavior: auto !important;
}`;

/**
 * The seed of one page load: the same run draws the same numbers, and two loads never do. An app makes its ids from them, and one that
 * saves would refuse the second load's new record as the first one again.
 */
export function loadSeed(seed: number, screen: string, path: string, visit: number): number {
  let h = seed >>> 0;
  for (const c of `${screen} ${path} ${String(visit)}`) h = Math.imul(h ^ c.charCodeAt(0), 16777619) >>> 0;
  return h;
}

/** Deterministic clock, Math.random, and crypto.getRandomValues injected before page scripts run. */
export function determinismInitScript(fixedNowMs = DEFAULT_FROZEN_NOW_MS, seed = DEFAULT_SEED): string {
  return `(() => {
    const FIXED = ${String(Math.trunc(fixedNowMs))};
    const RealDate = Date;
    class FixedDate extends RealDate {
      constructor(...a) { if (a.length === 0) super(FIXED); else super(...a); }
      static now() { return FIXED; }
    }
    globalThis.Date = FixedDate;
    const realSetTimeout = globalThis.setTimeout;
    const realClearTimeout = globalThis.clearTimeout;
    const timers = { armed: false, pending: new Set() };
    Object.defineProperty(globalThis, '__pressTimers', { value: timers, configurable: true });
    globalThis.setTimeout = function (fn, ms, ...rest) {
      if (!timers.armed || typeof fn !== 'function' || (Number(ms) || 0) > ${String(LATE_MS)}) return realSetTimeout.call(globalThis, fn, ms, ...rest);
      const id = realSetTimeout.call(globalThis, function (...a) { timers.pending.delete(id); return fn.apply(this, a); }, ms, ...rest);
      timers.pending.add(id);
      return id;
    };
    globalThis.clearTimeout = function (id) { timers.pending.delete(id); return realClearTimeout.call(globalThis, id); };
    let s = ${String(seed >>> 0)};
    Math.random = () => {
      s = (s + 0x6d2b79f5) >>> 0;
      let t = Math.imul(s ^ (s >>> 15), s | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const at = {};
    if (globalThis.crypto && typeof globalThis.crypto.getRandomValues === 'function') {
      Object.defineProperty(globalThis.crypto, 'getRandomValues', {
        configurable: true,
        value: (into) => {
          const b = new Uint8Array(into.buffer, into.byteOffset, into.byteLength);
          let n = at[b.length] ?? ((b.length + ${String((seed - DEFAULT_SEED) >>> 0)}) >>> 0);
          for (let i = 0; i < b.length; i++) {
            n = (Math.imul(n, 1103515245) + 12345) >>> 0;
            b[i] = n >>> 16;
          }
          at[b.length] = n;
          return into;
        },
      });
    }
    try {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(${JSON.stringify(FREEZE_CSS)});
      document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
    } catch { /* browsers without adoptedStyleSheets fall back cleanly */ }
  })();`;
}

/** Find target by exact kind+name+nth first, then case-insensitive name match. Also serialized into page context. */
export const thingFor = <T extends Target>(all: readonly T[], t: Target): T | undefined => {
  const low = (v: string): string => v.toLowerCase();
  return all.find((f) => f.kind === t.kind && f.name === t.name && f.nth === t.nth)
    ?? all.filter((f) => f.kind === t.kind && low(f.name) === low(t.name))[t.nth];
};

/** Deduplicate GET reads while counting repeated writes. */
export function told(requests: readonly string[]): string[] {
  const times = new Map<string, number>();
  for (const r of requests) times.set(r, (times.get(r) ?? 0) + 1);
  return [...times]
    .map(([r, n]) => (n === 1 || r.startsWith('GET ') ? r : `${r} (${String(n)} times)`))
    .toSorted();
}

/** Every open shadow root and same-origin frame document under `document`, each with a live offset to page coordinates. */
const ROOTS_JS = `(() => {
  const roots = [];
  const walk = (root, off) => {
    roots.push([root, off]);
    for (const host of root.querySelectorAll('*')) {
      if (host.shadowRoot) walk(host.shadowRoot, off);
      if (host.tagName !== 'IFRAME' && host.tagName !== 'FRAME') continue;
      let doc = null;
      try { doc = host.contentDocument; } catch { doc = null; }
      const box = host.getBoundingClientRect();
      if (!doc || !doc.documentElement || box.width < 2 || box.height < 2) continue;
      walk(doc, () => {
        const o = off();
        const b = host.getBoundingClientRect();
        const cs = (host.ownerDocument.defaultView || window).getComputedStyle(host);
        return {
          x: o.x + b.left + host.clientLeft + (parseFloat(cs.paddingLeft) || 0),
          y: o.y + b.top + host.clientTop + (parseFloat(cs.paddingTop) || 0),
        };
      });
    }
  };
  walk(document, () => ({ x: 0, y: 0 }));
  return roots;
})()`;

const FIND_SCRIPT = `(() => {
  const SEL = [
    'button', '[role="button"]', 'a[href]', '[role="tab"]',
    '[role="menuitem"]', '[role="menuitemcheckbox"]', '[role="menuitemradio"]',
    '[role="option"]', '[role="switch"]', '[role="checkbox"]', '[role="radio"]',
    '[role="combobox"]', 'input:not([type="hidden"]):not([type="file"])',
    'textarea', 'select', 'summary',
  ].join(',');
  const kindOf = (el) => el.getAttribute('role') || (el.tagName === 'INPUT' ? 'input:' + el.type : el.tagName.toLowerCase());
  const nameOf = (el) => (
    el.getAttribute('aria-label')
    || (el.labels && el.labels[0] ? el.labels[0].textContent : '')
    || el.getAttribute('placeholder')
    || el.getAttribute('title')
    || el.innerText
    || el.textContent
    || el.getAttribute('href')
    || ''
  ).trim().replace(/\\s+/g, ' ').slice(0, 80);
  const dialogs = [...document.querySelectorAll('[role="dialog"],[role="alertdialog"],dialog[open],[aria-modal="true"]')]
    .filter((d) => {
      const r = d.getBoundingClientRect();
      const cs = getComputedStyle(d);
      return r.width > 2 && r.height > 2 && cs.display !== 'none' && cs.visibility !== 'hidden' && Number(cs.opacity) !== 0;
    });
  const openDialog = dialogs.at(-1);
  const FIELD = /^(input:(?!button|submit|reset|image)|textarea$|select$|combobox$|checkbox$|radio$)/;
  const seen = new Map();
  const out = [];
  for (const [root, off] of ${ROOTS_JS}) {
    for (const el of root.querySelectorAll(SEL)) {
      const r = el.getBoundingClientRect();
      const cs = (el.ownerDocument.defaultView || window).getComputedStyle(el);
      if (r.width < 2 || r.height < 2 || cs.display === 'none' || cs.visibility === 'hidden') continue;
      if (Number(cs.opacity) === 0 || cs.pointerEvents === 'none') continue;
      if (el.disabled || el.getAttribute('aria-disabled') === 'true') continue;
      if (el.closest('[inert],[aria-hidden="true"],[hidden]')) continue;
      const kind = kindOf(el);
      const name = nameOf(el);
      const key = kind + '|' + name;
      const nth = seen.get(key) || 0;
      seen.set(key, nth + 1);
      let group = kind;
      let up = el;
      for (let i = 0; i < 6 && up; i++, up = up.parentElement) {
        group += '>' + up.tagName + '.' + (typeof up.className === 'string' ? up.className : '').slice(0, 40);
      }
      const inDialog = openDialog !== undefined && openDialog.contains(el);
      const front = openDialog === undefined || inDialog;
      // Where a page marks its main area, the rest is the frame; where it does not, its menus, banner and top header are.
      const main = document.querySelector('main,[role="main"]');
      const top = el.closest('header');
      const inBar = el.closest('nav,[role="navigation"],[role="banner"]') !== null || (top !== null && !top.closest('article,section,aside'));
      const frame = !inDialog && (main ? !main.contains(el) : inBar);
      const selected = (${String(isChosen)})(el);
      const at = () => {
        const o = off();
        const b = el.getBoundingClientRect();
        return { x: o.x + b.left + b.width / 2, y: o.y + b.top + b.height / 2 };
      };
      const p = at();
      out.push({
        el,
        at,
        kind,
        name,
        nth,
        group,
        front,
        inDialog,
        frame,
        selected,
        field: front && FIELD.test(kind) && !el.readOnly,
        x: Math.round(p.x),
        y: Math.round(p.y),
      });
    }
  }
  return out;
})()`;

type Box = { parentElement: Box | null; scrollWidth: number; clientWidth: number; getBoundingClientRect(): { left: number; right: number } };

/** Chosen already, so pressing it again rightly changes nothing: the open tab or page, or the pressed half of a choice. Runs in the page. */
export function isChosen(el: { getAttribute(name: string): string | null; parentElement?: { querySelector(selector: string): unknown } | null }): boolean {
  if (el.getAttribute('aria-selected') === 'true' || el.getAttribute('aria-current') === 'page') return true;
  return el.getAttribute('aria-pressed') === 'true' && Boolean(el.parentElement?.querySelector(':scope > [aria-pressed="false"]'));
}

/** Past the edge of the screen but inside a part that scrolls sideways and itself fits the screen: a wide table, not a control cut off. */
export function scrolledTo(element: Box, styleOf: (one: Box) => { overflowX: string }, width: number): boolean {
  for (let one = element.parentElement; one !== null; one = one.parentElement) {
    const x = styleOf(one).overflowX, box = one.getBoundingClientRect();
    if ((x === 'auto' || x === 'scroll') && one.scrollWidth > one.clientWidth + 2 && box.left >= -1 && box.right <= width + 1) return true;
  }
  return false;
}

const DOM_SUMMARY_SCRIPT = `JSON.stringify((() => {
  const vis = (el) => {
    if (el.closest('[aria-hidden="true"],[hidden],[inert]')) return false;
    const cs = getComputedStyle(el);
    return cs.display !== 'none' && cs.visibility !== 'hidden' && Number(cs.opacity) !== 0;
  };
  const labelOf = (el) => (
    el.getAttribute('aria-label') || el.innerText || el.textContent || el.getAttribute('title') || ''
  ).replace(/\\s+/g, ' ').trim().slice(0, 48);
  const iw = window.innerWidth || document.documentElement.clientWidth || 0;
  const sw = document.documentElement.scrollWidth || 0;
  const cutoff = [];
  if (iw > 0 && sw > iw + 2) {
    cutoff.push({ kind: 'horizontal-overflow', detail: 'scrollWidth ' + sw + 'px exceeds viewport ' + iw + 'px' });
  }
  const interSel = 'button,a[href],[role="button"],[role="tab"],[role="menuitem"],input:not([type="hidden"]),select,textarea,summary';
  const allInter = [...document.querySelectorAll(interSel)];
  const domInteractiveCount = ${ROOTS_JS}.reduce((n, [root]) => n + root.querySelectorAll(interSel).length, 0);
  const seenCutoff = new Set();
  const pushCut = (kind, detail) => {
    const key = kind + '|' + detail;
    if (!seenCutoff.has(key) && cutoff.length < 15) {
      seenCutoff.add(key);
      cutoff.push({ kind, detail });
    }
  };
  for (const el of allInter) {
    if (!vis(el)) continue;
    const r = el.getBoundingClientRect();
    if (r.width <= 2 || r.height <= 2) continue;
    const lbl = labelOf(el) || el.tagName.toLowerCase();
    if (iw > 0 && (r.right > iw + 1 || r.left < -1) && !(${String(scrolledTo)})(el, getComputedStyle, iw)) {
      const span = '[' + Math.round(r.left) + '..' + Math.round(r.right) + ' vs ' + iw + ']';
      pushCut('clipped-control', el.tagName.toLowerCase() + ' "' + lbl + '" outside viewport ' + span);
    }
    const cs = getComputedStyle(el);
    const clipX = cs.overflowX === 'hidden' || cs.overflowX === 'clip';
    const clipY = cs.overflowY === 'hidden' || cs.overflowY === 'clip';
    if ((clipX && el.scrollWidth > el.clientWidth + 2) || (clipY && el.scrollHeight > el.clientHeight + 2)) {
      // A named control can crop an entirely decorative background. Never excuse clipped words or unmarked content.
      if (el.hasAttribute('aria-label') && !el.textContent.trim() && el.children.length &&
          [...el.children].every((child) => child.getAttribute('aria-hidden') === 'true')) continue;
      const dims = el.scrollWidth + 'x' + el.scrollHeight + ' in ' + el.clientWidth + 'x' + el.clientHeight;
      pushCut('clipped-control', el.tagName.toLowerCase() + ' "' + lbl + '" clipped (' + dims + ')');
    }
  }
  for (const el of document.querySelectorAll('h1,h2,h3,h4,p,span,label,div,li,td,th')) {
    if (!vis(el)) continue;
    if (el.children.length > 0) continue;
    const txt = (el.innerText || el.textContent || '').trim();
    if (txt.length < 3) continue;
    const r = el.getBoundingClientRect();
    if (r.width <= 2 || r.height <= 2) continue;
    const cs = getComputedStyle(el);
    const clipX = cs.overflowX === 'hidden' || cs.overflowX === 'clip';
    const clipY = cs.overflowY === 'hidden' || cs.overflowY === 'clip';
    if ((clipX && el.scrollWidth > el.clientWidth + 2) || (clipY && el.scrollHeight > el.clientHeight + 2)) {
      const dims = el.scrollWidth + 'x' + el.scrollHeight + ' in ' + el.clientWidth + 'x' + el.clientHeight;
      pushCut('clipped-text', '"' + txt.slice(0, 48) + '" clipped (' + dims + ')');
    }
  }
  const dialogs = [...document.querySelectorAll('[role="dialog"],[role="alertdialog"],dialog[open],[aria-modal="true"]')]
    .filter((d) => {
      if (!vis(d)) return false;
      const r = d.getBoundingClientRect();
      return r.width > 2 && r.height > 2;
    });
  const topDialog = dialogs.at(-1);
  const dialogLabel = topDialog
    ? (topDialog.getAttribute('aria-label')
      || (topDialog.querySelector('h1,h2,h3,[role="heading"]')?.textContent || '')
      || topDialog.id
      || 'dialog').replace(/\\s+/g, ' ').trim().slice(0, 60)
    : '';
  const visibleTextLength = (document.body?.innerText || '').trim().length;
  return {
    visibleTextLength,
    domInteractiveCount,
    cutoff,
    dialog: { open: dialogs.length > 0, count: dialogs.length, label: dialogLabel },
  };
})())`;

// During replay only, the original, fully settled controls give us a concrete destination.
const layout = (controls: readonly Found[]): string => JSON.stringify(controls.map(
  ({ kind, name, nth, x, y, selected }) => [kind, name, nth, x, y, selected],
));

const stillScript = (expected?: readonly Found[]): string => `new Promise((done) => {
  const restored = ${expected?.length ? `() => (${String(layout)})(${FIND_SCRIPT}) === ${JSON.stringify(layout(expected))}` : '() => false'};
  let first = 0, last = 0, quiet = 0, frames = 0, since = 0;
  const changed = ${String(realChange)};
  const o = new MutationObserver((ms) => { if (changed(ms)) { quiet = 0; since = last; } });
  o.observe(document, { subtree: true, childList: true, attributes: true, attributeOldValue: true, characterData: true });
  const frame = (t) => {
    if (frames++ === 0) first = since = t;
    last = t; quiet++;
    if ((quiet === 2 && restored()) || (quiet > 6 && t - since >= ${String(QUIET_MS)}) || (frames > 60 && t - first >= 1200) || t - first >= 6000) {
      o.disconnect();
      done(quiet === 2);
    } else {
      requestAnimationFrame(frame);
    }
  };
  requestAnimationFrame(frame);
})`;

const LOADING_SCRIPT = `[...document.querySelectorAll('.animate-pulse,[aria-busy="true"]')].some((e) => {
  const r = e.getBoundingClientRect();
  return r.width > 24 && r.height > 0 && r.top < innerHeight && r.bottom > 0;
})`;

type Change = {
  type: string; target: { nodeName: string; getAttribute?(name: string): string | null }; attributeName?: string | null; oldValue?: string | null;
  addedNodes: Iterable<{ nodeName: string }>; removedNodes: { length: number };
};

/**
 * Whether these page changes can be the press doing something. A page changes by itself too: a part arriving late adds `<link>` tags
 * to the head, and a redraw writes an attribute back to the value it already had. Neither counts.
 */
export function realChange(changes: Iterable<Change>): boolean {
  const was = new Map<Change['target'], Map<string, string | null>>();
  for (const m of changes) {
    if (m.type === 'attributes') {
      const names = was.get(m.target) ?? new Map<string, string | null>();
      if (!names.has(m.attributeName ?? '')) was.set(m.target, names.set(m.attributeName ?? '', m.oldValue ?? null));
      continue;
    }
    const arriving = m.type === 'childList' && m.target.nodeName === 'HEAD' && m.removedNodes.length === 0;
    if (!arriving || [...m.addedNodes].some((n) => n.nodeName !== 'LINK')) return true;
  }
  return [...was].some(([element, names]) => [...names].some(([name, old]) => element.getAttribute?.(name) !== old));
}

export const ARM_EFFECT_SCRIPT = `(() => {
  if (window.__pressObs) { try { window.__pressObs.disconnect(); } catch {} }
  const state = {
    mutated: false,
    inputChanged: false,
    historyChanged: false,
    startScrollX: window.scrollX,
    startScrollY: window.scrollY,
    startHref: location.href,
  };
  window.__pressState = state;
  const realChange = ${String(realChange)};
  const obs = new MutationObserver((changes) => { if (realChange(changes)) state.mutated = true; });
  const markInput = () => { if (window.__pressState) window.__pressState.inputChanged = true; };
  const listened = window.__pressListened || (window.__pressListened = new WeakSet());
  for (const [root] of ${ROOTS_JS}) {
    obs.observe(root, { subtree: true, childList: true, attributes: true, attributeOldValue: true, characterData: true });
    if (!listened.has(root)) {
      listened.add(root);
      root.addEventListener('input', markInput, true);
      root.addEventListener('change', markInput, true);
    }
  }
  window.__pressObs = obs;
  const markHist = () => { if (window.__pressState) window.__pressState.historyChanged = true; };
  if (!window.__pressListenersArmed) {
    window.__pressListenersArmed = true;
    window.addEventListener('hashchange', markHist);
    window.addEventListener('popstate', markHist);
  }
  if (window.__pressTimers) {
    window.__pressTimers.pending.clear();
    window.__pressTimers.armed = true;
  }
  return true;
})()`;

/**
 * Stop tracking new timers and wait (bounded) for the ones the press scheduled; true when any were pending. The wait is in real time on
 * purpose. CDP virtual time (`Emulation.setVirtualTimePolicy`) cannot be given back: once its budget is spent the tab's timers stay stopped
 * through a detach and through every later navigation, and a page with a live event stream freezes at once.
 */
const LATE_SCRIPT = `new Promise((done) => {
  const t = window.__pressTimers;
  if (!t) { done(false); return; }
  t.armed = false;
  if (t.pending.size === 0) { done(false); return; }
  const until = performance.now() + ${String(LATE_MS + 200)};
  const tick = () => {
    if (t.pending.size === 0 || performance.now() >= until) done(true);
    else setTimeout(tick, 25);
  };
  tick();
})`;

const READ_EFFECT_SCRIPT = `JSON.stringify((() => {
  if (window.__pressObs) { try { window.__pressObs.disconnect(); } catch {} window.__pressObs = null; }
  if (window.__pressTimers) window.__pressTimers.armed = false;
  const s = window.__pressState || { mutated: false, inputChanged: false, historyChanged: false, startScrollX: 0, startScrollY: 0, startHref: '' };
  return {
    mutated: Boolean(s.mutated),
    scrolled: Math.abs(window.scrollX - s.startScrollX) > 2 || Math.abs(window.scrollY - s.startScrollY) > 2,
    inputChanged: Boolean(s.inputChanged),
    historyChanged: Boolean(s.historyChanged) || location.href !== s.startHref,
  };
})())`;

const EXAMPLE_URL = 'https://example.com';
const TYPED_VALUES: Readonly<Record<string, string>> = {
  'input:number': '12',
  'input:date': '2026-12-01',
  'input:time': '10:30',
  'input:datetime-local': '2026-12-01T10:30',
  'input:month': '2026-12',
  'input:week': '2026-W49',
  'input:color': '#336699',
  'input:range': '12',
  'input:password': 'SamplePass-1234',
  'input:email': 'user@example.invalid',
  'input:tel': '0123456',
  'input:url': EXAMPLE_URL,
};

// A text field may request a URL keyboard without using type=url.
const sampleText = (kind: string, mode: unknown): string => {
  if (mode === 'url') return EXAMPLE_URL;
  if (mode === 'decimal' || mode === 'numeric') return '12';
  return TYPED_VALUES[kind] ?? 'Sample 1';
};

const PRESSED_INPUTS = new Set(['input:checkbox', 'input:radio', 'input:button', 'input:submit', 'input:range', 'input:color']);
const SET_INPUT_RE = /^(input:(date|time|datetime-local|month|week|color|range)|select)$/;
const TRACKED_REQUEST_TYPES = new Set(['XHR', 'Fetch', 'WebSocket', 'EventSource', 'Ping', 'Document']);

/** Tracks in-flight browser network requests without fixed sleeps, ignoring long-lived SSE/WebSocket streams. */
export class NetIdle {
  readonly #inflight = new Set<string>();
  #waiters: (() => void)[] = [];

  constructor(page: Pick<CdpPage, 'on'>, offs: (() => void)[]) {
    const done = (p: CdpFields): void => {
      this.#inflight.delete(str(p['requestId']));
      if (this.#inflight.size === 0) {
        const current = this.#waiters;
        this.#waiters = [];
        for (const wake of current) wake();
      }
    };
    offs.push(
      page.on('Network.requestWillBeSent', (p) => {
        const type = str(p['type']);
        const reqUrl = str(rec(p['request'])['url']);
        const isWorker = type === 'Script' && /worker[^/?]*\.m?js/.test(reqUrl);
        if (type !== 'EventSource' && type !== 'WebSocket' && !isWorker) {
          this.#inflight.add(str(p['requestId']));
        }
      }),
      page.on('Network.responseReceived', (p) => {
        // Headers alone cannot settle a data request. A live event stream has no final body.
        if ((p['type'] !== 'Fetch' && p['type'] !== 'XHR') || rec(p['response'])['mimeType'] === 'text/event-stream') done(p);
      }),
      page.on('Network.loadingFinished', done),
      page.on('Network.loadingFailed', done),
    );
  }

  forget(): void {
    this.#inflight.clear();
  }

  get empty(): boolean { return this.#inflight.size === 0; }

  idle(timeoutMs: number): Promise<boolean> {
    if (this.#inflight.size === 0) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const wake = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(true);
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        this.#waiters = this.#waiters.filter((w) => w !== wake);
        resolve(false);
      }, timeoutMs);
      this.#waiters.push(wake);
    });
  }
}

const scalar = (v: unknown): string => (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' ? String(v) : '');

function extractConsoleError(params: CdpFields): string {
  const args = list(params['args']).map((a) => {
    const r = rec(a);
    return str(r['description']) || scalar(r['value']);
  }).filter(Boolean);
  return args.join(' ').trim() || 'console.error';
}

function extractExceptionText(params: CdpFields): string {
  const details = rec(params['exceptionDetails']);
  const exc = rec(details['exception']);
  return str(exc['description']) || str(details['text']) || 'Uncaught exception';
}

function parseDomSummary(raw: string): DomSummary {
  const parsed = parseJson(raw);
  const o = rec(parsed);
  const cutoff: CutoffIssue[] = [];
  for (const item of list(o['cutoff'])) {
    const r = rec(item);
    const kind = str(r['kind']);
    const detail = str(r['detail']);
    if ((kind === 'horizontal-overflow' || kind === 'clipped-control' || kind === 'clipped-text') && detail !== '') {
      cutoff.push({ kind, detail });
    }
  }
  const d = rec(o['dialog']);
  return {
    visibleTextLength: num(o['visibleTextLength']),
    domInteractiveCount: num(o['domInteractiveCount']),
    cutoff,
    dialog: {
      open: d['open'] === true,
      count: num(d['count']),
      label: str(d['label']),
    },
  };
}

function parsePressEffect(raw: string): PressEffect {
  const o = rec(parseJson(raw));
  return {
    mutated: o['mutated'] === true,
    scrolled: o['scrolled'] === true,
    inputChanged: o['inputChanged'] === true,
    historyChanged: o['historyChanged'] === true,
  };
}

function formatRequestPath(rawUrl: string): string {
  if (!URL.canParse(rawUrl)) return rawUrl;
  const u = new URL(rawUrl);
  return `${u.pathname}${u.search}`;
}

export interface PressPageOptions {
  readonly fixedNowMs?: number | undefined;
  readonly seed?: number | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
}

/** One isolated Chromium tab backed by Bedrock's `chrome.ts` that resets state cleanly between presses. */
export class PressPage {
  readonly #page: CdpPage;
  readonly #origin: string;
  readonly #net: NetIdle;
  readonly #offs: (() => void)[] = [];
  readonly #leave: readonly string[];
  readonly #env: NodeJS.ProcessEnv | undefined;
  readonly #reqMeta = new Map<string, { readonly method: string; readonly url: string }>();

  #lastReply = Number.NEGATIVE_INFINITY;
  readonly #visits = new Map<string, number>();
  #seeding = { now: DEFAULT_FROZEN_NOW_MS, seed: DEFAULT_SEED, screen: '', script: '' };
  #requests: string[] = [];
  #failedRequests: FailedRequest[] = [];
  #uncaughtErrors: string[] = [];
  #consoleErrors: string[] = [];
  #lastEffect: PressEffect | undefined;

  private constructor(page: CdpPage, origin: string, leave: readonly string[], env: NodeJS.ProcessEnv | undefined) {
    this.#page = page;
    this.#origin = origin;
    this.#leave = leave;
    this.#env = env;
    this.#net = new NetIdle(page, this.#offs);
  }

  static async open(browser: Browser, origin: string, screen: Screen, opts: PressPageOptions = {}): Promise<PressPage> {
    const parsedOrigin = assertLoopbackOrigin(origin, opts.env);
    if (browser.newCdpPage === undefined) {
      throw new Error('press: browser does not expose newCdpPage (use openChrome from packages/ui-verify/chrome.ts)');
    }
    const cdpPage = await browser.newCdpPage({
      width: screen.width,
      height: screen.height,
      mobile: screen.mobile,
    });
    const instance = new PressPage(cdpPage, parsedOrigin.origin, screen.leave ?? [], opts.env);
    await instance.#init(screen, opts);
    return instance;
  }

  async #init(screen: Screen, opts: PressPageOptions): Promise<void> {
    const p = this.#page;
    await p.send('Runtime.enable');
    await p.send('Network.enable');
    await p.send('Emulation.setEmulatedMedia', {
      features: [
        { name: 'prefers-color-scheme', value: screen.theme ?? 'light' },
        { name: 'prefers-reduced-motion', value: 'reduce' },
      ],
    });
    await p.send('Emulation.setTimezoneOverride', { timezoneId: screen.zone ?? 'UTC' }).catch(() => {
      // Some headless shell builds omit ICU timezone override support; UTC default remains active.
      return {};
    });
    const size = `${String(screen.width)}x${String(screen.height)}`;
    this.#seeding = { now: opts.fixedNowMs ?? DEFAULT_FROZEN_NOW_MS, seed: opts.seed ?? DEFAULT_SEED, screen: size, script: '' };
    await p.send('Fetch.enable', { patterns: [{ urlPattern: '*' }] });

    this.#offs.push(
      p.on('Runtime.exceptionThrown', (ev) => {
        this.#uncaughtErrors.push(extractExceptionText(ev));
      }),
      p.on('Runtime.consoleAPICalled', (ev) => {
        if (str(ev['type']) === 'error') {
          this.#consoleErrors.push(extractConsoleError(ev));
        }
      }),
      p.on('Network.requestWillBeSent', (ev) => {
        const reqId = str(ev['requestId']);
        const req = rec(ev['request']);
        const method = str(req['method']) || 'GET';
        const url = str(req['url']);
        if (reqId !== '') this.#reqMeta.set(reqId, { method, url });
        const type = str(ev['type']);
        if (TRACKED_REQUEST_TYPES.has(type) && url !== '' && !url.startsWith('about:')) {
          this.#requests.push(`${method} ${formatRequestPath(url)}`);
        }
      }),
      p.on('Network.responseReceived', (ev) => {
        if (['XHR', 'Fetch', 'Document'].includes(str(ev['type']))) this.#lastReply = performance.now();
        const reqId = str(ev['requestId']);
        const resp = rec(ev['response']);
        const status = num(resp['status']);
        const url = str(resp['url']);
        if (status >= 400) {
          const meta = this.#reqMeta.get(reqId);
          this.#failedRequests.push({
            method: meta?.method ?? 'GET',
            url: formatRequestPath(url || meta?.url || ''),
            status,
          });
        }
      }),
      p.on('Network.loadingFailed', (ev) => {
        if (ev['canceled'] === true) return;
        const reqId = str(ev['requestId']);
        const errorText = str(ev['errorText']) || 'loadingFailed';
        const meta = this.#reqMeta.get(reqId);
        if (meta === undefined || meta.url.startsWith('about:')) return;
        this.#failedRequests.push({
          method: meta.method,
          url: formatRequestPath(meta.url),
          errorText,
        });
      }),
      p.on('Page.javascriptDialogOpening', (ev) => {
        this.#requests.push(`dialog: ${str(ev['message'])}`);
        p.say('Page.handleJavaScriptDialog', { accept: true });
      }),
      p.on('Fetch.requestPaused', (ev) => {
        const requestId = str(ev['requestId']);
        const reqUrl = str(rec(ev['request'])['url']);
        if (isLoopbackRequestUrl(reqUrl, this.#env)) {
          p.say('Fetch.continueRequest', { requestId });
          return;
        }
        p.say('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' });
      }),
    );
  }

  async #eval(expression: string, awaitPromise = true, allowNav = false): Promise<unknown> {
    let res: CdpFields;
    try {
      res = await this.#page.send('Runtime.evaluate', {
        expression,
        returnByValue: true,
        awaitPromise,
      });
    } catch (e) {
      if (allowNav && e instanceof Error && /context|navigated|destroyed/i.test(e.message)) {
        return undefined;
      }
      throw e;
    }
    if (res['exceptionDetails'] !== undefined) {
      const text = str(rec(res['exceptionDetails'])['text']) || 'evaluation error';
      if (allowNav && /context|navigated|destroyed/i.test(text)) return undefined;
      throw new Error(`press: page eval failed: ${text}`);
    }
    return rec(res['result'])['value'];
  }

  async #settle(expected?: readonly Found[]): Promise<void> {
    const started = Date.now();
    do {
      for (let i = 0; i < 4; i++) {
        const restored = await this.#eval(stillScript(expected), true, true);
        // A finished asset load needs no second quiet window. Still wait for pending requests and observe the render after data arrives.
        if (this.#net.empty && (restored === true || performance.now() - this.#lastReply >= QUIET_MS)) break;
        await this.#net.idle(3_000);
      }
    } while (await this.#eval(LOADING_SCRIPT, false, true) === true && Date.now() - started < LOADED_MS);
  }

  /** Settle after a press, then wait for the timers the press itself scheduled and settle again if there were any. */
  async #settlePress(expected?: readonly Found[]): Promise<void> {
    await this.#settle(expected);
    if (await this.#eval(LATE_SCRIPT, true, true) === true) await this.#settle();
  }

  #clearStepState(): void {
    this.#requests = [];
    this.#failedRequests = [];
    this.#uncaughtErrors = [];
    this.#consoleErrors = [];
    this.#lastEffect = undefined;
  }

  /** Reset storage and navigate cleanly to `path` so every press starts from a reproducible baseline. */
  /** Puts this load's clock and seed into the page, in place of the last one's. */
  async #seed(path: string): Promise<void> {
    const { now, seed, screen, script } = this.#seeding, visit = this.#visits.get(path) ?? 0;
    this.#visits.set(path, visit + 1);
    // After a stall the browser may have dropped the script itself: gone is what was wanted, and the pages after must still load.
    if (script !== '') await this.#page.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: script }).catch(() => ({}));
    const added = await this.#page.send('Page.addScriptToEvaluateOnNewDocument', { source: determinismInitScript(now, loadSeed(seed, screen, path, visit)) });
    this.#seeding.script = str(added['identifier']);
  }

  async go(path: string, expected?: readonly Found[]): Promise<void> {
    await this.#seed(path);
    await this.#eval('(() => { try { localStorage.clear(); sessionStorage.clear(); } catch {} return true; })()', false)
      .catch(() => false);
    await this.#page.send('Storage.clearDataForOrigin', {
      origin: this.#origin,
      storageTypes: 'local_storage,indexeddb,cache_storage,service_workers',
    }).catch(() => ({}));
    await this.#page.send('Page.navigate', { url: 'about:blank' });
    await this.#page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 0, y: 0 });
    this.#reqMeta.clear();
    this.#net.forget();
    this.#clearStepState();

    const targetUrl = new URL(path, this.#origin).toString();
    assertLoopbackOrigin(targetUrl, this.#env);
    const loadedIds = new Set<string>();
    let targetLoaderId = '';
    let finishLoad: (() => void) | null = null;
    const offLife = this.#page.on('Page.lifecycleEvent', (ev) => {
      if (str(ev['name']) === 'load') {
        const lid = str(ev['loaderId']);
        if (lid !== '') loadedIds.add(lid);
        if (targetLoaderId !== '' && loadedIds.has(targetLoaderId)) finishLoad?.();
      }
    });
    try {
      const nav = await this.#page.send('Page.navigate', { url: targetUrl });
      const navErr = str(nav['errorText']);
      if (navErr !== '') {
        throw new Error(`press: navigation to ${path} failed: ${navErr}`);
      }
      targetLoaderId = str(nav['loaderId']);
      if (targetLoaderId !== '' && !loadedIds.has(targetLoaderId)) {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => {
            finishLoad = null;
            reject(new Error(`press: ${path} did not finish loading in ${String(STEP_MS)} ms`));
          }, STEP_MS);
          finishLoad = () => {
            clearTimeout(timer);
            finishLoad = null;
            resolve();
          };
          if (loadedIds.has(targetLoaderId)) finishLoad();
        });
      }
    } finally {
      offLife();
    }
    await this.#settle(expected);
  }

  /** Return all visible, enabled interactive controls currently on screen in reading order. */
  async found(): Promise<readonly Found[]> {
    const raw = str(await this.#eval(`JSON.stringify(${FIND_SCRIPT}.map(({ el, at, ...rest }) => rest))`, false)) || '[]';
    const parsed = parseJson(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.map((item) => {
      const r = rec(item);
      return {
        kind: str(r['kind']),
        name: str(r['name']),
        nth: num(r['nth']),
        group: str(r['group']),
        x: num(r['x']),
        y: num(r['y']),
        front: r['front'] === true,
        field: r['field'] === true,
        inDialog: r['inDialog'] === true,
        frame: r['frame'] === true,
        selected: r['selected'] === true,
      };
    });
  }

  async #click(x: number, y: number): Promise<void> {
    const point = { x, y, button: 'left', clickCount: 1 };
    await this.#page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
    await this.#page.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...point });
    await this.#page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point });
  }

  async #pressKey(name: string): Promise<void> {
    const vk = name === 'Escape' ? 27 : name === 'ArrowUp' ? 38 : 0;
    await this.#page.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: name, code: name, windowsVirtualKeyCode: vk });
    await this.#page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: name, code: name, windowsVirtualKeyCode: vk });
  }

  async #fillVisibleFields(): Promise<boolean> {
    this.#clearStepState();
    await this.#eval(ARM_EFFECT_SCRIPT, false);
    await this.#eval('window.__press_did = undefined; true', false);
    const done = new Set<string>(this.#leave);
    let filled = 0;
    for (; filled < 60; filled++) {
      const expr = `(() => {
        const done = new Set(${JSON.stringify([...done])});
        const did = window.__press_did ??= new WeakSet();
        const hit = ${FIND_SCRIPT}.find((f) => f.field && !did.has(f.el) && !done.has(f.kind + '|' + f.name + '|' + f.nth) && !done.has(f.kind + '|' + f.name));
        if (!hit) return '';
        const { el, kind, name, nth } = hit;
        did.add(el);
        el.scrollIntoView({ block: 'center', inline: 'nearest' });
        const p = hit.at();
        const value = ${JSON.stringify(TYPED_VALUES)}[kind];
        if (${String(SET_INPUT_RE)}.test(kind)) {
          const next = kind !== 'select' ? value : ([...el.options].find((o) => !o.selected && !o.disabled && o.value !== '') || {}).value;
          if (next !== undefined) {
            const proto = kind === 'select' ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
            const desc = Object.getOwnPropertyDescriptor(proto, 'value');
            if (desc && desc.set) desc.set.call(el, next);
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
          }
        }
        return JSON.stringify({
          kind, name, nth,
          x: p.x,
          y: p.y,
          on: el.checked === true || el.getAttribute('aria-checked') === 'true',
          mode: el.inputMode,
        });
      })()`;
      const raw = str(await this.#eval(expr, false));
      if (raw === '') break;
      const f = rec(parseJson(raw));
      const kind = str(f['kind']);
      done.add(`${kind}|${str(f['name'])}|${String(num(f['nth']))}`);
      if (!SET_INPUT_RE.test(kind) && !(f['on'] === true && /checkbox|radio/.test(kind))) {
        await this.#click(num(f['x']), num(f['y']));
        if ((kind.startsWith('input:') && !PRESSED_INPUTS.has(kind)) || kind === 'textarea') {
          await this.#eval('(() => { const e = document.activeElement; if (e && e.select) e.select(); return true; })()', false);
          await this.#page.send('Input.insertText', { text: sampleText(kind, f['mode']) });
        }
      }
      await this.#eval('new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done(true))))', true);
    }
    await this.#settlePress();
    const effectRaw = str(await this.#eval(READ_EFFECT_SCRIPT, false)) || '{}';
    this.#lastEffect = parsePressEffect(effectRaw);
    return filled > 0;
  }

  /** Press a control with real mouse/keyboard input and wait for the page to settle. Returns false if absent. */
  async press(t: Target, expected?: readonly Found[]): Promise<boolean> {
    if (t.kind === FILL.kind) return this.#fillVisibleFields();
    if (t.kind === 'key') {
      this.#clearStepState();
      await this.#eval(ARM_EFFECT_SCRIPT, false);
      await this.#pressKey(t.name);
      await this.#settlePress();
      const effectRaw = str(await this.#eval(READ_EFFECT_SCRIPT, false)) || '{}';
      this.#lastEffect = parsePressEffect(effectRaw);
      return true;
    }

    // A control under another element (a fixed bar, a banner) would hand the click to that element: refuse rather than
    // press the wrong thing, so the step is reported NOT MEASURED instead of passing on someone else's effect.
    const locateExpr = `(() => {
      const hit = (${thingFor.toString()})(${FIND_SCRIPT}, ${JSON.stringify(t)});
      if (!hit) return '';
      const el = hit.el;
      const onTop = () => {
        const b = el.getBoundingClientRect();
        const root = el.getRootNode();
        const from = typeof root.elementFromPoint === 'function' ? root : el.ownerDocument;
        const top = from.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
        if (top === null || top === el || el.contains(top)) return true;
        const label = typeof top.closest === 'function' ? top.closest('label') : null;
        return label !== null && (label.control === el || [...(el.labels || [])].includes(label));
      };
      el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      if (!onTop()) el.scrollIntoView({ block: 'center', inline: 'center' });
      if (!onTop()) return '';
      // An editable input can expose an ARIA role instead of its native kind. Exercise it even when autofocus already ran.
      const typeHere = hit.kind === 'combobox' && el.tagName === 'INPUT' && !el.readOnly && /^(text|search)$/.test(el.type);
      return JSON.stringify({ ...hit.at(), typeHere, mode: el.inputMode });
    })()`;

    if (t.kind === 'option' && str(await this.#eval(locateExpr, false)) !== '') {
      await this.#eval(stillScript(), true);
    }
    const raw = str(await this.#eval(locateExpr, false));
    if (raw === '') return false;
    const at = rec(parseJson(raw));

    this.#clearStepState();
    await this.#eval(ARM_EFFECT_SCRIPT, false);
    await this.#click(num(at['x']), num(at['y']));
    if (t.kind === 'input:time') {
      // Chrome edits the focused segment of a time field with keys. It ignores insertText on the whole field.
      await this.#pressKey('ArrowUp');
    } else if (at['typeHere'] === true || (t.kind.startsWith('input:') && !PRESSED_INPUTS.has(t.kind)) || t.kind === 'textarea') {
      await this.#page.send('Input.insertText', { text: sampleText(t.kind, at['mode']) });
    }
    await this.#settlePress(expected);
    const effectVal = await this.#eval(READ_EFFECT_SCRIPT, false, true);
    this.#lastEffect = effectVal === undefined
      ? { mutated: true, scrolled: false, inputChanged: false, historyChanged: true }
      : parsePressEffect(str(effectVal) || '{}');
    return true;
  }

  /** Capture current URL, accessibility words, PNG screenshot, DOM summary, and step errors/requests. */
  async shot(): Promise<Shot> {
    await this.#eval(
      'Promise.race([document.fonts ? document.fonts.ready : Promise.resolve(), new Promise((done) => { setTimeout(done, 3000); })]).then(() => true)',
      true,
    );
    const where = str(await this.#eval('location.pathname + location.search + location.hash', false)) || '/';
    const axTree = await this.#page.send('Accessibility.getFullAXTree');
    const words = pageWords(list(axTree['nodes']));
    const domRaw = str(await this.#eval(DOM_SUMMARY_SCRIPT, false)) || '{}';
    const dom = parseDomSummary(domRaw);
    const cap = await this.#page.send('Page.captureScreenshot', {
      format: 'png',
      fromSurface: true,
      optimizeForSpeed: true,
    });
    const png = Uint8Array.from(Buffer.from(str(cap['data']), 'base64'));
    const uncaughtErrors = [...new Set(this.#uncaughtErrors)].toSorted();
    const consoleErrors = [...new Set(this.#consoleErrors)].toSorted();
    const failedRequests = [...this.#failedRequests];
    const errors = [...new Set([...uncaughtErrors, ...consoleErrors])].toSorted();
    return {
      url: where,
      words,
      png,
      sha: { picture: sha20(png), words: sha20(words) },
      requests: told(this.#requests),
      failedRequests,
      uncaughtErrors,
      consoleErrors,
      errors,
      dom,
      ...(this.#lastEffect === undefined ? {} : { effect: this.#lastEffect }),
    };
  }

  async close(): Promise<void> {
    for (const off of this.#offs) off();
    this.#offs.length = 0;
    await this.#page.close();
  }
}
