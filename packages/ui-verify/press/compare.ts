// press/compare: two-build comparison reusing Bedrock's pixel-diff.ts (no second image comparer),
// exact step replay via walkTo, stability verdicting, and explicit accepted-differences ledger.
import { readFileSync } from 'node:fs';
import { isRecord, parseJson } from '../../contract/contract.api.ts';
import { openChrome, type Browser } from '../chrome.ts';
import { decodePng, diffImages, type DiffOptions, type DiffResult } from '../pixel-diff.ts';
import {
  DEFAULT_VIEWPORTS,
  pressAll,
  stepName,
  walkTo,
  type Limits,
  type PageTarget,
  type PressViewport,
  type SeenStep,
  type Slice,
  type Visitor,
} from './crawl.ts';
import { PressPage, type Screen, type Shot, type Target } from './page.ts';
import { assertLoopbackOrigin, type PressBlockPolicy } from './safety.ts';

export interface AcceptedDifference {
  readonly step: RegExp;
  readonly differs: RegExp;
  readonly why: string;
  readonly since: string;
  readonly until: string;
}

export interface DiffRow {
  readonly step: string;
  readonly page: PageTarget;
  readonly viewport: string;
  readonly path: readonly Target[];
  readonly differs: readonly string[];
  readonly pixelDiff?: {
    readonly perceptualMismatched: number;
    readonly perceptualPct: number;
    readonly rawMismatched: number;
    readonly refusals: readonly string[];
  } | undefined;
}

export interface AcceptedRow extends DiffRow {
  readonly why: string;
}

export type CompareVerdict =
  | { readonly is: 'same' }
  | { readonly is: 'different' | 'restless'; readonly why: readonly string[] };

export interface ComparePressOptions {
  readonly baselineUrl: string;
  readonly candidateUrl: string;
  readonly pages?: readonly (string | PageTarget)[] | undefined;
  readonly viewports?: readonly PressViewport[] | undefined;
  readonly limits?: Partial<Limits> | undefined;
  readonly slice?: Slice | undefined;
  readonly blockPolicy?: PressBlockPolicy | undefined;
  readonly accepted?: readonly AcceptedDifference[] | undefined;
  readonly diffOptions?: DiffOptions | undefined;
  /** Maximum perceptual pixel mismatch percentage still treated as equal (default 0). */
  readonly thresholdPct?: number | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly fixedNowMs?: number | undefined;
  readonly seed?: number | undefined;
  readonly openBrowser?: (() => Promise<Browser>) | undefined;
  readonly openVisitor?: ((origin: string, screen: Screen) => Promise<Visitor & { close(): Promise<void> }>) | undefined;
}

export interface ComparePressReport {
  readonly ok: boolean;
  readonly baselineUrl: string;
  readonly candidateUrl: string;
  readonly stepsCompared: number;
  readonly sameCount: number;
  readonly differentCount: number;
  readonly onPurposeCount: number;
  readonly unusedAcceptedCount: number;
  readonly diffs: readonly DiffRow[];
  readonly onPurpose: readonly AcceptedRow[];
  readonly unusedAccepted: readonly { readonly step: string; readonly differs: string; readonly why: string; readonly since: string; readonly until: string }[];
  readonly durationMs: number;
}

const NOT_THERE = 'a press on the way is not there';
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const DAY_MS = 86_400_000;
const ACCEPT_MAX_DAYS = 90;
/** Baseline faults that mean a step or page was never looked at, so the candidate was never compared there. */
const UNMEASURED_CODES: ReadonlySet<string> = new Set(['navigation-error', 'press-not-measured', 'zero-pressed', 'signed-out']);

/**
 * Parse an accepted-differences JSON file. Each entry needs a >= 20-char `why`, a PR/release `since` tag, and an `until`
 * date no more than 90 days ahead; an entry past `until` is refused, so nothing stays accepted without a fresh look.
 * `step` must match the whole step name and `differs` must match from the start of a difference.
 */
