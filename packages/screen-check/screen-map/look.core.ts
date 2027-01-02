// What a person sees at once and a passing test does not: words drawn over words, words past the edge, a pop-up off to one side
// or nearly empty, a page with nothing on it. LOOK runs in the page and only measures; lookFaults judges the numbers, here.
// Not covered: colour contrast. Over glass, pictures and gradients it can only be judged from a picture of the page.
import { field, isRecord } from '../../contract/contract.api.ts';

export interface Box { readonly x: number; readonly y: number; readonly w: number; readonly h: number }
export interface Words extends Box { readonly text: string }
export interface Popup extends Box { readonly name: string; readonly inside: readonly Box[] }
export interface Look { readonly width: number; readonly height: number; readonly words: readonly Words[]; readonly popups: readonly Popup[] }

export type LookKind = 'blank' | 'words-on-words' | 'cut-off' | 'off-centre' | 'mostly-empty';
export interface Fault<K extends string = LookKind> { readonly kind: K; readonly line: string }

/** Runs in the page and changes nothing there. Words that are hidden, see-through or cut off by a scrolling parent are not drawn, so not counted. */
export const LOOK = `(() => {
  const box = (r) => ({ x: r.left, y: r.top, w: r.width, h: r.height });
  const shown = (e) => { for (let n = e; n && n.nodeType === 1; n = n.parentElement) { const c = getComputedStyle(n);
    if (c.display === 'none' || c.visibility !== 'visible' || Number(c.opacity) < 0.1) return false; } return true; };
  const clipped = (e, r) => { const x = r.left + r.width / 2, y = r.top + r.height / 2;
    for (let n = e; n && n !== document.body; n = n.parentElement) { const c = getComputedStyle(n); if (c.overflow === 'visible') continue;
      const b = n.getBoundingClientRect(); if (x < b.left || x > b.right || y < b.top || y > b.bottom ||
        b.width <= 1 || b.height <= 1) return true; } return false; };
  const topmost = (e, r) => { const at = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return !at || at === e || e.contains(at) || at.contains(e); };
  const read = (root) => { const out = [], walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let n = walk.nextNode(); n; n = walk.nextNode()) { const text = n.data.trim(), e = n.parentElement;
      if (!text || !e || /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE|OPTION)$/.test(e.tagName) || !shown(e)) continue;
      const range = document.createRange(); range.selectNodeContents(n);
      for (const r of range.getClientRects()) if (r.width > 1 && r.height > 1 && !clipped(e, r))
        out.push({ ...box(r), text: text.slice(0, 80), node: e, rect: r }); }
    return out; };
  const popups = [...document.querySelectorAll('dialog[open],[role="dialog"],[role="alertdialog"],[aria-modal="true"]')].filter(shown);
  const outer = popups.filter((e) => !popups.some((o) => o !== e && o.contains(e)));
  // Behind an open pop-up the page is covered on purpose: only words nothing else hides can stand on others.
  const words = read(document.body || document.documentElement).filter((w) => outer.length === 0 || topmost(w.node, w.rect));
  return { width: innerWidth, height: innerHeight, words: words.map(({ node, rect, ...w }) => w),
    popups: outer.map((e) => ({ ...box(e.getBoundingClientRect()),
      name: (e.getAttribute('aria-label') || e.textContent || '').trim().replace(/\\s+/g, ' ').slice(0, 40),
      inside: [...read(e).map((w) => box(w.rect)),
        ...[...e.querySelectorAll('img,svg,canvas,video,input,button,select,textarea')].filter(shown).map((k) => box(k.getBoundingClientRect()))] })) };
})()`;

const box = (v: unknown): Box | null => {
  const [x, y, w, h] = ['x', 'y', 'w', 'h'].map((k) => field(v, k));
  return typeof x === 'number' && typeof y === 'number' && typeof w === 'number' && typeof h === 'number' && w >= 0 && h >= 0 ? { x, y, w, h } : null;
};
const list = (v: unknown): readonly unknown[] => (Array.isArray(v) ? v : []);
const said = (v: unknown): string => (typeof v === 'string' ? v : '');

