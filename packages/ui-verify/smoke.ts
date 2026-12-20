// smoke: zero-LLM deterministic UI smoke checker built on dev-fuzz-guard + agent-browser / http.
// Checks page errors, blank root, horizontal overflow, broken images, unlabeled controls, clipped interactive
// controls, and up to N safe (non-destructive) clicks across routes and viewports. DEV and loopback only.
import { isRecord, parseJson } from '../contract/contract.api.ts';
import { assertDrillOrigin, classifyOrigin } from './dev-fuzz-guard.ts';
import { parseAgentBrowserRefs } from './agent-browser-driver.ts';

export interface SmokeViewport {
  readonly width: number;
  readonly height: number;
}
export interface SmokeFinding {
  readonly route: string;
  readonly viewport: string;
  readonly code:
    | 'page-error'
    | 'console-error'
    | 'blank-root'
    | 'horizontal-overflow'
    | 'broken-image'
    | 'unlabeled-control'
    | 'clipped-interactive'
    | 'click-error';
  readonly detail: string;
}
export interface SmokeDriver {
  readonly name: string;
  goto(url: string): Promise<void>;
  content(): Promise<string>;
  url(): string;
  snapshotFull?(): Promise<string>;
  snapshotInteractive?(): Promise<string>;
  errors?(opts?: { readonly clear?: boolean }): Promise<string>;
  console?(opts?: { readonly clear?: boolean }): Promise<string>;
  evalJs?(expression: string): Promise<string>;
  setViewport?(width: number, height: number): Promise<void>;
  clickRef?(ref: string): Promise<void>;
}
export interface SmokeOptions {
  readonly url: string;
  readonly driver: SmokeDriver;
  readonly routes?: readonly string[] | undefined;
  readonly viewports?: readonly SmokeViewport[] | undefined;
  readonly maxClicks?: number | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
}
export interface SmokeReport {
  readonly ok: boolean;
  readonly url: string;
  readonly driver: string;
  readonly checkedRoutes: number;
  readonly checkedViewports: number;
  readonly clicksRun: number;
  readonly findings: readonly SmokeFinding[];
}

export const DEFAULT_SMOKE_VIEWPORTS: readonly SmokeViewport[] = [
  { width: 1280, height: 800 },
  { width: 390, height: 844 },
];

const DESTRUCTIVE_RE = new RegExp(
  '\\b(?:delete|remove|destroy|purge|drop|reset|revoke|sign[\\s-]?out|log[\\s-]?out|logout|'
    + 'ban|archive|terminate|cancel\\s+subscription|pay|charge|purchase|refund|transfer|wire)\\b',
  'i',
);
const CLICKABLE_WIDGETS = new Set(['button', 'tab', 'switch', 'checkbox', 'radio']);

/** True when a control label signals a destructive or money-moving action that smoke should skip. */
export const isDestructiveLabel = (label: string): boolean => DESTRUCTIVE_RE.test(label);

/** Parse comma-separated `WxH` viewport specs (e.g. `1280x800,390x844`). */
export function parseViewports(raw?: string): readonly SmokeViewport[] {
  if (raw === undefined || raw.trim() === '') return DEFAULT_SMOKE_VIEWPORTS;
  const out: SmokeViewport[] = [];
  for (const part of raw.split(',').map((s) => s.trim()).filter(Boolean)) {
    const m = /^(\d{3,4})x(\d{3,4})$/i.exec(part);
    if (m === null) throw new Error(`siso-ui smoke: invalid viewport "${part}" (expected WxH like 1280x800)`);
    const width = Number(m[1]);
    const height = Number(m[2]);
    if (width < 240 || width > 4096 || height < 240 || height > 4096) {
      throw new Error(`siso-ui smoke: viewport ${part} out of range 240..4096`);
    }
    out.push({ width, height });
  }
  if (out.length === 0) throw new Error('siso-ui smoke: --viewports must name at least one WxH pair');
  return out;
}