export function readAccepted(filePath: string, nowMs = Date.now()): AcceptedDifference[] {
  const parsed = parseJson(readFileSync(filePath, 'utf8'));
  if (!Array.isArray(parsed)) {
    throw new Error(`press: accepted file ${filePath} must be a JSON array`);
  }
  return parsed.map((raw) => {
    const r = isRecord(raw) ? raw : {};
    const why = str(r['why']);
    const since = str(r['since']);
    const until = str(r['until']);
    const step = str(r['step']);
    const differs = str(r['differs']);
    if (step === '' || differs === '' || why.length < 20 || !/^#\d+|^\d{4}-\d{2}-\d{2}/.test(since)) {
      throw new Error(
        `press: accepted difference requires step, differs, why (>= 20 chars), and since (#PR or YYYY-MM-DD): ${JSON.stringify(raw)}`,
      );
    }
    const untilMs = /^\d{4}-\d{2}-\d{2}$/.test(until) ? Date.parse(`${until}T00:00:00Z`) : Number.NaN;
    if (!Number.isFinite(untilMs)) {
      throw new Error(`press: accepted difference requires until (YYYY-MM-DD, at most ${String(ACCEPT_MAX_DAYS)} days ahead): ${JSON.stringify(raw)}`);
    }
    if (untilMs + DAY_MS <= nowMs) {
      throw new Error(`press: accepted difference expired on ${until}; look again and renew or remove it: ${JSON.stringify(raw)}`);
    }
    if (untilMs > nowMs + ACCEPT_MAX_DAYS * DAY_MS) {
      throw new Error(`press: accepted difference until ${until} is more than ${String(ACCEPT_MAX_DAYS)} days ahead: ${JSON.stringify(raw)}`);
    }
    return { step: new RegExp(`^(?:${step})$`), differs: new RegExp(`^(?:${differs})`), why, since, until };
  });
}

/** Partition diff rows into unexpected regressions (`wrong`), accepted intentional differences (`onPurpose`), and stale rules (`unused`). */
export function classifyAccepted(
  rows: readonly DiffRow[],
  accepted: readonly AcceptedDifference[],
): {
  readonly wrong: DiffRow[];
  readonly onPurpose: AcceptedRow[];
  readonly unused: AcceptedDifference[];
} {
  const used = new Set<AcceptedDifference>();
  const wrong: DiffRow[] = [];
  const onPurpose: AcceptedRow[] = [];
  for (const row of rows) {
    const matched = row.differs
      .filter((d) => !/^\d+ pixels/.test(d))
      .map((d) => accepted.find((a) => a.step.test(row.step) && a.differs.test(d)));
    if (matched.length === 0 || matched.includes(undefined)) {
      wrong.push(row);
      continue;
    }
    for (const a of matched) {
      if (a !== undefined) used.add(a);
    }
    const why = [...new Set(matched.map((a) => `${a?.why ?? ''} (${a?.since ?? ''})`))].join('; ');
    onPurpose.push({ ...row, why });
  }
  return { wrong, onPurpose, unused: accepted.filter((a) => !used.has(a)) };
}

