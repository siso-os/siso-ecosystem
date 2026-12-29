// cut-off: open a page as a visitor, open it again with its requests refused, and say what the second one told them.
//   bedrock-ui cut-off --url <page> [--routes /a,/b] [<another page>...] [--aside <css>] [--json]
// Two cuts: `data` refuses every fetch, `others` refuses every other company's server, scripts included.
// `--aside` names parts that are not the page's own, such as a footer many sites share that falls back to an older copy: they are
// not read, so a page is judged by its own words, and one that keeps nothing but its footer is blank.
// It only reads: any request that is not GET or HEAD is refused in every opening. It opens loopback, dev.* and the hosts
// named in BEDROCK_OWN_SITES (our public sites); a host in SISO_LIVE_HOSTS is refused whatever else names it.
import { isRecord, mapBounded } from '../contract/contract.api.ts';
import { openChrome, type Browser, type Page } from './chrome.ts';
import { isWaiting, judgeCut, type CutResult, type Seen } from './cut-off.core.ts';
import { classifyOrigin } from './dev-fuzz-guard.ts';

export type Cut = 'data' | 'others';
export interface CutFinding extends CutResult { readonly url: string; readonly cut: Cut; readonly refused: number }
export interface CutReport { readonly ok: boolean; readonly checked: number; readonly findings: readonly CutFinding[] }

/** May this address be visited, reading only? Stricter than the public web, looser than the drill guard: nothing is pressed. */
export function mayVisit(url: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const v = classifyOrigin(url, env);
  if (v.allowed) return null;
  const own = (env['BEDROCK_OWN_SITES'] ?? '').split(',').map((h) => h.trim().toLowerCase());
  return v.kind === 'other' && v.host !== '' && own.includes(v.host) ? null : `${v.reason}; name our own public sites in BEDROCK_OWN_SITES`;
}

const script = (aside: string): string => `(() => {
  for (const e of ${aside === '' ? '[]' : `document.querySelectorAll(${JSON.stringify(aside)})`}) e.style.setProperty('display', 'none', 'important');
  const tidy = (t) => (t || '').split('\\n').map((l) => l.replace(/\\s+/g, ' ').trim()).filter(Boolean);
  const alerts = [...document.querySelectorAll('[role="alert"]')].map((e) => tidy(e.innerText).join(' ')).filter(Boolean);
  return { lines: tidy(document.body && document.body.innerText), alerts };
})()`;
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
async function see(page: Page, aside: string): Promise<Seen> {
  const raw = await page.read(script(aside));
  return isRecord(raw) ? { lines: strings(raw['lines']), alerts: strings(raw['alerts']) } : { lines: [], alerts: [] };
}

const READS = new Set(['GET', 'HEAD']);
const DATA = new Set(['fetch', 'xhr', 'eventsource']);
const STEP_MS = 500;
/** A page may wait a few seconds before it gives up on a server. After this long, what it says is what people read. */
const PATIENCE_MS = 9000;
const PAGES_AT_ONCE = 10; // each is at most two tabs
const CUTS: readonly Cut[] = ['data', 'others'];

interface Opening { readonly seen: Seen; readonly asked: Readonly<Record<Cut, number>>; readonly why: string | null }
/** One opening, whole (`cut` null) or without what the cut refuses. It ends when `enough` says so, or when the patience is used up. */
async function open(browser: Browser, url: string, cut: Cut | null, aside: string, enough: Enough): Promise<Opening> {
  const page = await browser.newPage({ width: 390, height: 844 });
  const home = new URL(url).host;
  const asked = { data: 0, others: 0 };
  try {
    await page.guard((r) => {
      if (!READS.has(r.method)) return false;
      const aimed = CUTS.filter((c) => (c === 'data' ? DATA.has(r.kind) : new URL(r.url).host !== home));
      for (const c of aimed) asked[c]++;
      return cut === null || !aimed.includes(cut);
    });
    const why = await page.open(url, 20_000);
    const looks = why === null ? PATIENCE_MS / STEP_MS : 0;
    let seen: Seen = { lines: [], alerts: [] };
    let same = 0;
    for (let look = 0; look < looks; look++) {
      await page.wait(STEP_MS);
      const now = await see(page, aside);
      same = look > 0 && now.lines.join('\n') === seen.lines.join('\n') ? same + 1 : 0;
      seen = now;
      if (enough(seen, same >= STILL_LOOKS)) break;
    }
    return { seen, asked, why };
  } finally {
    await page.close();
  }
}

type Enough = (now: Seen, still: boolean) => boolean;
/** Two seconds without a change. A page may show its old text first, and only then go empty. */
const STILL_LOOKS = 4;

async function cutPage(browser: Browser, url: string, aside: string): Promise<CutFinding[]> {
  // Not while it says it is busy: "Opening…" was once taken for the page itself, the refused opening said the same, and the page passed.
  const normal = await open(browser, url, null, aside, (now, still) => still && !isWaiting(now));
  const cuts = CUTS.filter((c) => normal.asked[c] > 0); // the others have nothing to refuse
  const whole = judgeCut(normal.seen, normal.seen);
  if (normal.why !== null || (cuts.length > 0 && !whole.ok)) {
    return [{ url, cut: 'data', refused: 0, ...whole, line: normal.why ?? whole.line }];
  }
  return mapBounded(cuts, CUTS.length, async (cut) => {
    const after = await open(browser, url, cut, aside, (now, still) => {
      const { verdict } = judgeCut(normal.seen, now);
      return verdict === 'says-so' || (verdict === 'same' && still);
    });
    return { url, cut, refused: after.asked[cut], ...judgeCut(normal.seen, after.seen) };
  });
}

/** Opens each page three times at most. `ok` when every page kept its words or admitted what was missing. */
export async function runCutOff(
  o: { urls: readonly string[]; aside?: string; env?: NodeJS.ProcessEnv; openBrowser?: () => Promise<Browser> },
): Promise<CutReport> {
  for (const url of o.urls) {
    const no = mayVisit(url, o.env);
    if (no !== null) throw new Error(`bedrock-ui cut-off: REFUSED ${url}: ${no}`);
  }
  const browser = await (o.openBrowser ?? openChrome)();
  try {
    const findings = (await mapBounded(o.urls, PAGES_AT_ONCE, (url) => cutPage(browser, url, o.aside ?? ''))).flat();
    return { ok: findings.every((f) => f.ok), checked: o.urls.length, findings };
  } finally { await browser.close(); }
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
    const without = f.verdict === 'unopened' ? '' : ` without ${WITHOUT[f.cut]}`;
    return `${f.ok ? 'ok  ' : 'BAD '} ${f.url}${without}: ${PLAIN[f.verdict]}${words}`;
  });
  const bad = new Set(r.findings.filter((f) => !f.ok).map((f) => f.url)); // a page may be bad in both cuts
  return `${[...lines, `${r.ok ? 'PASS' : 'FAIL'}: ${r.checked} page(s), ${bad.size} bad`].join('\n')}\n`;
}