/** Parse comma-separated origin-relative routes (e.g. `/,/board`). Empty means the input URL path only. */
export function parseRoutes(raw?: string): readonly string[] {
  if (raw === undefined || raw.trim() === '') return [''];
  const routes = raw.split(',').map((s) => s.trim()).filter(Boolean);
  for (const r of routes) {
    if (!r.startsWith('/') || r.startsWith('//') || r.includes('\\') || /^\/*[a-z][a-z0-9+.-]*:/i.test(r)) {
      throw new Error(`siso-ui smoke: REFUSED route "${r}": must be an origin-relative path like /board`);
    }
  }
  return routes;
}

interface DomProbe {
  readonly textLen: number;
  readonly interactiveCount: number;
  readonly overflowPx: number;
  readonly brokenImages: readonly string[];
  readonly unlabeledControls: readonly string[];
  readonly clippedInteractive: readonly string[];
  readonly unclickableLabels: readonly string[];
}

const DOM_PROBE_JS = `(() => {
  const vis = (el) => {
    if (el.closest('[aria-hidden="true"], [hidden], [inert]')) return false;
    const cs = getComputedStyle(el);
    return cs.display !== 'none' && cs.visibility !== 'hidden' && Number(cs.opacity) !== 0;
  };
  const labelOf = (el) => {
    const al = (el.getAttribute('aria-label') || '').trim();
    if (al) return al;
    const lb = (el.getAttribute('aria-labelledby') || '').trim();
    if (lb) {
      const txt = lb.split(/\\s+/).map((id) => (document.getElementById(id)?.innerText || '').trim()).join(' ').trim();
      if (txt) return txt;
    }
    const t = (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim();
    if (t) return t;
    const title = (el.getAttribute('title') || '').trim();
    if (title) return title;
    const img = el.querySelector('img[alt]');
    return img ? (img.getAttribute('alt') || '').trim() : '';
  };
  const iw = window.innerWidth || document.documentElement.clientWidth || 0;
  const sw = document.documentElement.scrollWidth || 0;
  const overflowPx = Math.max(0, Math.round(sw - iw));
  const brokenImages = [];
  for (const img of document.querySelectorAll('img')) {
    if (!vis(img)) continue;
    const src = img.getAttribute('src') || '(no-src)';
    if (img.complete && img.naturalWidth === 0) brokenImages.push(src);
  }
  const unlabeledControls = [];
  for (const el of document.querySelectorAll('button, a[href], [role="button"], [role="tab"]')) {
    if (!vis(el)) continue;
    const r = el.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) continue;
    if (!labelOf(el)) unlabeledControls.push(el.tagName.toLowerCase() + (el.id ? '#' + el.id : ''));
  }
  const clippedInteractive = [];
  const interSel = 'button, a[href], input:not([type="hidden"]), select, textarea, [role="button"], [role="tab"]';
  const inter = [...document.querySelectorAll(interSel)].filter(vis);
  for (const el of inter) {
    if (el.tabIndex < 0) continue;
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) continue;
    if (r.right > iw + 1 || r.left < -1) {
      const tag = el.tagName.toLowerCase();
      const lbl = labelOf(el).slice(0, 40) || (el.id ? '#' + el.id : tag);
      clippedInteractive.push(tag + '(' + lbl + ')');
    }
  }
  const visibleClickLabels = new Set();
  const hiddenClickLabels = new Set();
  const clickSel = 'button, [role="button"], [role="tab"], [role="switch"], input[type="checkbox"], input[type="radio"]';
  for (const el of document.querySelectorAll(clickSel)) {
    const lbl = labelOf(el);
    if (!lbl) continue;
    const cs = getComputedStyle(el);
    const r = el.getBoundingClientRect();
    const clickable = vis(el) && !el.disabled && el.getAttribute('aria-disabled') !== 'true'
      && el.tabIndex >= 0 && cs.pointerEvents !== 'none' && r.width > 0 && r.height > 0;
    if (clickable) visibleClickLabels.add(lbl);
    else hiddenClickLabels.add(lbl);
  }
  const unclickableLabels = [...hiddenClickLabels].filter((l) => !visibleClickLabels.has(l));
  const textLen = (document.body?.innerText || '').trim().length;
  return JSON.stringify({
    textLen,
    interactiveCount: inter.length,
    overflowPx,
    brokenImages: brokenImages.slice(0, 10),
    unlabeledControls: unlabeledControls.slice(0, 10),
    clippedInteractive: clippedInteractive.slice(0, 10),
    unclickableLabels: unclickableLabels.slice(0, 50),
  });
})()`;

const parseErrorLines = (raw: string): readonly string[] => raw
  .split('\n')
  .map((l) => l.trim())
  .filter((l) => l !== '' && !l.startsWith('✓') && !/^\(?no (?:page )?errors\)?$/i.test(l));

const CONSOLE_ERR_RE = /^\[error\]\s*(.*)$/i;

const parseConsoleErrorLines = (raw: string): readonly string[] => raw
  .split('\n')
  .map((l) => l.trim())
  .flatMap((l) => {
    const m = CONSOLE_ERR_RE.exec(l);
    if (m === null) return [];
    const body = (m[1] ?? '').trim();
    return [body === '' ? l : body];
  });

const runSerial = async <T>(items: readonly T[], step: (item: T) => Promise<void>): Promise<void> => {
  await items.reduce<Promise<void>>((chain, item) => chain.then(() => step(item)), Promise.resolve());
};

const drainPageErrors = async (driver: SmokeDriver): Promise<readonly string[]> => {
  if (driver.errors === undefined) return [];
  const errs = parseErrorLines(await driver.errors());
  await driver.errors({ clear: true });
  return errs;
};

const drainConsoleErrors = async (driver: SmokeDriver): Promise<readonly string[]> => {
  if (driver.console === undefined) return [];
  const errs = parseConsoleErrorLines(await driver.console());
  await driver.console({ clear: true });
  return errs;
};

const strList = (v: unknown): readonly string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

const parseDomProbe = (raw: string): DomProbe => {
  const parsed = parseJson(raw);
  if (!isRecord(parsed)) throw new Error('siso-ui smoke: invalid DOM probe payload');
  return {
    textLen: typeof parsed['textLen'] === 'number' ? parsed['textLen'] : 0,
    interactiveCount: typeof parsed['interactiveCount'] === 'number' ? parsed['interactiveCount'] : 0,
    overflowPx: typeof parsed['overflowPx'] === 'number' ? parsed['overflowPx'] : 0,
    brokenImages: strList(parsed['brokenImages']),
    unlabeledControls: strList(parsed['unlabeledControls']),
    clippedInteractive: strList(parsed['clippedInteractive']),
    unclickableLabels: strList(parsed['unclickableLabels']),
  };
};

const checkViewport = async (
  driver: SmokeDriver,
  routeLabel: string,
  vp: SmokeViewport,
  findings: SmokeFinding[],
): Promise<ReadonlySet<string>> => {
  const vpLabel = `${vp.width}x${vp.height}`;
  if (driver.evalJs === undefined) {
    findings.push(...auditStaticHtml(await driver.content(), routeLabel, vpLabel));
    return new Set();
  }
  if (driver.setViewport !== undefined) await driver.setViewport(vp.width, vp.height);
  const errs = await drainPageErrors(driver);
  if (errs.length > 0) {
    findings.push({ route: routeLabel, viewport: vpLabel, code: 'page-error', detail: errs.slice(0, 3).join(' | ') });
  }
  const consoleErrs = await drainConsoleErrors(driver);
  if (consoleErrs.length > 0) {
    findings.push({ route: routeLabel, viewport: vpLabel, code: 'console-error', detail: consoleErrs.slice(0, 3).join(' | ') });
  }
  const probe = parseDomProbe(await driver.evalJs(DOM_PROBE_JS));
  if (probe.textLen === 0 && probe.interactiveCount === 0) {
    findings.push({ route: routeLabel, viewport: vpLabel, code: 'blank-root', detail: 'rendered body has 0 text and 0 interactive controls' });
  }
  if (probe.overflowPx > 2) {
    findings.push({ route: routeLabel, viewport: vpLabel, code: 'horizontal-overflow', detail: `+${probe.overflowPx}px beyond ${vp.width}px` });
  }
  for (const src of probe.brokenImages) findings.push({ route: routeLabel, viewport: vpLabel, code: 'broken-image', detail: src });
  for (const ctl of probe.unlabeledControls) findings.push({ route: routeLabel, viewport: vpLabel, code: 'unlabeled-control', detail: ctl });
  for (const ctl of probe.clippedInteractive) findings.push({ route: routeLabel, viewport: vpLabel, code: 'clipped-interactive', detail: ctl });
  return new Set(probe.unclickableLabels);
};

const runSafeClicks = async (
  driver: SmokeDriver,
  routeLabel: string,
  vp: SmokeViewport,
  maxClicks: number,
  unclickableLabels: ReadonlySet<string>,
  findings: SmokeFinding[],
): Promise<number> => {
  if (maxClicks <= 0 || driver.evalJs === undefined || driver.clickRef === undefined) return 0;
  const snap = driver.snapshotFull !== undefined
    ? await driver.snapshotFull()
    : (driver.snapshotInteractive !== undefined ? await driver.snapshotInteractive() : null);
  if (snap === null) return 0;
  const clickVp = `${vp.width}x${vp.height}`;
  const targets = parseAgentBrowserRefs(snap)
    .filter((r) => CLICKABLE_WIDGETS.has(r.role) && r.name !== '' && !isDestructiveLabel(r.name) && !unclickableLabels.has(r.name))
    .slice(0, maxClicks);
  let clicks = 0;
  await runSerial(targets, async (target) => {
    try {
      await driver.clickRef?.(target.ref);
      clicks += 1;
      const errs = [...(await drainPageErrors(driver)), ...(await drainConsoleErrors(driver))];
      if (errs.length > 0) {
        findings.push({
          route: routeLabel,
          viewport: clickVp,
          code: 'click-error',
          detail: `${target.role} "${target.name}" (${target.ref}): ${errs[0] ?? 'page error'}`,
        });
      }
    } catch (e) {
      findings.push({
        route: routeLabel,
        viewport: clickVp,
        code: 'click-error',
        detail: `${target.role} "${target.name}" (${target.ref}): ${e instanceof Error ? e.message : String(e)}`,
      });
    }
  });
  return clicks;
};

const auditStaticHtml = (html: string, route: string, vp: string): SmokeFinding[] => {
  const findings: SmokeFinding[] = [];
  const clean = html.replace(/<script\b[\s\S]*?<\/script>|<style\b[\s\S]*?<\/style>|<!--[\s\S]*?-->/gi, '');
  const text = clean.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  if (text.length === 0) findings.push({ route, viewport: vp, code: 'blank-root', detail: 'empty HTML body text' });
  for (const m of clean.matchAll(/<img\b([^>]*)>/gi)) {
    const attrs = m[1] ?? '';
    if (!/\bsrc\s*=\s*(?:"[^"]+"|'[^']+'|[^\s"'>]+)/i.test(attrs)) {
      findings.push({ route, viewport: vp, code: 'broken-image', detail: '<img> missing src attribute' });
    }
  }
  for (const m of clean.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/gi)) {
    const attrs = m[1] ?? '';
    const inner = (m[2] ?? '').replace(/<[^>]+>/g, '').trim();
    if (inner === '' && !/\b(?:aria-label|aria-labelledby|title)\s*=/i.test(attrs) && !/\balt\s*=\s*["'][^"']+/i.test(m[2] ?? '')) {
      findings.push({ route, viewport: vp, code: 'unlabeled-control', detail: 'button without accessible name' });
    }
  }
  return findings;
};

const guardUrl = (url: string, env?: NodeJS.ProcessEnv): void => {
  const v = classifyOrigin(url, env);
  if (!v.allowed) throw new Error(`siso-ui: REFUSED ${url}: ${v.reason}`);
  if (env === undefined) assertDrillOrigin(url);
};

/** Run deterministic zero-LLM smoke checks across routes & viewports on a DEV or loopback origin. */
export async function runSmoke(opts: SmokeOptions): Promise<SmokeReport> {
  guardUrl(opts.url, opts.env);
  const base = new URL(opts.url);
  const routes = opts.routes && opts.routes.length > 0 ? opts.routes : [''];
  const viewports = opts.viewports && opts.viewports.length > 0 ? opts.viewports : DEFAULT_SMOKE_VIEWPORTS;
  const maxClicks = Math.max(0, Math.min(20, opts.maxClicks ?? 3));
  const findings: SmokeFinding[] = [];
  let clicksRun = 0;

  const isBrowser = opts.driver.evalJs !== undefined;
  const firstVp = viewports[0] ?? { width: 1280, height: 800 };
  const effectiveViewports = isBrowser ? viewports : [firstVp];

  await runSerial(routes, async (route) => {
    const targetUrl = route === '' ? opts.url : new URL(route, base.origin).toString();
    const routeLabel = route === '' ? (base.pathname || '/') : route;
    guardUrl(targetUrl, opts.env);
    await opts.driver.goto(targetUrl);
    let firstVpUnclickable: ReadonlySet<string> = new Set();
    let vpIdx = 0;
    await runSerial(effectiveViewports, async (vp) => {
      const unclickable = await checkViewport(opts.driver, routeLabel, vp, findings);
      if (vpIdx === 0) firstVpUnclickable = unclickable;
      vpIdx += 1;
    });
    if (isBrowser && maxClicks > 0 && effectiveViewports.length > 1 && opts.driver.setViewport !== undefined) {
      await opts.driver.setViewport(firstVp.width, firstVp.height);
    }
    clicksRun += await runSafeClicks(opts.driver, routeLabel, firstVp, maxClicks, firstVpUnclickable, findings);
  });

  return {
    ok: findings.length === 0,
    url: opts.url,
    driver: opts.driver.name,
    checkedRoutes: routes.length,
    checkedViewports: effectiveViewports.length,
    clicksRun,
    findings,
  };
}

/** Format a compact 1-line PASS/FAIL summary (or pretty JSON when `json=true`). */
export function formatSmokeReport(report: SmokeReport, json = false): string {
  if (json) return `${JSON.stringify(report, null, 2)}\n`;
  const head = `${report.ok ? 'PASS' : 'FAIL'} siso-ui smoke (${report.driver}): `
    + `${report.checkedRoutes} route(s) x ${report.checkedViewports} viewport(s), `
    + `${report.clicksRun} click(s), ${report.findings.length} finding(s)`;
  const lines = report.findings.map((f) => `  [${f.viewport} ${f.route}] ${f.code}: ${f.detail}`);
  return `${[head, ...lines].join('\n')}\n`;
}
