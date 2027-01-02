// The walk: open every screen on the map as a visitor, wait for its words, and look at it. It only reads: a request that is not
// GET or HEAD is refused, so walking a map cannot buy, send or delete anything.
import { mapBounded } from '../../contract/contract.api.ts';
import type { Browser, Page } from '../../ui-verify/index.ts';
import { mayVisit } from '../../ui-verify/index.ts';
import type { Fault, Look, LookKind } from './look.core.ts';
import { LOOK, lookFaults, parseLook } from './look.core.ts';
import type { Screen, ScreenMap } from './map.core.ts';

export type WalkKind = LookKind | 'not-opened' | 'never-came' | 'known-is-gone';
export interface ScreenResult {
  readonly id: string;
  readonly faults: readonly Fault<WalkKind>[];
  /** It failed among others and passed alone. */
  readonly unsteady: boolean;
}
export interface WalkReport { readonly ok: boolean; readonly screens: readonly ScreenResult[] }
/** A fault you have decided to live with for now. When it is mended this row must go, or the walk fails. */
export interface Known { readonly screen: string; readonly kind: LookKind; readonly why: string }
export interface WalkOptions {
  readonly map: ScreenMap;
  readonly origin: string;
  readonly browser: Browser;
  readonly size?: { readonly width: number; readonly height: number };
  readonly atOnce?: number;
  readonly limitMs?: number;
  readonly known?: readonly Known[];
  /** Only these screens. */
  readonly only?: readonly string[];
}

const PHONE = { width: 390, height: 844 };
const POLL_MS = 50;

/** The words are there, and the page is whole: before its styles are in, a page looks like no page anyone will see. */
const visible = (words: string): string =>
  `document.readyState === 'complete' && ((document.body && document.body.innerText) || '').replace(/\\s+/g, ' ').toLowerCase()
    .includes(${JSON.stringify(words.replace(/\s+/g, ' ').toLowerCase())})`;

async function arrived(page: Page, screen: Screen, limitMs: number): Promise<boolean> {
  for (let waited = 0; waited <= limitMs; waited += POLL_MS) {
    if (await page.read(visible(screen.expect)) === true) return true;
    await page.wait(POLL_MS);
  }
  return false;
}

/** The page as it stands when it has stopped moving: two looks in a row that are the same, or the last one when it never stops. */
async function settled(page: Page, limitMs: number): Promise<Look | null> {
  let last = '', look: Look | null = null;
  for (let waited = 0; waited <= limitMs; waited += POLL_MS) {
    look = parseLook(await page.read(LOOK));
    const now = JSON.stringify(look);
    if (look !== null && now === last) break;
    last = now;
    await page.wait(POLL_MS);
  }
  return look;
}

async function visit(o: WalkOptions, screen: Screen): Promise<Fault<WalkKind>[]> {
  const page = await o.browser.newPage(o.size ?? PHONE), limitMs = o.limitMs ?? 10_000;
  try {
    await page.guard((r) => r.method === 'GET' || r.method === 'HEAD');
    const failed = await page.open(new URL(screen.path, o.origin).href, limitMs);
    if (failed !== null) return [{ kind: 'not-opened', line: failed }];
    const came = await arrived(page, screen, limitMs), look = await settled(page, limitMs);
    const faults: Fault<WalkKind>[] = look === null ? [{ kind: 'blank', line: 'there was no page to measure' }] : lookFaults(look);
    return came ? faults : [{ kind: 'never-came', line: `"${screen.expect}" was never there to read` }, ...faults];
  } finally { await page.close(); }
}

/** Every screen, several at once. One that fails is looked at a second time on its own, and a pass there is reported as unsteady, not hidden. */
export async function walkScreens(o: WalkOptions): Promise<WalkReport> {
  const barred = mayVisit(o.origin);
  if (barred !== null) throw new Error(`screen-map: ${barred}`);
  const wanted = o.only, screens = wanted === undefined ? o.map.screens : o.map.screens.filter((s) => wanted.includes(s.id));
  const lost = [...(wanted ?? []), ...(o.known ?? []).map((k) => k.screen)].find((id) => !o.map.screens.some((s) => s.id === id));
  if (lost !== undefined) throw new Error(`screen-map: "${lost}" is not on the map`);
  if (screens.length === 0) throw new Error('screen-map: no screen was asked for, and a walk of none proves nothing');
  const first = await mapBounded(screens, o.atOnce ?? 4, (screen) => visit(o, screen));
  const results: ScreenResult[] = [];
  for (const [i, screen] of screens.entries()) {
    const known = (o.known ?? []).filter((k) => k.screen === screen.id), judged = (faults: readonly Fault<WalkKind>[]): Fault<WalkKind>[] => [
      ...faults.filter((f) => !known.some((k) => k.kind === f.kind)),
      ...known.filter((k) => !faults.some((f) => f.kind === k.kind)).map((k): Fault<WalkKind> =>
        ({ kind: 'known-is-gone', line: `${k.kind} is mended: take its row out` })),
    ];
    const seen = judged(first[i] ?? []), alone = seen.length === 0 ? seen : judged(await visit(o, screen));
    results.push({ id: screen.id, faults: alone, unsteady: seen.length > 0 && alone.length === 0 });
  }
  return { ok: results.every((r) => r.faults.length === 0), screens: results };
}
