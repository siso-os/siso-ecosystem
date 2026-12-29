// The screen rules: what must be true of any rendered page, whatever the app. The probe measures inside the page,
// the judge decides. A page on which nothing was seen is not measured by the caller, never a pass.
import { isRecord } from '../contract/contract.api.ts';
import { auditHtmlLayerOrder, auditViewportLayout, wcagContrastRatio, type RgbaImage } from '../ui-verify/index.ts';
import { checkA11y, type A11yRule } from './a11y-check.ts';

export type ScreenRule =
  | 'contrast' | 'overflow' | 'off-screen' | 'tap-target' | 'input-zoom'
  | 'broken-image' | 'covered' | 'css-layer' | 'console' | 'blank'
  | A11yRule;
export interface ScreenFinding {
  readonly rule: ScreenRule; readonly viewport: string; readonly route: string; readonly selector: string; readonly detail: string;
  /** How bad, so a known finding that grows counts as new. */ readonly amount: number;
}
interface TextSample {
  readonly selector: string; readonly fg: readonly number[]; readonly large: boolean;
  /** Effective opacity (ancestor opacities * text alpha) in (0, 1]; absent means 1. */
  readonly alpha?: number;
  /** Where the words are in the window. */ readonly at: readonly number[];
  /** Read from the pixels behind them; absent until then. */ readonly bg?: readonly number[];
}
interface Box { readonly selector: string; readonly left: number; readonly right: number; readonly width: number; readonly height: number }
export interface InputFont { readonly selector: string; readonly fontSize: number }
export interface ScreenProbe {
  readonly clientWidth: number; readonly viewWidth: number; readonly scrollWidth: number; readonly seen: number; readonly textLength: number;
  readonly landmarks: readonly string[]; readonly html: string; readonly texts: readonly TextSample[];
  readonly boxes: readonly Box[]; readonly taps: readonly Box[]; readonly broken: readonly string[];
  readonly covered: readonly { readonly selector: string; readonly by: string }[];
  /** Visible text-entry controls (input/textarea/select) and their computed font-size in px. */
  readonly zoomInputs?: readonly InputFont[];
  /** Text out of view, invisible, covered or over a picture: contrast was not measured for it. */ readonly unreadable: number;
}

const MOBILE_ZOOM_MAX_WIDTH = 500;
const IOS_MIN_INPUT_FONT_PX = 16;

/** Composite foreground RGB at effective alpha (ancestor opacities * text alpha) over opaque background RGB. */
export function compositeOverBg(
  fg: readonly number[],
  bg: readonly number[],
  alpha = 1,
): [number, number, number] {
  const a = Math.max(0, Math.min(1, alpha));
  return [
    (fg[0] ?? 0) * a + (bg[0] ?? 0) * (1 - a),
    (fg[1] ?? 0) * a + (bg[1] ?? 0) * (1 - a),
    (fg[2] ?? 0) * a + (bg[2] ?? 0) * (1 - a),
  ];
}