/** Compare two shots of the same press step using Bedrock's `pixel-diff.ts` for visual comparison. */
export function compareShots(
  baseline: Shot,
  candidate: Shot,
  opts: { readonly diffOptions?: DiffOptions | undefined; readonly thresholdPct?: number | undefined } = {},
): { readonly differs: string[]; readonly pixelDiff?: DiffResult | undefined } {
  const differs: string[] = [];
  if (baseline.url !== candidate.url) {
    differs.push(`address ${baseline.url} / ${candidate.url}`);
  }
  if (baseline.sha.words !== candidate.sha.words) {
    differs.push('words');
  }

  let pixelDiff: DiffResult | undefined;
  if (baseline.png.length > 0 && candidate.png.length > 0) {
    if (baseline.sha.picture !== candidate.sha.picture) {
      const baseImg = decodePng(baseline.png);
      const candImg = decodePng(candidate.png);
      pixelDiff = diffImages(baseImg, candImg, opts.diffOptions);
      const threshold = opts.thresholdPct ?? 0;
      if (pixelDiff.refusals.length > 0) {
        differs.push(`picture (${pixelDiff.refusals.join(', ')})`);
      } else if (pixelDiff.perceptualMismatched > 0 && pixelDiff.perceptualPct > threshold) {
        differs.push(`picture (${String(pixelDiff.perceptualMismatched)} perceptual px, ${pixelDiff.perceptualPct.toFixed(3)}%)`);
      }
    }
  } else if (baseline.sha.picture !== candidate.sha.picture) {
    differs.push('picture');
  }

  for (const req of baseline.requests) {
    if (!candidate.requests.includes(req)) differs.push(`no longer asks ${req.slice(0, 200)}`);
  }
  for (const req of candidate.requests) {
    if (!baseline.requests.includes(req)) differs.push(`newly asks ${req.slice(0, 200)}`);
  }
  for (const err of candidate.errors) {
    if (!baseline.errors.includes(err)) differs.push(`new error ${err.slice(0, 200)}`);
  }
  // A request the page quietly swallows still fails: words and pixels can match while the data behind them is gone.
  const failKey = (f: Shot['failedRequests'][number]): string =>
    `${f.method} ${f.url} (${f.status !== undefined ? `HTTP ${String(f.status)}` : (f.errorText ?? 'failed')})`;
  const baseFails = new Set(baseline.failedRequests.map(failKey));
  for (const fail of new Set(candidate.failedRequests.map(failKey))) {
    if (!baseFails.has(fail)) differs.push(`newly fails ${fail.slice(0, 200)}`);
  }

  return { differs, ...(pixelDiff === undefined ? {} : { pixelDiff }) };
}

/** Multi-look stability verdict between baseline looks and candidate looks of the same step. */
export function compareVerdict(
  before: readonly (Shot | null)[],
  after: readonly (Shot | null)[],
  opts: { readonly diffOptions?: DiffOptions | undefined; readonly thresholdPct?: number | undefined } = {},
): CompareVerdict {
  const b = before.filter((s): s is Shot => s !== null);
  const a = after.filter((s): s is Shot => s !== null);
  const last = a.at(-1);
  const old = b.at(-1);
  if (last === undefined || old === undefined) {
    return { is: old !== undefined && b.length === before.length ? 'different' : 'restless', why: [NOT_THERE] };
  }
  if (b.some((x) => a.some((y) => compareShots(x, y, opts).differs.length === 0))) {
    return { is: 'same' };
  }
  const normalize = (d: string): string => (d.startsWith('address') ? 'address' : d.startsWith('picture') ? 'picture' : d);
  const selfMoves = new Set<string>();
  for (const x of b) {
    for (const y of b) {
      for (const d of compareShots(x, y, opts).differs) selfMoves.add(normalize(d));
    }
  }
  const why = compareShots(old, last, opts).differs;
  const sure = why.filter((d) => !selfMoves.has(normalize(d)));
  if (sure.length > 0) return { is: 'different', why: sure };
  const met = b.some((x) => x.url === last.url)
    && b.some((x) => x.sha.words === last.sha.words)
    && b.some((x) => x.sha.picture === last.sha.picture);
  return met ? { is: 'same' } : { is: 'restless', why };
}

