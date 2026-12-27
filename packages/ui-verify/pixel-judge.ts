// pixel-judge: pure visual + DOM landmark verdict judge (no browser, no disk I/O).
// Combines pixel-diff vacuity refusal (VACUOUS_BLANK_SCREEN / VACUOUS_STUB / DIMENSION_MISMATCH),
// perceptual mismatch threshold, DOM landmark geometry/style drift, and page health / off-loopback
// network refusal into a deterministic PASS | FAIL verdict with sorted machine-readable reason codes.
import { createHash } from 'node:crypto';
import { classifyOrigin } from './dev-fuzz-guard.ts';
import {
  diffImages,
  dominantShare,
  type DiffResult,
  type PixelRefusal,
  type RgbaImage,
} from './pixel-diff.ts';

export interface LayoutLandmark {
  readonly key: string;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly color: string;
  readonly background: string;
}

export interface LayoutProbe {
  readonly textLength: number;
  readonly scrollWidth: number;
  readonly clientWidth: number;
  readonly brokenImages: readonly string[];
  readonly landmarks: readonly LayoutLandmark[];
}

export interface PageHealthEvents {
  readonly consoleErrors: readonly string[];
  readonly pageErrors: readonly string[];
  readonly offLoopback: readonly string[];
  readonly navError: string;
  /** The page never produced two consecutive identical settled screenshots. */
  readonly unstable: boolean;
  /** Optional full list of observed request URLs; any non-loopback HTTP(S)/invalid URL fails closed. */
  readonly observedRequests?: readonly string[] | undefined;
}

export type HealthIssueCode =
  | 'NAVIGATION_FAILED'
  | 'EMPTY_TEXT'
  | 'HORIZONTAL_OVERFLOW'
  | 'BROKEN_IMAGE'
  | 'CONSOLE_ERROR'
  | 'PAGE_ERROR'
  | 'OFF_LOOPBACK_REQUEST'
  | 'UNSTABLE_RENDER';

export type LandmarkIssueCode =
  | 'LANDMARK_SHIFT'
  | 'LANDMARK_MISSING'
  | 'LANDMARK_COLLAPSED'
  | 'LANDMARK_ADDED'
  | 'LANDMARK_STYLE';

export type PixelJudgeReasonCode =
  | PixelRefusal
  | 'RAW_PIXEL_MISMATCH'
  | 'PIXEL_DIFF_OVER_THRESHOLD'
  | HealthIssueCode
  | LandmarkIssueCode;

export interface PixelJudgeIssue<C extends string = PixelJudgeReasonCode> {
  readonly code: C;
  readonly detail: string;
}

export interface PixelJudgeOptions {
  /** Require zero raw RGBA byte differences in addition to perceptual threshold checks. */
  readonly exact?: boolean | undefined;
  /** Highest passing perceptual mismatch in percent of pixels (default 0.5). */
  readonly thresholdPct?: number | undefined;
  /** Maximum permitted landmark position/size delta in pixels before LANDMARK_SHIFT (default 0). */
  readonly landmarkTolerancePx?: number | undefined;
  /** YIQ colour distance threshold, 0..1 (default 0.1). */
  readonly yiqThreshold?: number | undefined;
}

export interface JudgeSide {
  readonly label: string;
  readonly image: RgbaImage;
  readonly probe: LayoutProbe;
  readonly health: readonly PixelJudgeIssue<HealthIssueCode>[];
}

export interface JudgeSideInput {
  readonly label: string;
  readonly image: RgbaImage;
  readonly probe: LayoutProbe;
  readonly events?: Partial<PageHealthEvents> | undefined;
}

export type PixelJudgeVerdict = 'PASS' | 'FAIL';

export interface PixelJudgeFinding {
  readonly code: PixelJudgeReasonCode;
  readonly detail: string;
}

export interface BlankVerdict {
  readonly blank: boolean;
  readonly dominantPct: number;
  readonly textLength: number;
  readonly landmarks: number;
  readonly why: string;
}