/** Runs inside the page and returns a ScreenProbe. */
export const SCREEN_PROBE = `(() => {
  const doc = document.documentElement, width = doc.clientWidth;
  const paint = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
  const rgba = (colour) => { paint.clearRect(0, 0, 1, 1); paint.fillStyle = colour; paint.fillRect(0, 0, 1, 1);
    return Array.from(paint.getImageData(0, 0, 1, 1).data); };
  const name = (el) => { const parts = []; for (let n = el; n && n !== document.body && parts.length < 3; n = n.parentElement) {
    if (n.id) { parts.unshift('#' + n.id); break; }
    const cls = typeof n.className === 'string' ? n.className.trim().split(/\\s+/)[0] : '';
    parts.unshift(n.tagName.toLowerCase() + (cls ? '.' + cls : '')); } return parts.join(' > ') || 'body'; };
  const shown = (el) => { const r = el.getBoundingClientRect(); return r.width > 1 && r.height > 1
    && el.checkVisibility({ opacityProperty: true, visibilityProperty: true }); };
  const scrolls = (el) => { for (let n = el.parentElement; n && n !== document.body; n = n.parentElement) {
    if (getComputedStyle(n).overflowX !== 'visible') return true; } return false; };
  const box = (el) => { const r = el.getBoundingClientRect(); return { selector: name(el), left: Math.round(r.left),
    right: Math.round(r.right), width: Math.round(r.width), height: Math.round(r.height) }; };
  const all = Array.from(document.body.querySelectorAll('*')).filter(shown);
  const controls = all.filter((el) => el.matches('a[href],button,input:not([type=hidden]),select,textarea,[role=button]') && !el.disabled);
  const zoomSkip = new Set(['checkbox', 'radio', 'range', 'hidden', 'file', 'color', 'button', 'submit', 'reset', 'image']);
  const zoomInputs = all.filter((el) => {
    if (el.disabled) return false;
    const tag = el.tagName;
    if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
    return tag === 'INPUT' && !zoomSkip.has((el.getAttribute('type') || 'text').toLowerCase());
  }).map((el) => ({ selector: name(el), fontSize: Number(parseFloat(getComputedStyle(el).fontSize).toFixed(2)) }));
  const texts = []; let unreadable = 0;
  for (const el of all) {
    const words = Array.from(el.childNodes).find((c) => c.nodeType === 3 && c.textContent.trim());
    if (el.disabled || !words) continue;
    const style = getComputedStyle(el), fg = rgba(style.webkitTextFillColor || style.color), range = document.createRange();
    range.selectNodeContents(words);
    const r = range.getClientRects()[0];
    if (!r || r.width < 2) continue;
    const x = r.left + r.width / 2, y = r.top + r.height / 2;
    const hit = x >= 0 && y >= 0 && x < innerWidth && y < innerHeight ? document.elementFromPoint(x, y) : null;
    let opacity = 1;
    for (let n = el; n; n = n.parentElement) {
      const o = Number(getComputedStyle(n).opacity);
      if (Number.isFinite(o)) opacity *= o;
    }
    const alpha = opacity * (fg[3] / 255);
    if (alpha <= 0 || !hit || !(el.contains(hit) || hit.contains(el))) { unreadable += 1; continue; }
    const size = parseFloat(style.fontSize);
    texts.push({ selector: name(el), fg: fg.slice(0, 3), alpha, at: [r.left, r.top, r.width, r.height],
      large: size >= 24 || (size >= 18.66 && Number(style.fontWeight) >= 700) });
  }
  const covered = [];
  for (const el of controls) { const r = el.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2;
    if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) continue;
    for (let n = document.elementFromPoint(x, y); n && !n.contains(el) && !el.contains(n); n = n.parentElement) {
      const position = getComputedStyle(n).position;
      if (position === 'fixed' || position === 'sticky') { covered.push({ selector: name(el), by: name(n) }); break; } } }
  return {
    clientWidth: width, viewWidth: innerWidth, scrollWidth: doc.scrollWidth, seen: all.length, unreadable,
    textLength: document.body.innerText.trim().length,
    landmarks: Array.from(document.querySelectorAll('header,nav,main,aside,footer,h1,[role=main]')).filter(shown).map(name),
    html: doc.outerHTML, texts, covered, zoomInputs,
    boxes: all.filter((el) => el.matches('a,button,input,select,textarea,h1,h2,h3,p,img') && !scrolls(el)).map(box),
    taps: controls.filter((el) => !(el.tagName === 'A' && getComputedStyle(el).display === 'inline')).map(box),
    broken: Array.from(document.images).filter((i) => i.complete && i.naturalWidth === 0 && i.getAttribute('src')).map(name),
  };
})()`;

/** Run in the page before the second screenshot, so that only what lies behind the words is left. */
export const HIDE_WORDS = `(() => { const s = document.createElement('style');
  s.textContent = '*,*::before,*::after{color:transparent!important;-webkit-text-fill-color:transparent!important;'
    + 'text-shadow:none!important;caret-color:transparent!important;transition:none!important}';
  document.head.append(s); return true; })()`;

/** The colour behind each text, from a screenshot with the words hidden. Too mixed to say: not measured. */
export function withBackgrounds(probe: ScreenProbe, behind: RgbaImage): ScreenProbe {
  const scale = behind.width / probe.viewWidth;
  let { unreadable } = probe;
  const texts = probe.texts.flatMap((t) => {
    const [left = 0, top = 0, width = 0, height = 0] = t.at;
    const counts = new Map<string, number>();
    let total = 0;
    for (let row = 1; row <= 3; row++) {
      for (let col = 1; col <= 9; col++) {
        const x = Math.floor((left + (width * col) / 10) * scale);
        const y = Math.floor((top + (height * row) / 4) * scale);
        if (x < 0 || y < 0 || x >= behind.width || y >= behind.height) continue;
        const i = (y * behind.width + x) * 4;
        const colour = [0, 1, 2].map((c) => behind.data[i + c] ?? 0).join();
        counts.set(colour, (counts.get(colour) ?? 0) + 1);
        total += 1;
      }
    }
    const [colour, most] = [...counts].toSorted((a, b) => b[1] - a[1])[0] ?? ['', 0];
    if (total === 0 || most / total < 0.6) { unreadable += 1; return []; }
    return [{ ...t, bg: colour.split(',').map(Number) }];
  });
  return { ...probe, texts, unreadable };
}

const rgb = (v: readonly number[]): [number, number, number] => [v[0] ?? 0, v[1] ?? 0, v[2] ?? 0];

