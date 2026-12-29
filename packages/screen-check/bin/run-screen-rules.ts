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
import {
  checkBlankGuard, decodePng, openChrome, type Browser, type CdpPage,
} from '../../ui-verify/index.ts';
import { shoot } from '../hold-still.ts';
import {
  HIDE_WORDS, isScreenProbe, judgeScreen, newScreenFindings, SCREEN_PROBE, withBackgrounds, type ScreenFinding, type ScreenProbe,
} from '../screen-rules.ts';

const VIEWPORTS = [{ name: 'desktop', width: 1280, height: 800, mobile: false }, { name: 'mobile', width: 390, height: 844, mobile: true }];
const TALL = 6000;
interface Visit { readonly findings: readonly ScreenFinding[]; readonly unreadable: number; readonly notMeasured: string | null }

const quiet = async (still: SettleDriver): Promise<void> => {
  await still.waitForQuietFrames({ quietFrames: 2, maxFrames: 60, signal: AbortSignal.timeout(10_000) });
};

/** Contrast is read in a tall window, so that what a scroll would show is read too. */
async function readWords(page: CdpPage, still: SettleDriver, size: typeof VIEWPORTS[number], first: ScreenProbe): Promise<ScreenProbe> {
  await page.send('Emulation.setDeviceMetricsOverride', { width: size.width, height: TALL, deviceScaleFactor: 1, mobile: size.mobile });
  await quiet(still);
  const tall = await page.read(SCREEN_PROBE);
  const probe = isScreenProbe(tall) ? tall : first;
  await page.read(HIDE_WORDS);
  await quiet(still);
  return withBackgrounds(probe, decodePng(await shoot(page)));
}

async function visit(browser: Browser, url: string, route: string, size: typeof VIEWPORTS[number],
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

async function run(argv: readonly string[]): Promise<number> {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      url: { type: 'string' }, routes: { type: 'string' }, shots: { type: 'string' }, baseline: { type: 'string' },
      json: { type: 'boolean' },
    },
  });
  if (values.url === undefined) {
    process.stderr.write('usage: siso screen-rules --url URL [--routes /,/a] [--shots DIR] [--baseline FILE] [--json]\n');
    return 2;
  }
  const known = values.baseline === undefined ? null : parseJson(readFileSync(values.baseline, 'utf8'));
  if (values.shots !== undefined) mkdirSync(values.shots, { recursive: true });
  const visits: Visit[] = [];
  const browser = await openChrome();
  try {
    for (const route of (values.routes ?? '').split(',')) {
      const url = new URL(route, values.url).href;
      for (const size of VIEWPORTS) {
        visits.push(await visit(browser, url, route || new URL(url).pathname, size, values.shots));
      }
    }
  } finally {
    await browser.close();
  }
  const all = visits.flatMap((v) => v.findings);
  const findings = isRecord(known) && Array.isArray(known['findings']) ? newScreenFindings(all, known['findings']) : all;
  const notMeasured = visits.flatMap((v) => v.notMeasured ?? []);
  const unreadable = visits.reduce((n, v) => n + v.unreadable, 0);
  if (values.json) {
    process.stdout.write(`${JSON.stringify({ findings, notMeasured, unreadable }, null, 2)}\n`);
  } else {
    for (const why of notMeasured) process.stdout.write(`NOT MEASURED ${why}\n`);
    for (const f of findings) process.stdout.write(`${f.rule}  ${f.viewport} ${f.route}  ${f.selector}: ${f.detail}\n`);
    if (unreadable > 0) process.stdout.write(`NOT MEASURED contrast of ${unreadable} texts that are out of view, faded, covered or over a picture\n`);
    const excused = all.length - findings.length;
    process.stdout.write(`screen-rules: ${visits.length - notMeasured.length} of ${visits.length} pages measured, `
      + `${findings.length} findings${excused > 0 ? `, ${excused} already known` : ''}\n`);
  }
  if (findings.length > 0) return 1;
  return notMeasured.length > 0 ? 2 : 0;
}

process.exitCode = await run(process.argv.slice(2));