export interface PixelJudgement {
  readonly verdict: PixelJudgeVerdict;
  /** Distinct failure codes sorted lexicographically (empty on PASS). */
  readonly reasons: readonly PixelJudgeReasonCode[];
  readonly findings: readonly PixelJudgeFinding[];
  readonly diff: DiffResult;
  readonly baselineSha256: string;
  readonly candidateSha256: string;
}

export const DEFAULT_THRESHOLD_PCT = 0.5;
/** Pixel-only blank floor: above 99.5% one colour a screen without DOM attestation is refused as blank. */
export const BLANK_SHARE = 0.995;
/** Sparse DOM-attested blank floor: even with text + visible landmarks, >99.95% one colour is refused as blank. */
export const SPARSE_BLANK_SHARE = 0.9995;

export const EMPTY_LAYOUT_PROBE: LayoutProbe = {
  textLength: 0,
  scrollWidth: 0,
  clientWidth: 0,
  brokenImages: [],
  landmarks: [],
};

export const EMPTY_PAGE_EVENTS: PageHealthEvents = {
  consoleErrors: [],
  pageErrors: [],
  offLoopback: [],
  navError: '',
  unstable: false,
};

/** Self-contained ES2020 DOM layout & health fingerprint script for browser evaluation. */
export const LAYOUT_PROBE_SCRIPT = `(() => {
  const SEL = '[data-testid],h1,h2,h3,h4,button,input,select,textarea,a[href],[role="button"],nav,main,header,footer,img';
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return null;
    const cs = getComputedStyle(el);
    if (cs.visibility === 'hidden' || cs.display === 'none' || Number(cs.opacity) === 0) return null;
    return { r, cs };
  };
  const counts = new Map();
  const landmarks = [];
  for (const el of document.querySelectorAll(SEL)) {
    const v = visible(el);
    if (!v || landmarks.length >= 400) continue;
    const id = el.getAttribute('data-testid');
    const label = (el.getAttribute('aria-label') || el.getAttribute('name') || el.getAttribute('alt') || el.textContent || '')
      .trim().replace(/\\s+/g, ' ').slice(0, 40);
    const base = id ? 'testid:' + id : el.tagName.toLowerCase() + ':' + label;
    const n = counts.get(base) || 0;
    counts.set(base, n + 1);
    landmarks.push({
      key: n ? base + '#' + n : base,
      x: Math.round(v.r.left + scrollX),
      y: Math.round(v.r.top + scrollY),
      width: Math.round(v.r.width),
      height: Math.round(v.r.height),
      color: v.cs.color,
      background: v.cs.backgroundColor,
    });
  }
  const broken = [];
  for (const img of document.images) {
    if (img.getAttribute('src') && img.complete && img.naturalWidth === 0) {
      broken.push(img.currentSrc || img.src || '(no src)');
    }
  }
  const de = document.documentElement;
  const body = document.body;
  return JSON.stringify({
    textLength: body ? body.innerText.trim().length : 0,
    scrollWidth: Math.max(de.scrollWidth, body ? body.scrollWidth : 0),
    clientWidth: de.clientWidth,
    brokenImages: broken,
    landmarks,
  });
})()`;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

const asString = (v: unknown): string => (typeof v === 'string' ? v : '');
const asFinite = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const asStringList = (v: unknown): string[] => (Array.isArray(v) ? v.map(asString).filter((s) => s !== '') : []);

function parseLayoutProbeObject(raw: unknown): LayoutProbe {
  if (!isRecord(raw)) return EMPTY_LAYOUT_PROBE;
  const rawLandmarks = Array.isArray(raw['landmarks']) ? raw['landmarks'] : [];
  const landmarks: LayoutLandmark[] = [];
  for (const entry of rawLandmarks) {
    if (!isRecord(entry)) continue;
    const key = asString(entry['key']);
    if (key === '') continue;
    landmarks.push({
      key,
      x: asFinite(entry['x']),
      y: asFinite(entry['y']),
      width: asFinite(entry['width']),
      height: asFinite(entry['height']),
      color: asString(entry['color']),
      background: asString(entry['background']),
    });
  }
  return {
    textLength: asFinite(raw['textLength']),
    scrollWidth: asFinite(raw['scrollWidth']),
    clientWidth: asFinite(raw['clientWidth']),
    brokenImages: asStringList(raw['brokenImages']),
    landmarks,
  };
}