/** The probe's answer, or null when the page gave nothing usable. */
export function isScreenProbe(v: unknown): v is ScreenProbe {
  if (!isRecord(v)) return false;
  const numbers = ['clientWidth', 'viewWidth', 'scrollWidth', 'seen', 'textLength', 'unreadable'].every((k) => typeof v[k] === 'number');
  const lists = ['landmarks', 'texts', 'boxes', 'taps', 'broken', 'covered'].every((k) => Array.isArray(v[k]));
  const zoomOk = v['zoomInputs'] === undefined || Array.isArray(v['zoomInputs']);
  return numbers && lists && zoomOk && typeof v['html'] === 'string';
}

export function judgeScreen(probe: ScreenProbe, at: {
  readonly viewport: string; readonly route: string; readonly errors?: readonly string[];
}): ScreenFinding[] {
  const { viewport, route } = at;
  const out: ScreenFinding[] = [];
  const add = (rule: ScreenRule, selector: string, detail: string, amount = 1): void => {
    out.push({ rule, viewport, route, selector, detail, amount });
  };
  for (const t of probe.texts) {
    if (t.bg === undefined) continue;
    const alpha = t.alpha ?? 1;
    if (!Number.isFinite(alpha) || alpha <= 0) continue;
    const need = t.large ? 3 : 4.5;
    const bg = rgb(t.bg);
    const got = wcagContrastRatio(compositeOverBg(t.fg, bg, alpha), bg);
    if (got < need) add('contrast', t.selector, `${got.toFixed(2)}:1, needs ${need}:1`, Math.max(1, Math.round((need - got) * 100)));
  }
  if (probe.scrollWidth > probe.clientWidth) {
    add('overflow', 'page', `${probe.scrollWidth}px of content in ${probe.clientWidth}px`, probe.scrollWidth - probe.clientWidth);
  }
  // One element at a time, so each finding keeps its own selector and size.
  const sample = { viewport, route, clientWidth: probe.clientWidth, scrollWidth: probe.clientWidth };
  const each = [
    ...probe.boxes.map((b) => ({ b, layout: { ...sample, elements: [b] }, amount: Math.max(-b.left, b.right - probe.clientWidth) })),
    ...probe.taps.map((b) => ({ b, layout: { ...sample, tapTargets: [b] }, amount: 88 - Math.min(44, b.width) - Math.min(44, b.height) })),
  ];
  for (const { b, layout, amount } of each) {
    for (const f of auditViewportLayout([layout]).failures) {
      const rule = f.code === 'TAP_TARGET_TOO_SMALL' ? 'tap-target' : 'off-screen';
      add(rule, b.selector, rule === 'tap-target' ? `${b.width}x${b.height}px, needs 44x44` : `left ${b.left}, right ${b.right}`, amount);
    }
  }
  const viewportWidth = probe.viewWidth > 0 ? probe.viewWidth : probe.clientWidth;
  if (viewportWidth <= MOBILE_ZOOM_MAX_WIDTH) {
    for (const input of probe.zoomInputs ?? []) {
      if (Number.isFinite(input.fontSize) && input.fontSize < IOS_MIN_INPUT_FONT_PX) {
        add(
          'input-zoom',
          input.selector,
          `${input.fontSize}px font-size < ${IOS_MIN_INPUT_FONT_PX}px triggers mobile auto-zoom`,
          Math.max(1, Math.round((IOS_MIN_INPUT_FONT_PX - input.fontSize) * 100)),
        );
      }
    }
  }
  for (const selector of probe.broken) add('broken-image', selector, 'the image did not load');
  for (const c of probe.covered) add('covered', c.selector, `${c.by} sits on top of it`);
  for (const v of auditHtmlLayerOrder(probe.html).violations) add('css-layer', v.where, v.detail);
  const hasMeasuredContrast = probe.texts.some((t) => t.bg !== undefined);
  for (const f of checkA11y({ html: probe.html }, { skipHtmlContrast: hasMeasuredContrast }).findings) {
    add(f.rule, f.selector, `${f.detail} (${f.fix})`, f.amount);
  }
  for (const error of at.errors ?? []) add('console', 'page', error.slice(0, 200));
  return out;
}

const key = (f: Pick<ScreenFinding, 'rule' | 'viewport' | 'route' | 'selector'>): string =>
  JSON.stringify([f.rule, f.viewport, f.route, f.selector]);

/** Only what is new or worse than a known list. Each known finding excuses one of today's. */
export function newScreenFindings(found: readonly ScreenFinding[], known: readonly unknown[]): ScreenFinding[] {
  const spare = new Map<string, number[]>();
  for (const k of known) {
    if (!isRecord(k)) continue;
    const id = JSON.stringify([k['rule'], k['viewport'], k['route'], k['selector']]);
    spare.set(id, [...(spare.get(id) ?? []), Number(k['amount'] ?? 0)]);
  }
  return found.toSorted((a, b) => b.amount - a.amount).filter((f) => {
    const amounts = spare.get(key(f)) ?? [];
    const at = amounts.findIndex((amount) => f.amount <= amount);
    if (at < 0) return true;
    amounts.splice(at, 1);
    return false;
  });
}
