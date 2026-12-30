// siso screen-rules: open a running app in Chrome, judge every page against the screen rules, keep the screenshots.
//   --url URL [--routes /,/a,/b] [--shots DIR] [--baseline FILE] [--json]
// Each page is judged once it holds still. One that never does is judged, but not measured, and no screenshot is kept.
// --baseline takes an earlier --json output: only findings that are new or worse fail.
// It loads pages and clicks nothing, and it does not sign in. Point it at a local or test copy.
// Exit 0 clean, 1 findings, 2 a page was not measured.
import { cdpSettleDriver } from '../cdp-settle.ts';
import { settlePage, type SettleDriver } from '../settle.ts';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { isRecord, parseJson } from '../../contract/contract.api.ts';
import { ChromePoolDaemon, createChromiumCdpDriver } from '../../testloop/chrome-pool.api.ts';
import { checkBlankGuard, decodePng, type Browser, type CdpPage } from '../../ui-verify/index.ts';
import { shoot } from '../hold-still.ts';
import {
  HIDE_WORDS, isScreenProbe, judgeScreen, newScreenFindings, SCREEN_PROBE, withBackgrounds, type ScreenFinding, type ScreenProbe,
} from '../screen-rules.ts';

interface Size { readonly name: string; readonly width: number; readonly height: number; readonly mobile: boolean }
const DESKTOP: Size = { name: 'desktop', width: 1280, height: 800, mobile: false };
const PHONE: Size = { name: 'mobile', width: 390, height: 844, mobile: true };
const TALL = 6000;
interface Visit { readonly findings: readonly ScreenFinding[]; readonly unreadable: number; readonly notMeasured: string | null }

const quiet = async (still: SettleDriver, maxFrames = 60): Promise<boolean> =>
  (await still.waitForQuietFrames({ quietFrames: 2, maxFrames, signal: AbortSignal.timeout(10_000) })).quiet;

/**
 * How much of the tall window to photograph: down to the last words the probe found, since only what lies behind words is read. The page is
 * still laid out and probed at the full height, so a part that scrolls inside itself is measured to its end. A phone page wider than the
 * phone is zoomed out, and then the picture has another scale than the probe: all of it is taken.
 */
export function pictureOfWords(probe: ScreenProbe, size: { readonly width: number; readonly height: number }): { width: number; height: number } | undefined {
  if (probe.viewWidth !== size.width) return undefined;
  const last = Math.max(0, ...probe.texts.map(({ at: [, top = 0, , height = 0] }) => top + height));
  return { width: size.width, height: Math.min(TALL, Math.max(size.height, Math.ceil(last))) };
}

/** Contrast is read in a tall window, so that what a scroll would show is read too. */
async function readWords(page: CdpPage, still: SettleDriver, size: Size, first: ScreenProbe): Promise<ScreenProbe> {
  await page.send('Emulation.setDeviceMetricsOverride', { width: size.width, height: TALL, deviceScaleFactor: 1, mobile: size.mobile });
  const rested = await quiet(still);
  const tall = await page.read(SCREEN_PROBE);
  const probe = isScreenProbe(tall) ? tall : first;
  await page.read(HIDE_WORDS);
  // Two frames put the hidden words on screen. A page that never rested before will not rest now: one more second would only pick another moment.
  await quiet(still, rested ? 60 : 2);
  // A clip counts from the top of the page, a probe from the top of the window: on a page that starts scrolled down they differ.
  const top = await page.read('scrollX === 0 && scrollY === 0') === true ? pictureOfWords(probe, size) : undefined;
  return withBackgrounds(probe, decodePng(await shoot(page, top)));
}