/** Narrow a browser probe JSON string into a LayoutProbe (missing fields default to empty, never to a pass). */
export function parseLayoutProbe(json: string): LayoutProbe {
  const parsed: unknown = JSON.parse(json);
  return parseLayoutProbeObject(parsed);
}

function parsePageHealthEventsObject(raw: unknown): PageHealthEvents {
  if (!isRecord(raw)) return EMPTY_PAGE_EVENTS;
  const observed = Array.isArray(raw['observedRequests']) ? asStringList(raw['observedRequests']) : undefined;
  return {
    consoleErrors: asStringList(raw['consoleErrors']),
    pageErrors: asStringList(raw['pageErrors']),
    offLoopback: asStringList(raw['offLoopback']),
    navError: asString(raw['navError']),
    unstable: raw['unstable'] === true,
    ...(observed !== undefined ? { observedRequests: observed } : {}),
  };
}

/** Parse a JSON probe payload: accepts either `{ probe, events? }` or a bare `LayoutProbe` object. */
export function parseJudgeProbePayload(json: string): {
  readonly probe: LayoutProbe;
  readonly events: PageHealthEvents;
} {
  const parsed: unknown = JSON.parse(json);
  if (isRecord(parsed) && 'probe' in parsed) {
    return {
      probe: parseLayoutProbeObject(parsed['probe']),
      events: parsePageHealthEventsObject(parsed['events']),
    };
  }
  return {
    probe: parseLayoutProbeObject(parsed),
    events: EMPTY_PAGE_EVENTS,
  };
}

const LOCAL_INLINE_SCHEME = /^(?:data|blob|about):/i;

/** Filter observed network URLs down to off-loopback destinations that violate loopback isolation. */
export function findOffLoopbackUrls(urls: readonly string[]): string[] {
  const violations: string[] = [];
  for (const raw of urls) {
    const trimmed = raw.trim();
    if (trimmed === '' || LOCAL_INLINE_SCHEME.test(trimmed)) continue;
    const origin = classifyOrigin(trimmed);
    if (origin.kind !== 'loopback') violations.push(trimmed);
  }
  return violations;
}

/** Every standalone health defect on a single rendered page, regardless of what it is compared against. */
export function healthIssues(probe: LayoutProbe, events: PageHealthEvents): PixelJudgeIssue<HealthIssueCode>[] {
  const out: PixelJudgeIssue<HealthIssueCode>[] = [];
  if (events.unstable) {
    out.push({ code: 'UNSTABLE_RENDER', detail: 'two consecutive settled screenshots never matched' });
  }
  if (events.navError !== '') {
    out.push({ code: 'NAVIGATION_FAILED', detail: events.navError });
  }
  if (probe.textLength <= 0) {
    out.push({ code: 'EMPTY_TEXT', detail: 'the page shows no visible text' });
  }
  if (probe.scrollWidth > probe.clientWidth) {
    out.push({
      code: 'HORIZONTAL_OVERFLOW',
      detail: `scrollWidth ${probe.scrollWidth} > clientWidth ${probe.clientWidth}`,
    });
  }
  for (const src of probe.brokenImages) out.push({ code: 'BROKEN_IMAGE', detail: src });
  for (const e of events.consoleErrors) out.push({ code: 'CONSOLE_ERROR', detail: e });
  for (const e of events.pageErrors) out.push({ code: 'PAGE_ERROR', detail: e });

  const offLoopbackSeen = new Set<string>();
  for (const u of events.offLoopback) {
    if (u === '' || offLoopbackSeen.has(u)) continue;
    offLoopbackSeen.add(u);
    out.push({ code: 'OFF_LOOPBACK_REQUEST', detail: u });
  }
  if (events.observedRequests !== undefined) {
    for (const u of findOffLoopbackUrls(events.observedRequests)) {
      if (offLoopbackSeen.has(u)) continue;
      offLoopbackSeen.add(u);
      out.push({ code: 'OFF_LOOPBACK_REQUEST', detail: u });
    }
  }
  return out;
}

