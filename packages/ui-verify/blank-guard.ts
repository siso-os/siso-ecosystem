// DOM-attested blank guard: rejects near-single-colour screenshots at 0.995 by default,
// relaxing to 0.9995 ONLY when BOTH sides' DOM prove `textLength > 0 && landmarks.length > 0`.
import type { DecodedRgbaPng } from './bloodshot-adapter.ts';
import { decodePng } from './pixel-diff.ts';

export const DEFAULT_BLANK_THRESHOLD = 0.995;
export const DOM_ATTESTED_BLANK_THRESHOLD = 0.9995;

export interface DomAttestation {
  readonly textLength: number;
  readonly landmarks: readonly string[];
}

export interface BlankGuardSide {
  readonly image: Buffer | DecodedRgbaPng;
  readonly dom: DomAttestation;
  readonly label?: string;
}

export interface BlankGuardOptions {
  /** Base single-colour threshold without mutual DOM attestation. Default: 0.995. */
  readonly defaultThreshold?: number;
  /** Relaxed threshold allowed ONLY when both sides prove non-empty DOM text + landmarks. Default: 0.9995. */
  readonly attestedThreshold?: number;
}

export interface BlankGuardImageStats {
  readonly width: number;
  readonly height: number;
  readonly totalPixels: number;
  readonly dominantColor: readonly [number, number, number, number];
  readonly dominantCount: number;
  readonly dominantRatio: number;
}

export interface BlankGuardSideResult {
  readonly label: string;
  readonly ok: boolean;
  readonly stats: BlankGuardImageStats;
  readonly attested: boolean;
  readonly threshold: number;
  readonly reason?: string;
}

export interface BlankGuardPairResult {
  readonly ok: boolean;
  readonly bothAttested: boolean;
  readonly threshold: number;
  readonly baseline: BlankGuardSideResult;
  readonly candidate: BlankGuardSideResult;
  readonly violations: readonly string[];
}

/** True iff DOM proves non-empty rendered text AND at least one non-empty landmark. Fails closed on malformed input. */
export function hasDomAttestation(dom: DomAttestation | null | undefined): boolean {
  if (!dom) return false;
  if (typeof dom.textLength !== 'number' || !Number.isFinite(dom.textLength) || dom.textLength <= 0) {
    return false;
  }
  if (!Array.isArray(dom.landmarks) || dom.landmarks.length === 0) return false;
  return dom.landmarks.some((entry) => typeof entry === 'string' && entry.trim().length > 0);
}

/** Decodes a PNG buffer (or validates an already-decoded image) and measures exact dominant single-colour ratio. */
export function measureDominantColor(image: Buffer | DecodedRgbaPng): BlankGuardImageStats {
  const decoded = Buffer.isBuffer(image) ? decodePng(image) : image; // Chrome saves opaque pages as RGB
  const { width, height, data } = decoded;
  const totalPixels = width * height;
  if (width <= 0 || height <= 0 || data.length < totalPixels * 4) {
    throw new Error(`blank-guard: invalid RGBA image dimensions (${String(width)}x${String(height)}, ${String(data.length)} bytes)`);
  }

  const counts = new Map<number, number>();
  let dominantKey = 0;
  let dominantCount = 0;

  for (let i = 0; i < totalPixels * 4; i += 4) {
    const r = data[i] ?? 0;
    const g = data[i + 1] ?? 0;
    const b = data[i + 2] ?? 0;
    const a = data[i + 3] ?? 0;
    const key = ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
    const next = (counts.get(key) ?? 0) + 1;
    counts.set(key, next);
    if (next > dominantCount) {
      dominantCount = next;
      dominantKey = key;
    }
  }

  const dominantColor: readonly [number, number, number, number] = [
    (dominantKey >>> 24) & 0xff,
    (dominantKey >>> 16) & 0xff,
    (dominantKey >>> 8) & 0xff,
    dominantKey & 0xff,
  ];

  return {
    width,
    height,
    totalPixels,
    dominantColor,
    dominantCount,
    dominantRatio: dominantCount / totalPixels,
  };
}

function evaluateSide(
  label: string,
  stats: BlankGuardImageStats,
  attested: boolean,
  threshold: number,
): BlankGuardSideResult {
  const ok = stats.dominantRatio < threshold;
  if (ok) return { label, ok: true, stats, attested, threshold };
  const pct = (stats.dominantRatio * 100).toFixed(4);
  const limitPct = (threshold * 100).toFixed(4);
  const [r, g, b, a] = stats.dominantColor;
  return {
    label,
    ok: false,
    stats,
    attested,
    threshold,
    reason: `${label} is ${pct}% single colour rgba(${String(r)},${String(g)},${String(b)},${String(a)}) >= threshold ${limitPct}%`
      + (attested ? ' (even with DOM attestation)' : ' (DOM not attested on both sides)'),
  };
}

/**
 * Checks a baseline/candidate pair against the blank guard.
 * Threshold is 0.995 by default and is raised to 0.9995 ONLY when BOTH sides' DOM
 * prove `textLength > 0 && landmarks.length > 0`.
 */
export function checkBlankGuardPair(
  baseline: BlankGuardSide,
  candidate: BlankGuardSide,
  options: BlankGuardOptions = {},
): BlankGuardPairResult {
  const defaultThreshold = options.defaultThreshold ?? DEFAULT_BLANK_THRESHOLD;
  const attestedThreshold = options.attestedThreshold ?? DOM_ATTESTED_BLANK_THRESHOLD;
  const baseAttested = hasDomAttestation(baseline.dom);
  const candAttested = hasDomAttestation(candidate.dom);
  const bothAttested = baseAttested && candAttested;
  const threshold = bothAttested ? attestedThreshold : defaultThreshold;

  const baseStats = measureDominantColor(baseline.image);
  const candStats = measureDominantColor(candidate.image);
  const baseRes = evaluateSide(baseline.label ?? 'baseline', baseStats, baseAttested, threshold);
  const candRes = evaluateSide(candidate.label ?? 'candidate', candStats, candAttested, threshold);

  const violations: string[] = [];
  if (!baseRes.ok && baseRes.reason) violations.push(baseRes.reason);
  if (!candRes.ok && candRes.reason) violations.push(candRes.reason);

  return {
    ok: baseRes.ok && candRes.ok,
    bothAttested,
    threshold,
    baseline: baseRes,
    candidate: candRes,
    violations,
  };
}

/**
 * Single-side convenience check. Uses 0.995 by default; raises to 0.9995 ONLY when
 * `peerDom` is also supplied and BOTH `side.dom` and `peerDom` prove `textLength > 0 && landmarks.length > 0`.
 */
export function checkBlankGuard(
  side: BlankGuardSide,
  options: BlankGuardOptions & { readonly peerDom?: DomAttestation } = {},
): BlankGuardSideResult {
  const defaultThreshold = options.defaultThreshold ?? DEFAULT_BLANK_THRESHOLD;
  const attestedThreshold = options.attestedThreshold ?? DOM_ATTESTED_BLANK_THRESHOLD;
  const sideAttested = hasDomAttestation(side.dom);
  const peerAttested = hasDomAttestation(options.peerDom);
  const threshold = sideAttested && peerAttested ? attestedThreshold : defaultThreshold;
  const stats = measureDominantColor(side.image);
  return evaluateSide(side.label ?? 'capture', stats, sideAttested && peerAttested, threshold);
}
