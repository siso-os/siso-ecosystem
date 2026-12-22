// cut-off: open a page as a visitor, open it again with its requests refused, and say what the second one told them.
//   siso-ui.ts cut-off --url <page> [--routes /a,/b] [--json]
// Two cuts: `data` refuses every fetch, `others` refuses every other company's server, scripts included.
// It only reads: any request that is not GET or HEAD is refused in every opening. It opens loopback, dev.* and the hosts
// named in SISO_OWN_SITES (our public sites); a host in SISO_LIVE_HOSTS is refused whatever else names it.
import { isRecord, mapBounded } from '../contract/contract.api.ts';
import { isWaiting, judgeCut, type CutResult, type Seen } from './cut-off.core.ts';
import { classifyOrigin } from './dev-fuzz-guard.ts';

// Structural slices of Playwright, so neither tsc nor the tests need a browser.
export interface CutRequest { url(): string; method(): string; resourceType(): string }
export interface CutRoute { request(): CutRequest; abort(code: string): Promise<void>; continue(): Promise<void> }
export interface CutPage {
  route(glob: string, handler: (route: CutRoute) => Promise<void>): Promise<void>;
  goto(url: string, o: { waitUntil: 'domcontentloaded'; timeout: number }): Promise<unknown>;
  waitForTimeout(ms: number): Promise<void>;
  evaluate(expression: string): Promise<unknown>;
  close(): Promise<void>;
}
export interface CutBrowser {
  newPage(o: { viewport: { width: number; height: number }; serviceWorkers: 'block' }): Promise<CutPage>;
  close(): Promise<void>;
}

export type Cut = 'data' | 'others';
export interface CutFinding extends CutResult { readonly url: string; readonly cut: Cut; readonly refused: number }
export interface CutReport { readonly ok: boolean; readonly checked: number; readonly findings: readonly CutFinding[] }

/** May this address be visited, reading only? Stricter than the public web, looser than the drill guard: nothing is pressed. */
export function mayVisit(url: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const v = classifyOrigin(url, env);
  if (v.allowed) return null;
  const own = (env['SISO_OWN_SITES'] ?? '').split(',').map((h) => h.trim().toLowerCase());
  return v.kind === 'other' && v.host !== '' && own.includes(v.host) ? null : `${v.reason}; name our own public sites in SISO_OWN_SITES`;
}

const SEE = `(() => {
  const tidy = (t) => (t || '').split('\\n').map((l) => l.replace(/\\s+/g, ' ').trim()).filter(Boolean);
  const alerts = [...document.querySelectorAll('[role="alert"]')].map((e) => tidy(e.innerText).join(' ')).filter(Boolean);
  return { lines: tidy(document.body && document.body.innerText), alerts };
})()`;
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
async function see(page: CutPage): Promise<Seen> {
  const raw = await page.evaluate(SEE);
  return isRecord(raw) ? { lines: strings(raw['lines']), alerts: strings(raw['alerts']) } : { lines: [], alerts: [] };
}

const READS = new Set(['GET', 'HEAD']);
const DATA = new Set(['fetch', 'xhr', 'eventsource']);
const STEP_MS = 500;
/** A page may wait a few seconds before it gives up on a server. After this long, what it says is what people read. */
const PATIENCE_MS = 9000;
const PAGES_AT_ONCE = 6;

interface Opening { readonly seen: Seen; readonly asked: number }
/** One opening. It ends as soon as `enough` says so, or when the patience is used up. `asked` counts the requests the cut is about. */
async function open(browser: CutBrowser, url: string, cut: Cut, refuse: boolean, enough: (now: Seen, last: Seen | null) => boolean): Promise<Opening> {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });
  const home = new URL(url).host;
  let asked = 0;
  try {
    await page.route('**/*', async (route) => {
      const r = route.request();
      if (!READS.has(r.method())) { await route.abort('blockedbyclient'); return; }
      const aimed = cut === 'data' ? DATA.has(r.resourceType()) : new URL(r.url()).host !== home;
      if (aimed) asked++;
      await (aimed && refuse ? route.abort('connectionfailed') : route.continue());
    });
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 20_000 });
    let last: Seen | null = null;
    for (let spent = 0; ; spent += STEP_MS) {
      await page.waitForTimeout(STEP_MS);
      const seen = await see(page);
      if (spent + STEP_MS >= PATIENCE_MS || enough(seen, last)) return { seen, asked };
      last = seen;
    }
  } finally {
    await page.close();
  }
}

/**
 * Has the normal opening finished? Two seconds without a change, and no waiting words. Without this "Opening…" was taken for
 * the page itself, the refused opening said the same, and the page passed.
 */
function finished(): (now: Seen, last: Seen | null) => boolean {
  let still = 0;
  return (now, last) => {
    still = last !== null && now.lines.join('\n') === last.lines.join('\n') ? still + 1 : 0;
    return still >= 4 && !isWaiting(now);
  };
}

async function cutOne(browser: CutBrowser, url: string, cut: Cut): Promise<CutFinding | null> {
  const normal = await open(browser, url, cut, false, finished());
  if (normal.asked === 0) return null; // nothing to refuse
  const after = await open(browser, url, cut, true, (now) => judgeCut(normal.seen, now).ok);
  return { url, cut, refused: after.asked, ...judgeCut(normal.seen, after.seen) };
}

/** Opens each page four times at most. `ok` when every page kept its words or admitted what was missing. */
export async function runCutOff(o: { readonly browser: CutBrowser; readonly urls: readonly string[]; readonly env?: NodeJS.ProcessEnv }): Promise<CutReport> {
  for (const url of o.urls) {
    const no = mayVisit(url, o.env);
    if (no !== null) throw new Error(`siso-ui cut-off: REFUSED ${url}: ${no}`);
  }
  const jobs = o.urls.flatMap((url) => (['data', 'others'] as const).map((cut) => ({ url, cut })));
  const findings = (await mapBounded(jobs, PAGES_AT_ONCE, (j) => cutOne(o.browser, j.url, j.cut))).filter((f) => f !== null);
  return { ok: findings.every((f) => f.ok), checked: o.urls.length, findings };
}

const PLAIN: { readonly [V in CutFinding['verdict']]: string } = {
  same: 'reads the same', 'says-so': 'says that something is missing', 'claims-nothing': 'CLAIMS THERE IS NOTHING',
  blank: 'IS BLANK', stuck: 'STAYS ON ITS WAITING WORDS', silent: 'LOST PART OF ITSELF AND SAYS NOTHING',
  unopened: 'DID NOT OPEN EVEN WITH EVERYTHING THERE',
};
const WITHOUT: { readonly [C in Cut]: string } = { data: 'its data', others: "other companies' servers" };

export function formatCutReport(r: CutReport): string {
  const lines = r.findings.map((f) => {
    const words = f.line === '' ? '' : ` ("${f.line.slice(0, 100)}")`;
    return `${f.ok ? 'ok  ' : 'BAD '} ${f.url} without ${WITHOUT[f.cut]}: ${PLAIN[f.verdict]}${words}`;
  });
  return `${[...lines, `${r.ok ? 'PASS' : 'FAIL'}: ${r.checked} page(s), ${r.findings.filter((f) => !f.ok).length} bad`].join('\n')}\n`;
}