/** Compare DOM landmark geometry and colours between baseline and candidate probes. */
export function landmarkDiffs(
  baseline: LayoutProbe,
  candidate: LayoutProbe,
  tolerancePx = 0,
): PixelJudgeIssue<LandmarkIssueCode>[] {
  const out: PixelJudgeIssue<LandmarkIssueCode>[] = [];
  const cand = new Map(candidate.landmarks.map((l) => [l.key, l]));
  const seen = new Set<string>();
  for (const b of baseline.landmarks) {
    const c = cand.get(b.key);
    seen.add(b.key);
    if (c === undefined) {
      out.push({ code: 'LANDMARK_MISSING', detail: `${b.key} at ${b.x},${b.y}` });
      continue;
    }
    if (c.width <= 0 || c.height <= 0) {
      out.push({
        code: 'LANDMARK_COLLAPSED',
        detail: `${b.key}: ${b.width}x${b.height} -> ${c.width}x${c.height}`,
      });
    } else {
      const moved = Math.max(
        Math.abs(b.x - c.x),
        Math.abs(b.y - c.y),
        Math.abs(b.width - c.width),
        Math.abs(b.height - c.height),
      );
      if (moved > tolerancePx) {
        out.push({
          code: 'LANDMARK_SHIFT',
          detail: `${b.key}: ${b.x},${b.y} ${b.width}x${b.height} -> ${c.x},${c.y} ${c.width}x${c.height}`,
        });
      }
    }
    if (b.color !== c.color || b.background !== c.background) {
      out.push({
        code: 'LANDMARK_STYLE',
        detail: `${b.key}: ${b.color} on ${b.background} -> ${c.color} on ${c.background}`,
      });
    }
  }
  for (const c of candidate.landmarks) {
    if (!seen.has(c.key)) {
      out.push({ code: 'LANDMARK_ADDED', detail: `${c.key} at ${c.x},${c.y}` });
    }
  }
  return out;
}

const hasVisibleLandmark = (probe: LayoutProbe): boolean =>
  probe.landmarks.some((l) => l.width > 0 && l.height > 0);

const attested = (probe: LayoutProbe): boolean => probe.textLength > 0 && hasVisibleLandmark(probe);

/** Blank floor for a pair: sparse ceiling only when BOTH sides' DOMs attest visible text and landmarks. */
export function pairBlankShare(a: LayoutProbe, b: LayoutProbe): number {
  return attested(a) && attested(b) ? SPARSE_BLANK_SHARE : BLANK_SHARE;
}

/** Whether a single screen is blank by both pixel dominance and DOM attestation. */
export function blankVerdict(image: RgbaImage, probe: LayoutProbe): BlankVerdict {
  const share = dominantShare(image);
  const limit = attested(probe) ? SPARSE_BLANK_SHARE : BLANK_SHARE;
  const dominantPct = Math.round(share * 1_000_000) / 10_000;
  const blank = image.width * image.height <= 1 || share > limit;
  const limitPct = Math.round(limit * 1_000_000) / 10_000;
  const isAttested = attested(probe);
  const blankNote = isAttested
    ? ' (even for a DOM-attested sparse screen)'
    : ' and the DOM shows no visible text and landmark';
  const passNote = isAttested && share > BLANK_SHARE ? ' (sparse, DOM-attested)' : '';
  const why = blank
    ? `${dominantPct}% one colour > ${limitPct}%${blankNote}`
    : `${dominantPct}% one colour <= ${limitPct}%${passNote}`;
  return { blank, dominantPct, textLength: probe.textLength, landmarks: probe.landmarks.length, why };
}

