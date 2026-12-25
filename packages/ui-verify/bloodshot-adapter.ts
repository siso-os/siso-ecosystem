// bloodshot-adapter: fail-closed adapter for MIT SphericalKat/bloodshot v0.1.0
// (Oklab perceptual diff, reference-free WCAG/clip/alignment lint, and frame-sequence flash/stutter QA).
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import { inflateSync } from 'node:zlib';
import { isRecord, parseJson } from '../contract/contract.api.ts';
import type { GateExit } from './ui-gate.ts';

export type BloodshotTarget = 'linux-x86_64' | 'linux-arm64' | 'macos-arm64';

export interface BloodshotReleaseAsset {
  readonly archive: string;
  readonly url: string;
  readonly sha256: string;
}

export interface BloodshotReleaseManifest {
  readonly repo: string;
  readonly version: string;
  readonly license: string;
  readonly assets: Readonly<Record<BloodshotTarget, BloodshotReleaseAsset>>;
}

export const BLOODSHOT_RELEASE: BloodshotReleaseManifest = {
  repo: 'SphericalKat/bloodshot',
  version: '0.1.0',
  license: 'MIT',
  assets: {
    'linux-x86_64': {
      archive: 'bloodshot-0.1.0-linux-x86_64.tar.gz',
      url: 'https://github.com/SphericalKat/bloodshot/releases/download/v0.1.0/bloodshot-0.1.0-linux-x86_64.tar.gz',
      sha256: '824e50e73b5b92699be8ab2727fdb169c12021c4831177d13c36a46bdd8d90e2',
    },
    'linux-arm64': {
      archive: 'bloodshot-0.1.0-linux-arm64.tar.gz',
      url: 'https://github.com/SphericalKat/bloodshot/releases/download/v0.1.0/bloodshot-0.1.0-linux-arm64.tar.gz',
      sha256: 'c60d9aa0b7ddd83488677a68d7f803844212c44a9dfc347f1dc1832a492740c0',
    },
    'macos-arm64': {
      archive: 'bloodshot-0.1.0-macos-arm64.tar.gz',
      url: 'https://github.com/SphericalKat/bloodshot/releases/download/v0.1.0/bloodshot-0.1.0-macos-arm64.tar.gz',
      sha256: '42e7654da93ce8a8da456c99687933dd591233df68e8b55659ceb7ad469b909c',
    },
  },
};

export interface BloodshotLookupOptions {
  readonly bin?: string | undefined;
  readonly expectedSha256?: string | undefined;
  readonly cacheDir?: string | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly home?: string | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  readonly arch?: string | undefined;
}

export type BloodshotBinaryLookup =
  | {
      readonly ok: true;
      readonly path: string;
      readonly sha256: string;
      readonly source: 'explicit' | 'env' | 'cache' | 'local-bin' | 'path';
    }
  | {
      readonly ok: false;
      readonly reason: 'missing' | 'sha256-mismatch' | 'invalid-sha256';
      readonly path: string | null;
      readonly actualSha256: string | null;
      readonly expectedSha256: string | null;
      readonly searched: readonly string[];
      readonly message: string;
    };

export interface BloodshotMask {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly label?: string | undefined;
}