/** Crawl `baselineUrl`, replay the exact same press paths on `candidateUrl`, and compare using `pixel-diff.ts`. */
export async function comparePress(opts: ComparePressOptions): Promise<ComparePressReport> {
  const started = performance.now();
  assertLoopbackOrigin(opts.baselineUrl, opts.env);
  const candOrigin = assertLoopbackOrigin(opts.candidateUrl, opts.env);
  const viewports = opts.viewports !== undefined && opts.viewports.length > 0 ? opts.viewports : DEFAULT_VIEWPORTS;

  const baselineSteps: SeenStep[] = [];
  const baselineReport = await pressAll({
    url: opts.baselineUrl,
    pages: opts.pages,
    viewports,
    limits: opts.limits,
    slice: opts.slice,
    blockPolicy: opts.blockPolicy,
    env: opts.env,
    fixedNowMs: opts.fixedNowMs,
    seed: opts.seed,
    openBrowser: opts.openBrowser,
    openVisitor: opts.openVisitor,
    onSeen: (seen) => { baselineSteps.push(seen); },
  });

  const vpByLabel = new Map<string, PressViewport>();
  for (const vp of viewports) {
    const dims = `${String(vp.width)}x${String(vp.height)}`;
    const lbl = vp.name !== undefined && vp.name !== '' ? `${vp.name} (${dims})` : dims;
    vpByLabel.set(lbl, vp);
  }

  const rawDiffs: DiffRow[] = [];
  let sameCount = 0;
  for (const f of baselineReport.faults) {
    if (!UNMEASURED_CODES.has(f.code)) continue;
    const differs = [`not measured on baseline: ${f.code} (${f.detail.slice(0, 200)})`];
    rawDiffs.push({ step: f.step, page: f.page, viewport: f.viewport, path: f.path, differs });
  }

  let browser: Browser | null = null;
  try {
    if (opts.openVisitor === undefined) {
      browser = await (opts.openBrowser ?? (() => openChrome(undefined, 30_000, ['--disable-gpu-compositing', '--num-raster-threads=1', '--disable-features=BackForwardCache'])))();
    }
    const byViewport = new Map<string, SeenStep[]>();
    for (const s of baselineSteps) {
      const bucket = byViewport.get(s.viewport) ?? [];
      bucket.push(s);
      byViewport.set(s.viewport, bucket);
    }
    for (const [vpLabel, steps] of byViewport) {
      const vp = vpByLabel.get(vpLabel) ?? viewports[0] ?? { width: 1280, height: 800, mobile: false };
      const screen: Screen = { width: vp.width, height: vp.height, mobile: vp.mobile === true };
      const tab = opts.openVisitor !== undefined
        ? await opts.openVisitor(candOrigin.origin, screen)
        : await (async (): Promise<PressPage> => {
          if (browser === null) throw new Error('press: browser was not initialized');
          return PressPage.open(browser, candOrigin.origin, screen, {
            fixedNowMs: opts.fixedNowMs,
            seed: opts.seed,
            env: opts.env,
          });
        })();
      try {
        for (const baseStep of steps) {
          const ok = await walkTo(tab, { page: baseStep.page, presses: baseStep.presses });
          const step = stepName({ page: baseStep.page, presses: baseStep.presses });
          if (!ok) {
            rawDiffs.push({
              step,
              page: baseStep.page,
              viewport: vpLabel,
              path: baseStep.presses,
              differs: [NOT_THERE],
            });
            continue;
          }
          const candShot = await tab.shot();
          const cmp = compareShots(baseStep.shot, candShot, {
            diffOptions: opts.diffOptions,
            thresholdPct: opts.thresholdPct,
          });
          if (cmp.differs.length === 0) {
            sameCount++;
          } else {
            rawDiffs.push({
              step,
              page: baseStep.page,
              viewport: vpLabel,
              path: baseStep.presses,
              differs: cmp.differs,
              ...(cmp.pixelDiff === undefined ? {} : {
                pixelDiff: {
                  perceptualMismatched: cmp.pixelDiff.perceptualMismatched,
                  perceptualPct: cmp.pixelDiff.perceptualPct,
                  rawMismatched: cmp.pixelDiff.rawMismatched,
                  refusals: cmp.pixelDiff.refusals,
                },
              }),
            });
          }
        }
      } finally {
        await tab.close();
      }
    }
  } finally {
    if (browser !== null) await browser.close();
  }

  const classified = classifyAccepted(rawDiffs, opts.accepted ?? []);
  return {
    ok: classified.wrong.length === 0 && baselineSteps.length > 0,
    baselineUrl: opts.baselineUrl,
    candidateUrl: opts.candidateUrl,
    stepsCompared: baselineSteps.length,
    sameCount,
    differentCount: classified.wrong.length,
    onPurposeCount: classified.onPurpose.length,
    unusedAcceptedCount: classified.unused.length,
    diffs: classified.wrong,
    onPurpose: classified.onPurpose,
    unusedAccepted: classified.unused.map((u) => ({
      step: u.step.source,
      differs: u.differs.source,
      why: u.why,
      since: u.since,
      until: u.until,
    })),
    durationMs: Math.round(performance.now() - started),
  };
}