/** Compression-independent SHA-256 fingerprint of raw RGBA pixels (`WxH:<bytes>`). */
export function pixelSha256(image: RgbaImage): string {
  return createHash('sha256').update(`${image.width}x${image.height}:`).update(image.data).digest('hex');
}

/** Build a JudgeSide by evaluating page health issues against the supplied probe and events. */
export function makeJudgeSide(input: JudgeSideInput): JudgeSide {
  const events: PageHealthEvents = {
    consoleErrors: input.events?.consoleErrors ?? [],
    pageErrors: input.events?.pageErrors ?? [],
    offLoopback: input.events?.offLoopback ?? [],
    navError: input.events?.navError ?? '',
    unstable: input.events?.unstable ?? false,
    ...(input.events?.observedRequests !== undefined ? { observedRequests: input.events.observedRequests } : {}),
  };
  return {
    label: input.label,
    image: input.image,
    probe: input.probe,
    health: healthIssues(input.probe, events),
  };
}

/** Evaluate baseline vs candidate across vacuity, perceptual diff, page health, and DOM landmarks. */
export function judgePixels(baseline: JudgeSide, candidate: JudgeSide, opts: PixelJudgeOptions = {}): PixelJudgement {
  const thresholdPct = opts.thresholdPct ?? DEFAULT_THRESHOLD_PCT;
  const blankShare = pairBlankShare(baseline.probe, candidate.probe);
  const diff = diffImages(baseline.image, candidate.image, {
    exact: opts.exact === true,
    yiqThreshold: opts.yiqThreshold ?? 0.1,
    blankShare,
  });
  const findings: PixelJudgeFinding[] = [];
  for (const code of diff.refusals) {
    findings.push({ code, detail: diff.details.join('; ') });
  }
  if (opts.exact === true && diff.refusals.length === 0 && diff.rawMismatched > 0) {
    findings.push({ code: 'RAW_PIXEL_MISMATCH', detail: `${diff.rawMismatched} pixel(s) differ in RGBA` });
  }
  if (diff.refusals.length === 0 && diff.perceptualPct > thresholdPct) {
    const box = diff.bbox;
    const where = box !== null ? ` in ${box.width}x${box.height} at ${box.x},${box.y}` : '';
    findings.push({
      code: 'PIXEL_DIFF_OVER_THRESHOLD',
      detail: `${diff.perceptualPct}% perceptual mismatch > ${thresholdPct}%${where}`,
    });
  }
  for (const side of [baseline, candidate]) {
    for (const h of side.health) {
      findings.push({ code: h.code, detail: `${side.label}: ${h.detail}` });
    }
  }
  for (const l of landmarkDiffs(baseline.probe, candidate.probe, opts.landmarkTolerancePx ?? 0)) {
    findings.push(l);
  }
  const reasons = [...new Set(findings.map((f) => f.code))].toSorted((a, b) => a.localeCompare(b));
  return {
    verdict: findings.length === 0 ? 'PASS' : 'FAIL',
    reasons,
    findings,
    diff,
    baselineSha256: pixelSha256(baseline.image),
    candidateSha256: pixelSha256(candidate.image),
  };
}

/** Format a concise single-header + findings report for CLI output. */
export function formatPixelJudgement(judgement: PixelJudgement): string {
  const { verdict, reasons, findings, diff } = judgement;
  const head =
    `${verdict} siso-ui pixel-judge (${diff.width}x${diff.height}): ` +
    `perceptual=${diff.perceptualPct}% raw=${diff.rawMismatchPct}% aa=${diff.antialiased} ` +
    `reasons=[${reasons.join(',')}]`;
  if (findings.length === 0) return `${head}\n`;
  const lines = findings.map((f) => `  - ${f.code}: ${f.detail}`);
  return `${head}\n${lines.join('\n')}\n`;
}