export interface BloodshotBox {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface BloodshotDiffOptions extends BloodshotLookupOptions {
  readonly maxDeltaE?: number | undefined;
  readonly maxMismatchPct?: number | undefined;
  readonly masks?: readonly BloodshotMask[] | undefined;
  readonly maxShift?: number | undefined;
  readonly outDiff?: string | undefined;
  readonly outSideBySide?: string | undefined;
  readonly outCropsDir?: string | undefined;
  readonly timeoutMs?: number | undefined;
}

export interface BloodshotLintOptions extends BloodshotLookupOptions {
  readonly minContrast?: number | undefined;
  readonly expectTheme?: 'dark' | 'light' | undefined;
  readonly expectBg?: string | undefined;
  readonly outAnnotated?: string | undefined;
  readonly timeoutMs?: number | undefined;
}

export interface BloodshotSequenceOptions extends BloodshotLookupOptions {
  readonly expectChange?: boolean | undefined;
  readonly flashThreshold?: number | undefined;
  readonly stutterFrames?: number | undefined;
  readonly timeoutMs?: number | undefined;
}

export interface BloodshotDiffReport {
  readonly passed: boolean;
  readonly meanDeltaE: number;
  readonly maxDeltaE: number;
  readonly mismatchPct: number;
  readonly changedPixels: number;
  readonly totalPixels: number;
  readonly shiftX: number;
  readonly shiftY: number;
  readonly regions: readonly BloodshotBox[];
}

export interface BloodshotLintFinding {
  readonly rule: string;
  readonly severity: string;
  readonly message: string;
  readonly measured: number | null;
  readonly threshold: number | null;
  readonly box: BloodshotBox | null;
}

export interface BloodshotLintReport {
  readonly passed: boolean;
  readonly findings: readonly BloodshotLintFinding[];
}

export interface BloodshotSequenceFinding {
  readonly rule: string;
  readonly severity: string;
  readonly message: string;
  readonly startFrame: number;
  readonly endFrame: number;
  readonly measured: number | null;
  readonly threshold: number | null;
}

export interface BloodshotSequenceReport {
  readonly passed: boolean;
  readonly frameCount: number;
  readonly findings: readonly BloodshotSequenceFinding[];
}

export interface BloodshotGateResult<TReport> {
  readonly exit: GateExit;
  readonly tool: 'bloodshot-diff' | 'bloodshot-lint' | 'bloodshot-sequence';
  readonly checked: number;
  readonly findings: readonly string[];
  readonly launched: boolean;
  readonly binaryPath: string | null;
  readonly binarySha256: string | null;
  readonly report: TReport | null;
}

export interface DecodedRgbaPng {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8Array;
}

const SHA256_RE = /^[0-9a-f]{64}$/i;
const HEX_COLOR_RE = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;
const PNG_MAGIC = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

/** Maps Node platform+arch to the published bloodshot release asset key, or null if unsupported. */
export function bloodshotTargetKey(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): BloodshotTarget | null {
  if (platform === 'linux' && arch === 'x64') return 'linux-x86_64';
  if (platform === 'linux' && arch === 'arm64') return 'linux-arm64';
  if (platform === 'darwin' && arch === 'arm64') return 'macos-arm64';
  return null;
}

function isRegularFile(filePath: string): boolean {
  if (!existsSync(filePath)) return false;
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function sha256OfFile(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function installHintFor(target: BloodshotTarget | null): string {
  const asset = target === null ? BLOODSHOT_RELEASE.assets['linux-x86_64'] : BLOODSHOT_RELEASE.assets[target];
  return `install bloodshot v${BLOODSHOT_RELEASE.version} (${asset.url}, sha256=${asset.sha256}) into ~/.local/bin/bloodshot`;
}

/**
 * Deterministic binary lookup for SphericalKat/bloodshot v0.1.0 with optional SHA256 pin verification.
 * Order: explicit opts.bin -> $SISO_BLOODSHOT_BIN -> cached release dir -> ~/.local/bin/bloodshot -> $PATH.
 */
export function resolveBloodshotBinary(opts: BloodshotLookupOptions = {}): BloodshotBinaryLookup {
  const env = opts.env ?? process.env;
  const home = opts.home ?? homedir();
  const platform = opts.platform ?? process.platform;
  const arch = opts.arch ?? process.arch;
  const target = bloodshotTargetKey(platform, arch);
  const rawExpected = opts.expectedSha256 ?? env['SISO_BLOODSHOT_SHA256'];
  const expected = rawExpected !== undefined && rawExpected.trim() !== '' ? rawExpected.trim().toLowerCase() : null;
  if (expected !== null && !SHA256_RE.test(expected)) {
    return {
      ok: false,
      reason: 'invalid-sha256',
      path: null,
      actualSha256: null,
      expectedSha256: expected,
      searched: [],
      message: `bloodshot: expectedSha256 must be 64 hex chars (got "${expected}")`,
    };
  }

  const candidates: Array<{ readonly path: string; readonly source: 'explicit' | 'env' | 'cache' | 'local-bin' | 'path' }> = [];
  if (opts.bin !== undefined && opts.bin.trim() !== '') {
    candidates.push({ path: opts.bin, source: 'explicit' });
  } else {
    const fromEnv = env['SISO_BLOODSHOT_BIN']?.trim() ?? '';
    if (fromEnv !== '') candidates.push({ path: fromEnv, source: 'env' });
    const cacheRoot = opts.cacheDir ?? env['SISO_BIN_CACHE'] ?? join(home, '.cache', 'siso', 'bin');
    if (target !== null) {
      candidates.push({ path: join(cacheRoot, 'bloodshot', `v${BLOODSHOT_RELEASE.version}`, target, 'bloodshot'), source: 'cache' });
    }
    candidates.push({ path: join(home, '.local', 'bin', 'bloodshot'), source: 'local-bin' });
    for (const dir of (env['PATH'] ?? '').split(delimiter)) {
      if (dir !== '') candidates.push({ path: join(dir, 'bloodshot'), source: 'path' });
    }
  }

  const searched: string[] = [];
  for (const cand of candidates) {
    searched.push(cand.path);
    if (!isRegularFile(cand.path)) continue;
    const actualSha256 = sha256OfFile(cand.path);
    if (expected !== null && actualSha256 !== expected) {
      return {
        ok: false,
        reason: 'sha256-mismatch',
        path: cand.path,
        actualSha256,
        expectedSha256: expected,
        searched,
        message: `bloodshot: SHA256 mismatch for ${cand.path} (expected ${expected}, got ${actualSha256})`,
      };
    }
    return { ok: true, path: cand.path, sha256: actualSha256, source: cand.source };
  }

  return {
    ok: false,
    reason: 'missing',
    path: null,
    actualSha256: null,
    expectedSha256: expected,
    searched,
    message: `bloodshot is MISSING: ${installHintFor(target)}; this gate never passes unrun`,
  };
}

/** Builds exact CLI args for `bloodshot diff`. */
export function bloodshotDiffArgs(
  expectedPath: string,
  actualPath: string,
  opts: BloodshotDiffOptions = {},
): string[] {
  const args = ['diff', expectedPath, actualPath];
  if (opts.maxDeltaE !== undefined) args.push('--max-delta-e', String(opts.maxDeltaE));
  if (opts.maxMismatchPct !== undefined) args.push('--max-mismatch-pct', String(opts.maxMismatchPct));
  for (const m of opts.masks ?? []) {
    const suffix = m.label !== undefined && m.label !== '' ? `:${m.label}` : '';
    args.push('--mask', `${String(m.x)},${String(m.y)},${String(m.width)},${String(m.height)}${suffix}`);
  }
  if (opts.maxShift !== undefined) args.push('--max-shift', String(opts.maxShift));
  if (opts.outDiff !== undefined) args.push('--out-diff', opts.outDiff);
  if (opts.outSideBySide !== undefined) args.push('--out-side-by-side', opts.outSideBySide);
  if (opts.outCropsDir !== undefined) args.push('--out-crops-dir', opts.outCropsDir);
  args.push('--json');
  return args;
}

/** Builds exact CLI args for `bloodshot lint`. */
export function bloodshotLintArgs(imagePath: string, opts: BloodshotLintOptions = {}): string[] {
  const args = ['lint', imagePath];
  if (opts.minContrast !== undefined) args.push('--min-contrast', String(opts.minContrast));
  if (opts.expectTheme !== undefined) args.push('--expect-theme', opts.expectTheme);
  if (opts.expectBg !== undefined) {
    if (!HEX_COLOR_RE.test(opts.expectBg)) {
      throw new Error(`bloodshot lint: invalid --expect-bg color "${opts.expectBg}" (expected #RGB or #RRGGBB)`);
    }
    args.push('--expect-bg', opts.expectBg);
  }
  if (opts.outAnnotated !== undefined) args.push('--out-annotated', opts.outAnnotated);
  args.push('--json');
  return args;
}

/** Builds exact CLI args for `bloodshot sequence`. */
export function bloodshotSequenceArgs(framePaths: readonly string[], opts: BloodshotSequenceOptions = {}): string[] {
  const args = ['sequence', ...framePaths];
  if (opts.expectChange === true) args.push('--expect-change');
  if (opts.flashThreshold !== undefined) args.push('--flash-threshold', String(opts.flashThreshold));
  if (opts.stutterFrames !== undefined) args.push('--stutter-frames', String(opts.stutterFrames));
  args.push('--json');
  return args;
}

const numField = (rec: Readonly<Record<string, unknown>>, keys: readonly string[], fallback = 0): number => {
  for (const k of keys) {
    const v = rec[k];
    if (typeof v === 'number' && Number.isFinite(v)) return v;
  }
  return fallback;
};

const optNumField = (rec: Readonly<Record<string, unknown>>, keys: readonly string[]): number | null => {
  for (const k of keys) {
    const v = rec[k];
    if (typeof v === 'number' && Number.isFinite(v)) return v;
  }
  return null;
};

const strField = (rec: Readonly<Record<string, unknown>>, keys: readonly string[], fallback = ''): string => {
  for (const k of keys) {
    const v = rec[k];
    if (typeof v === 'string') return v;
  }
  return fallback;
};

function parseBox(raw: unknown): BloodshotBox | null {
  if (!isRecord(raw)) return null;
  const x = optNumField(raw, ['x', 'x0']);
  const y = optNumField(raw, ['y', 'y0']);
  const width = optNumField(raw, ['width', 'w']);
  const height = optNumField(raw, ['height', 'h']);
  if (x === null || y === null || width === null || height === null) return null;
  return { x, y, width, height };
}

/** Parses `bloodshot diff --json` output without unsafe casts. */
export function parseBloodshotDiffOutput(stdout: string): BloodshotDiffReport {
  const parsed: unknown = parseJson(stdout.trim());
  if (!isRecord(parsed)) throw new Error('bloodshot diff: JSON output must be an object');
  const passedRaw = parsed['passed'] ?? parsed['ok'];
  if (typeof passedRaw !== 'boolean') throw new Error('bloodshot diff: missing boolean passed/ok field');
  const shiftObj = isRecord(parsed['shift']) ? parsed['shift'] : {};
  const regionsRaw = Array.isArray(parsed['regions']) ? parsed['regions'] : [];
  const regions: BloodshotBox[] = [];
  for (const item of regionsRaw) {
    const b = parseBox(item);
    if (b !== null) regions.push(b);
  }
  return {
    passed: passedRaw,
    meanDeltaE: numField(parsed, ['mean_delta_e', 'meanDeltaE']),
    maxDeltaE: numField(parsed, ['max_delta_e', 'maxDeltaE']),
    mismatchPct: numField(parsed, ['mismatch_pct', 'mismatchPct']),
    changedPixels: numField(parsed, ['changed_pixels', 'changedPixels']),
    totalPixels: numField(parsed, ['total_pixels', 'totalPixels']),
    shiftX: numField(shiftObj, ['dx', 'x'], numField(parsed, ['shift_x', 'shiftX'])),
    shiftY: numField(shiftObj, ['dy', 'y'], numField(parsed, ['shift_y', 'shiftY'])),
    regions,
  };
}

/** Parses `bloodshot lint --json` output without unsafe casts. */
export function parseBloodshotLintOutput(stdout: string): BloodshotLintReport {
  const parsed: unknown = parseJson(stdout.trim());
  if (!isRecord(parsed)) throw new Error('bloodshot lint: JSON output must be an object');
  const findingsRaw = Array.isArray(parsed['findings']) ? parsed['findings'] : [];
  const findings: BloodshotLintFinding[] = [];
  for (const item of findingsRaw) {
    if (!isRecord(item)) continue;
    findings.push({
      rule: strField(item, ['rule', 'kind'], 'unknown'),
      severity: strField(item, ['severity'], 'error'),
      message: strField(item, ['message', 'detail'], 'visual lint violation'),
      measured: optNumField(item, ['measured', 'value']),
      threshold: optNumField(item, ['threshold', 'limit']),
      box: parseBox(item['box'] ?? item['bbox'] ?? item['rect']),
    });
  }
  const passedRaw = parsed['passed'] ?? parsed['ok'];
  const passed = typeof passedRaw === 'boolean' ? passedRaw : findings.length === 0;
  return { passed, findings };
}

/** Parses `bloodshot sequence --json` output without unsafe casts. */
export function parseBloodshotSequenceOutput(stdout: string): BloodshotSequenceReport {
  const parsed: unknown = parseJson(stdout.trim());
  if (!isRecord(parsed)) throw new Error('bloodshot sequence: JSON output must be an object');
  const findingsRaw = Array.isArray(parsed['findings']) ? parsed['findings'] : [];
  const findings: BloodshotSequenceFinding[] = [];
  for (const item of findingsRaw) {
    if (!isRecord(item)) continue;
    findings.push({
      rule: strField(item, ['rule', 'kind'], 'unknown'),
      severity: strField(item, ['severity'], 'error'),
      message: strField(item, ['message', 'detail'], 'frame sequence violation'),
      startFrame: numField(item, ['start_frame', 'startFrame', 'frame']),
      endFrame: numField(item, ['end_frame', 'endFrame', 'frame']),
      measured: optNumField(item, ['measured', 'value']),
      threshold: optNumField(item, ['threshold', 'limit']),
    });
  }
  const frameCount = numField(parsed, ['frame_count', 'frameCount', 'frames']);
  const passedRaw = parsed['passed'] ?? parsed['ok'];
  const passed = typeof passedRaw === 'boolean' ? passedRaw : findings.length === 0;
  return { passed, frameCount, findings };
}

function failResult<TReport>(
  tool: BloodshotGateResult<TReport>['tool'],
  why: string,
  binaryPath: string | null = null,
  binarySha256: string | null = null,
  launched = false,
): BloodshotGateResult<TReport> {
  return { exit: 2, tool, checked: 0, findings: [why], launched, binaryPath, binarySha256, report: null };
}

/** Runs `bloodshot diff` fail-closed. Missing binary, SHA256 mismatch, or missing file exits 2. */
export function runBloodshotDiff(
  expectedPath: string,
  actualPath: string,
  opts: BloodshotDiffOptions = {},
): BloodshotGateResult<BloodshotDiffReport> {
  const tool = 'bloodshot-diff';
  if (!isRegularFile(expectedPath)) return failResult(tool, `missing expected image: ${expectedPath}`);
  if (!isRegularFile(actualPath)) return failResult(tool, `missing actual image: ${actualPath}`);
  const bin = resolveBloodshotBinary(opts);
  if (!bin.ok) return failResult(tool, bin.message, bin.path, bin.actualSha256);

  const args = bloodshotDiffArgs(expectedPath, actualPath, opts);
  const proc = spawnSync(bin.path, args, { encoding: 'utf8', timeout: opts.timeoutMs ?? 60_000, maxBuffer: 16 << 20 });
  if (proc.error !== undefined) {
    return failResult(tool, `bloodshot diff spawn failed: ${proc.error.message}`, bin.path, bin.sha256);
  }
  if (proc.status !== 0 && proc.status !== 1) {
    return failResult(tool, `bloodshot diff exited ${String(proc.status)}: ${(proc.stderr || proc.stdout).trim().slice(-300)}`, bin.path, bin.sha256, true);
  }
  let report: BloodshotDiffReport;
  try {
    report = parseBloodshotDiffOutput(proc.stdout);
  } catch (e) {
    return failResult(tool, `bloodshot diff invalid JSON: ${e instanceof Error ? e.message : String(e)}`, bin.path, bin.sha256, true);
  }
  if (report.totalPixels <= 0) {
    return failResult(tool, 'bloodshot diff checked 0 pixels: failing closed', bin.path, bin.sha256, true);
  }
  const failed = proc.status === 1 || !report.passed;
  const findings = failed
    ? [
        [
          `perceptual diff failed: maxDeltaE=${report.maxDeltaE.toFixed(4)}`,
          `mismatchPct=${report.mismatchPct.toFixed(2)}%`,
          `changedPixels=${String(report.changedPixels)}`,
          `shift=(${String(report.shiftX)},${String(report.shiftY)})`,
        ].join(' '),
      ]
    : [];
  return {
    exit: failed ? 1 : 0,
    tool,
    checked: 1,
    findings,
    launched: true,
    binaryPath: bin.path,
    binarySha256: bin.sha256,
    report,
  };
}

/** Runs `bloodshot lint` fail-closed on a single screenshot (WCAG contrast, clipping, alignment, blank screen). */
export function runBloodshotLint(
  imagePath: string,
  opts: BloodshotLintOptions = {},
): BloodshotGateResult<BloodshotLintReport> {
  const tool = 'bloodshot-lint';
  if (!isRegularFile(imagePath)) return failResult(tool, `missing image: ${imagePath}`);
  let args: string[];
  try {
    args = bloodshotLintArgs(imagePath, opts);
  } catch (e) {
    return failResult(tool, e instanceof Error ? e.message : String(e));
  }
  const bin = resolveBloodshotBinary(opts);
  if (!bin.ok) return failResult(tool, bin.message, bin.path, bin.actualSha256);

  const proc = spawnSync(bin.path, args, { encoding: 'utf8', timeout: opts.timeoutMs ?? 60_000, maxBuffer: 16 << 20 });
  if (proc.error !== undefined) {
    return failResult(tool, `bloodshot lint spawn failed: ${proc.error.message}`, bin.path, bin.sha256);
  }
  if (proc.status !== 0 && proc.status !== 1) {
    return failResult(tool, `bloodshot lint exited ${String(proc.status)}: ${(proc.stderr || proc.stdout).trim().slice(-300)}`, bin.path, bin.sha256, true);
  }
  let report: BloodshotLintReport;
  try {
    report = parseBloodshotLintOutput(proc.stdout);
  } catch (e) {
    return failResult(tool, `bloodshot lint invalid JSON: ${e instanceof Error ? e.message : String(e)}`, bin.path, bin.sha256, true);
  }
  const failed = proc.status === 1 || !report.passed || report.findings.length > 0;
  const findings = report.findings.map((f) => `${f.rule} [${f.severity}]: ${f.message}`);
  if (failed && findings.length === 0) findings.push('bloodshot lint reported failure with no finding details');
  return {
    exit: failed ? 1 : 0,
    tool,
    checked: 1,
    findings,
    launched: true,
    binaryPath: bin.path,
    binarySha256: bin.sha256,
    report,
  };
}

/** Runs `bloodshot sequence` fail-closed on a frame sequence (flicker/flash, layout-jump, stutter, no-op). */
export function runBloodshotSequence(
  framePaths: readonly string[],
  opts: BloodshotSequenceOptions = {},
): BloodshotGateResult<BloodshotSequenceReport> {
  const tool = 'bloodshot-sequence';
  if (framePaths.length < 2 && !(framePaths.length === 1 && (framePaths[0] ?? '').toLowerCase().endsWith('.gif'))) {
    return failResult(tool, 'bloodshot sequence requires at least 2 frame images (or 1 animated GIF)');
  }
  for (const frame of framePaths) {
    if (!isRegularFile(frame)) return failResult(tool, `missing sequence frame: ${frame}`);
  }
  const bin = resolveBloodshotBinary(opts);
  if (!bin.ok) return failResult(tool, bin.message, bin.path, bin.actualSha256);

  const args = bloodshotSequenceArgs(framePaths, opts);
  const proc = spawnSync(bin.path, args, { encoding: 'utf8', timeout: opts.timeoutMs ?? 60_000, maxBuffer: 16 << 20 });
  if (proc.error !== undefined) {
    return failResult(tool, `bloodshot sequence spawn failed: ${proc.error.message}`, bin.path, bin.sha256);
  }
  if (proc.status !== 0 && proc.status !== 1) {
    return failResult(tool, `bloodshot sequence exited ${String(proc.status)}: ${(proc.stderr || proc.stdout).trim().slice(-300)}`, bin.path, bin.sha256, true);
  }
  let report: BloodshotSequenceReport;
  try {
    report = parseBloodshotSequenceOutput(proc.stdout);
  } catch (e) {
    return failResult(tool, `bloodshot sequence invalid JSON: ${e instanceof Error ? e.message : String(e)}`, bin.path, bin.sha256, true);
  }
  if (report.frameCount < 2) {
    return failResult(tool, `bloodshot sequence checked ${String(report.frameCount)} frames (< 2): failing closed`, bin.path, bin.sha256, true);
  }
  const failed = proc.status === 1 || !report.passed || report.findings.length > 0;
  const findings = report.findings.map((f) => `${f.rule} [frames ${String(f.startFrame)}..${String(f.endFrame)}]: ${f.message}`);
  if (failed && findings.length === 0) findings.push('bloodshot sequence reported failure with no finding details');
  return {
    exit: failed ? 1 : 0,
    tool,
    checked: report.frameCount,
    findings,
    launched: true,
    binaryPath: bin.path,
    binarySha256: bin.sha256,
    report,
  };
}

// ---- Zero-dep RGBA PNG decoder + Oklab perceptual delta-E & WCAG 2.1 contrast math ---------------------------------

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/** Decodes an uncompressed/filtered 8-bit RGBA PNG buffer into raw `[R, G, B, A, ...]` bytes. */
export function decodeRgbaPng(buf: Buffer): DecodedRgbaPng {
  if (buf.length < 8 || !buf.subarray(0, 8).equals(PNG_MAGIC)) {
    throw new Error('decodeRgbaPng: invalid PNG signature');
  }
  let offset = 8;
  let width = 0;
  let height = 0;
  const idatParts: Buffer[] = [];
  while (offset + 12 <= buf.length) {
    const length = buf.readUInt32BE(offset);
    const chunkType = buf.subarray(offset + 4, offset + 8).toString('ascii');
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > buf.length) throw new Error(`decodeRgbaPng: truncated chunk ${chunkType}`);
    if (chunkType === 'IHDR') {
      width = buf.readUInt32BE(dataStart);
      height = buf.readUInt32BE(dataStart + 4);
      const bitDepth = buf[dataStart + 8] ?? 0;
      const colorType = buf[dataStart + 9] ?? 0;
      if (bitDepth !== 8 || colorType !== 6) {
        throw new Error(`decodeRgbaPng: only 8-bit RGBA PNG supported (got bitDepth=${String(bitDepth)}, colorType=${String(colorType)})`);
      }
    } else if (chunkType === 'IDAT') {
      idatParts.push(buf.subarray(dataStart, dataEnd));
    } else if (chunkType === 'IEND') {
      break;
    }
    offset = dataEnd + 4;
  }
  if (width <= 0 || height <= 0 || idatParts.length === 0) {
    throw new Error('decodeRgbaPng: missing IHDR or IDAT');
  }
  const inflated = inflateSync(Buffer.concat(idatParts));
  const stride = width * 4;
  const out = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    const filter = inflated[rowStart] ?? 0;
    const dstRow = y * stride;
    for (let x = 0; x < stride; x++) {
      const raw = inflated[rowStart + 1 + x] ?? 0;
      const left = x >= 4 ? (out[dstRow + x - 4] ?? 0) : 0;
      const up = y > 0 ? (out[dstRow - stride + x] ?? 0) : 0;
      const upLeft = x >= 4 && y > 0 ? (out[dstRow - stride + x - 4] ?? 0) : 0;
      let val = raw;
      switch (filter) {
        case 0:
          val = raw;
          break;
        case 1:
          val = (raw + left) & 0xff;
          break;
        case 2:
          val = (raw + up) & 0xff;
          break;
        case 3:
          val = (raw + ((left + up) >> 1)) & 0xff;
          break;
        case 4:
          val = (raw + paethPredictor(left, up, upLeft)) & 0xff;
          break;
        default:
          throw new Error(`decodeRgbaPng: unsupported PNG filter ${String(filter)}`);
      }
      out[dstRow + x] = val;
    }
  }
  return { width, height, data: out };
}

function srgbToLinear(channel8: number): number {
  const c = channel8 / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

/** Converts 8-bit sRGB `[r, g, b]` into Bjorn Ottosson's Oklab `(L, a, b)`. */
function rgbToOklab(r8: number, g8: number, b8: number): readonly [number, number, number] {
  const r = srgbToLinear(r8);
  const g = srgbToLinear(g8);
  const b = srgbToLinear(b8);
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
}

/** Perceptual Euclidean distance in Oklab space between two 8-bit sRGB colors. */
export function oklabDeltaE(
  a: readonly [number, number, number],
  b: readonly [number, number, number],
): number {
  const [l1, a1, b1] = rgbToOklab(a[0], a[1], a[2]);
  const [l2, a2, b2] = rgbToOklab(b[0], b[1], b[2]);
  return Math.hypot(l1 - l2, a1 - a2, b1 - b2);
}

/** WCAG 2.1 relative luminance contrast ratio (1.0 .. 21.0) between two 8-bit sRGB colors. */
export function wcagContrastRatio(
  fg: readonly [number, number, number],
  bg: readonly [number, number, number],
): number {
  const lum = (rgb: readonly [number, number, number]): number =>
    0.2126 * srgbToLinear(rgb[0]) + 0.7152 * srgbToLinear(rgb[1]) + 0.0722 * srgbToLinear(rgb[2]);
  const l1 = lum(fg);
  const l2 = lum(bg);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}