async function visit(browser: Browser, url: string, route: string, size: Size,
  shots: string | undefined): Promise<Visit> {
  const none = (why: string): Visit => ({ findings: [], unreadable: 0, notMeasured: `${size.name} ${route}: ${why}` });
  const page = await browser.newCdpPage?.(size);
  if (page === undefined) return none('this browser cannot take screenshots');
  try {
    const errors: string[] = [];
    page.on('Runtime.exceptionThrown', (p) => {
      const d = isRecord(p['exceptionDetails']) ? p['exceptionDetails'] : {};
      errors.push(String(isRecord(d['exception']) ? d['exception']['description'] : d['text']));
    });
    page.on('Runtime.consoleAPICalled', (p) => {
      const args = Array.isArray(p['args']) ? p['args'] : [];
      if (p['type'] === 'error') errors.push(args.map((a) => (isRecord(a) ? String(a['value'] ?? a['description']) : '')).join(' '));
    });
    await page.send('Runtime.enable');
    const still = await cdpSettleDriver(page);
    const failed = await page.open(url, 30_000);
    if (failed !== null) return none(failed);
    const settled = await settlePage(still);
    const probe = await page.read(SCREEN_PROBE);
    if (!isScreenProbe(probe) || probe.seen === 0) return none('nothing was on the page');
    const image = settled.ok ? settled.png : await shoot(page);
    const words = await readWords(page, still, size, probe);
    const findings = judgeScreen({ ...probe, texts: words.texts }, { viewport: size.name, route, errors });
    const dom = { textLength: probe.textLength, landmarks: probe.landmarks };
    const blank = checkBlankGuard({ image, dom }, { peerDom: dom });
    if (!blank.ok) {
      findings.push({ rule: 'blank', viewport: size.name, route, selector: 'page', amount: 1,
        detail: `${(blank.stats.dominantRatio * 100).toFixed(2)}% of the screenshot is one colour` });
    }
    if (shots !== undefined && settled.ok) {
      const file = `${route.replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '') || 'home'}.${size.name}.png`;
      writeFileSync(join(shots, file), image);
    }
    const moving = settled.ok ? null : `${size.name} ${route}: it did not hold still (${settled.code}), so no screenshot was kept`;
    return { findings, unreadable: words.unreadable, notMeasured: moving };
  } finally {
    await page.close();
  }
}

export interface ScreenRulesIo {
  out(text: string): void;
  err(text: string): void;
  /** A browser that is already running. Without it, one is started for this run. */
  readonly openBrowser?: () => Promise<Browser>;
}

const ownBrowser = async (): Promise<Browser> => {
  const pool = new ChromePoolDaemon({ driver: createChromiumCdpDriver() });
  await pool.ensureWarm();
  return { ...pool.asBrowser(), close: () => pool.close() };
};

/** The whole command: its arguments in, its exit code out. */
export async function screenRules(argv: readonly string[], io: ScreenRulesIo): Promise<number> {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      url: { type: 'string' }, routes: { type: 'string' }, shots: { type: 'string' }, baseline: { type: 'string' },
      json: { type: 'boolean' },
    },
  });
  if (values.url === undefined) {
    io.err('usage: siso screen-rules --url URL [--routes /,/a] [--shots DIR] [--baseline FILE] [--json]\n');
    return 2;
  }
  const known = values.baseline === undefined ? null : parseJson(readFileSync(values.baseline, 'utf8'));
  if (values.shots !== undefined) mkdirSync(values.shots, { recursive: true });
  const visits: Visit[] = [];
  const browser = await (io.openBrowser ?? ownBrowser)();
  try {
    for (const route of (values.routes ?? '').split(',')) {
      const url = new URL(route, values.url).href;
      // Each size is a visitor of its own, so the two do not wait for each other. The report keeps their order.
      const at = (size: Size): Promise<Visit> => visit(browser, url, route || new URL(url).pathname, size, values.shots);
      visits.push(...await Promise.all([at(DESKTOP), at(PHONE)]));
    }
  } finally {
    await browser.close();
  }
  const all = visits.flatMap((v) => v.findings);
  const findings = isRecord(known) && Array.isArray(known['findings']) ? newScreenFindings(all, known['findings']) : all;
  const notMeasured = visits.flatMap((v) => v.notMeasured ?? []);
  const unreadable = visits.reduce((n, v) => n + v.unreadable, 0);
  if (values.json) {
    io.out(`${JSON.stringify({ findings, notMeasured, unreadable }, null, 2)}\n`);
  } else {
    for (const why of notMeasured) io.out(`NOT MEASURED ${why}\n`);
    for (const f of findings) io.out(`${f.rule}  ${f.viewport} ${f.route}  ${f.selector}: ${f.detail}\n`);
    if (unreadable > 0) io.out(`NOT MEASURED contrast of ${unreadable} texts that are out of view, faded, covered or over a picture\n`);
    const excused = all.length - findings.length;
    io.out(`screen-rules: ${visits.length - notMeasured.length} of ${visits.length} pages measured, `
      + `${findings.length} findings${excused > 0 ? `, ${excused} already known` : ''}\n`);
  }
  if (findings.length > 0) return 1;
  return notMeasured.length > 0 ? 2 : 0;
}

if (import.meta.main) {
  process.exitCode = await screenRules(process.argv.slice(2), {
    out: (text) => { process.stdout.write(text); },
    err: (text) => { process.stderr.write(text); },
  });
}