/** What LOOK gave back, or null when the page was not there to be measured. */
export function parseLook(raw: unknown): Look | null {
  const width = field(raw, 'width'), height = field(raw, 'height');
  if (!isRecord(raw) || typeof width !== 'number' || typeof height !== 'number' || width <= 0 || height <= 0) return null;
  return {
    width, height,
    words: list(raw['words']).flatMap((w) => { const b = box(w); return b === null ? [] : [{ ...b, text: said(field(w, 'text')) }]; }),
    popups: list(raw['popups']).flatMap((p) => {
      const b = box(p);
      return b === null ? [] : [{ ...b, name: said(field(p, 'name')), inside: list(field(p, 'inside')).flatMap((i) => box(i) ?? []) }];
    }),
  };
}

const short = (s: string): string => (s.length > 40 ? `${s.slice(0, 39)}…` : s);
const shared = (a: number, along: number, b: number, bLong: number): number => Math.max(0, Math.min(a + along, b + bLong) - Math.max(a, b));

function wordsOnWords(words: readonly Words[]): Fault[] {
  return words.flatMap((a, i) => words.slice(i + 1).flatMap((b): Fault[] => {
    const wide = shared(a.x, a.w, b.x, b.w) / Math.min(a.w, b.w), tall = shared(a.y, a.h, b.y, b.h) / Math.min(a.h, b.h);
    // Two lines of one paragraph touch by a pixel or two; half a line of overlap is a pile.
    return wide > 0.2 && tall > 0.5 ? [{ kind: 'words-on-words', line: `"${short(a.text)}" and "${short(b.text)}" are drawn in one place` }] : [];
  }));
}

/** How far off its middle a pop-up may sit, in CSS pixels. One that stands on an edge is a sheet or a side panel, and is meant to. */
const OFF = 6;
/** Under this height a pop-up is a line and a button; it has no room to look empty. */
const SMALL = 160;
function popupFaults(p: Popup, width: number, height: number): Fault[] {
  const sideways = Math.round(p.x + p.w / 2 - width / 2), updown = Math.round(p.y + p.h / 2 - height / 2);
  const onEdge = p.x <= OFF || p.x + p.w >= width - OFF, sheet = p.y <= OFF || p.y + p.h >= height - OFF;
  const wide = p.w >= width - 2 * OFF;
  const out: Fault[] = [];
  if (Math.abs(sideways) > OFF && (!onEdge || wide))
    out.push({ kind: 'off-centre', line: `"${short(p.name)}" sits ${sideways} px off the middle, side to side` });
  if (Math.abs(updown) > OFF && !sheet && !onEdge) out.push({ kind: 'off-centre', line: `"${short(p.name)}" sits ${updown} px off the middle, up and down` });
  const rows = p.inside.map((b) => [Math.max(b.y, p.y), Math.min(b.y + b.h, p.y + p.h)] as const).filter(([a, b]) => b > a).toSorted((a, b) => a[0] - b[0]);
  let at = p.y, empty = 0;
  for (const [from, to] of [...rows, [p.y + p.h, p.y + p.h] as const]) { empty += Math.max(0, from - at); at = Math.max(at, to); }
  if (p.h >= SMALL && empty / p.h > 0.5)
    out.push({ kind: 'mostly-empty', line: `"${short(p.name)}": ${Math.round((100 * empty) / p.h)}% of its height has nothing in it` });
  return out;
}

export function lookFaults(look: Look): Fault[] {
  if (look.words.length === 0) return [{ kind: 'blank', line: 'there is not one word to read' }];
  const cut = look.words.filter((w) => w.x < -1 || w.x + w.w > look.width + 1)
    .map((w): Fault => ({ kind: 'cut-off', line: `"${short(w.text)}" runs past the side of the screen` }));
  return [...cut, ...wordsOnWords(look.words), ...look.popups.flatMap((p) => popupFaults(p, look.width, look.height))];
}
