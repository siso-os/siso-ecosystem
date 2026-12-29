// pixel-diff: zero-dependency RGBA pixel comparison, non-vacuity guard, PNG codec, and native Rust bridge.
// Computes raw mismatch, YIQ perceptual mismatch with Vysniauskas anti-aliasing exclusion, diff bounding box,
// and an RGBA heatmap. Refuses vacuous inputs (blank/single-colour screens, 1x1 stubs, mismatched sizes) BEFORE
// any identical-image fast path so blank === blank can never silently pass.
// Accelerates large frames (>= 65,536 px) via the in-repo zero-dep `bedrock-pixel-diff` Rust binary over framed
// binary IPC (`SPD1`), with an mtime staleness guard and bit-exact pure-TypeScript fallback.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';

export interface RgbaImage {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8Array;
}

export type PngFilter = 0 | 1 | 2 | 3 | 4;
export const PNG_FILTERS: readonly PngFilter[] = [0, 1, 2, 3, 4];

export class PngError extends Error {
  override readonly name = 'PngError';
}

export type PixelRefusal = 'DIMENSION_MISMATCH' | 'VACUOUS_STUB' | 'VACUOUS_BLANK_SCREEN';

export interface PixelBox {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface DiffOptions {
  /** Highlight all changed pixels for a byte-exact comparison. Perceptual counts stay independent. */
  readonly exact?: boolean | undefined;
  /** YIQ distance threshold, 0..1 (default 0.1): below it two colours count as perceptually equal. */
  readonly yiqThreshold?: number | undefined;
  /** A side whose most common colour covers more than this share of pixels is blank (default 0.995). */
  readonly blankShare?: number | undefined;
}

export interface DiffResult {
  readonly refusals: readonly PixelRefusal[];
  readonly details: readonly string[];
  readonly width: number;
  readonly height: number;
  readonly rawMismatched: number;
  readonly rawMismatchPct: number;
  readonly perceptualMismatched: number;
  readonly perceptualPct: number;
  readonly antialiased: number;
  readonly bbox: PixelBox | null;
  /** Baseline faded to grey, red = perceptual diff, yellow = AA only; null only for size or stub refusal. */
  readonly heatmap: RgbaImage | null;
}

export interface NativeDiffResult {
  readonly baselineShare: number;
  readonly candidateShare: number;
  readonly rawMismatched: number;
  readonly perceptualMismatched: number;
  readonly antialiased: number;
  readonly bbox: PixelBox | null;
  readonly heatmap: Uint8Array;
}

export type NativeUnfilterResult =
  | { readonly ok: true; readonly rgba: Uint8Array }
  | { readonly ok: false; readonly error: string };

export interface PixelDiffResolveOptions {
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly candidates?: readonly string[] | undefined;
  readonly sourceFiles?: readonly string[] | undefined;
}

export interface PixelWorker {
  readonly pid: number | undefined;
  readonly diffImages: (
    baseline: Uint8Array,
    candidate: Uint8Array | null,
    width: number,
    height: number,
    yiqThreshold: number,
    exact: boolean,
  ) => Promise<NativeDiffResult>;
  readonly kill: (signal?: NodeJS.Signals) => boolean;
  readonly close: () => Promise<void>;
}

const HERE = import.meta.dirname;
const REPO_ROOT = resolve(HERE, '..', '..');
export const PIXEL_DIFF_CRATE_DIR = join(HERE, 'rust-pixel-diff');

const MAGIC = Buffer.from('SPD1', 'ascii');
const OP_DOMINANT_SHARE = 1;
const OP_DIFF_IMAGES = 2;
const OP_PNG_UNFILTER = 3;
const OP_PNG_FILTER = 4;
const OP_CRC32 = 5;
const MAX_BUF = 64 * 1024 * 1024;
const SINGLE_SHOT_TIMEOUT_MS = 30_000;
const WORKER_CLOSE_TIMEOUT_MS = 5_000;

/** Pixel count threshold above which single-shot native dispatch beats pure JS (~256x256). */
export const NATIVE_PIXEL_THRESHOLD = 65_536;
export const NATIVE_CRC_THRESHOLD = 4_194_304;

const DEFAULT_SOURCE_FILES: readonly string[] = [
  join(PIXEL_DIFF_CRATE_DIR, 'Cargo.toml'),
  join(PIXEL_DIFF_CRATE_DIR, 'Cargo.lock'),
  join(PIXEL_DIFF_CRATE_DIR, 'src', 'lib.rs'),
  join(PIXEL_DIFF_CRATE_DIR, 'src', 'main.rs'),
];

let cachedSourcesMtimeMs: number | null = null;
let cachedBinPath: string | null | undefined;

function newestSourceMtimeMs(files: readonly string[]): number {
  const isDefault = files === DEFAULT_SOURCE_FILES;
  if (isDefault && cachedSourcesMtimeMs !== null) return cachedSourcesMtimeMs;
  let latest = 0;
  for (const file of files) {
    if (!existsSync(file)) continue;
    try {
      latest = Math.max(latest, statSync(file).mtimeMs);
    } catch {
      // Fail closed: if a source file cannot be stat'd, refuse native execution and use pure-TS fallback.
      return Number.POSITIVE_INFINITY;
    }
  }
  if (isDefault) cachedSourcesMtimeMs = latest;
  return latest;
}

function isFreshBinary(candidate: string, srcMtimeMs: number): boolean {
  if (!existsSync(candidate)) return false;
  try {
    return statSync(candidate).mtimeMs >= srcMtimeMs;
  } catch {
    return false;
  }
}

export function resetPixelDiffNativeCache(): void {
  cachedSourcesMtimeMs = null;
  cachedBinPath = undefined;
}

export function forceNativeEnabled(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  return env['BEDROCK_PIXEL_DIFF_FORCE_NATIVE'] === '1';
}

/** Resolve the native `bedrock-pixel-diff` binary, refusing stale binaries older than any crate source file. */
export function resolvePixelDiffBinary(opts?: PixelDiffResolveOptions): string | null {
  const env = opts?.env ?? process.env;
  if (env['BEDROCK_PIXEL_DIFF_DISABLE_NATIVE'] === '1') return null;
  const sourceFiles = opts?.sourceFiles ?? DEFAULT_SOURCE_FILES;
  const srcMtime = newestSourceMtimeMs(sourceFiles);
  const override = env['BEDROCK_PIXEL_DIFF_BIN'];
  if (override !== undefined && override !== '') {
    return isFreshBinary(override, srcMtime) ? override : null;
  }
  const useCache = opts === undefined;
  if (useCache && cachedBinPath !== undefined) return cachedBinPath;

  const cargoTarget = env['CARGO_TARGET_DIR'];
  const defaultCandidates = [
    ...(cargoTarget ? [join(cargoTarget, 'release', 'bedrock-pixel-diff')] : []),
    join(REPO_ROOT, '.out', 'rust-pixel-diff', 'release', 'bedrock-pixel-diff'),
    join(PIXEL_DIFF_CRATE_DIR, 'target', 'release', 'bedrock-pixel-diff'),
  ];
  const candidates = opts?.candidates ?? defaultCandidates;
  for (const cand of candidates) {
    if (isFreshBinary(cand, srcMtime)) {
      if (useCache) cachedBinPath = cand;
      return cand;
    }
  }
  if (useCache) cachedBinPath = null;
  return null;
}

function callSingleShot(payload: Buffer): Buffer | null {
  const bin = resolvePixelDiffBinary();
  if (bin === null) return null;
  const res = spawnSync(bin, [], {
    input: payload,
    maxBuffer: MAX_BUF,
    timeout: SINGLE_SHOT_TIMEOUT_MS,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { PATH: process.env['PATH'] ?? '/usr/bin:/bin', TZ: 'UTC' },
  });
  if (res.error || res.status !== 0 || !Buffer.isBuffer(res.stdout) || res.stdout.length < 5) return null;
  if (res.stdout.subarray(0, 4).compare(MAGIC) !== 0) return null;
  return res.stdout;
}

export function nativeDominantShare(rgba: Uint8Array, width: number, height: number): number | null {
  const bin = resolvePixelDiffBinary();
  if (bin === null) return null;
  const head = Buffer.allocUnsafe(13);
  MAGIC.copy(head, 0);
  head[4] = OP_DOMINANT_SHARE;
  head.writeUInt32LE(width, 5);
  head.writeUInt32LE(height, 9);
  const out = callSingleShot(Buffer.concat([head, rgba]));
  if (out === null || out[4] !== 0 || out.length < 21) return null;
  return out.readDoubleLE(13);
}

function decodeDiffFrame(out: Buffer): NativeDiffResult | null {
  if (out.length < 54 || out.subarray(0, 4).compare(MAGIC) !== 0 || out[4] !== 0) return null;
  const hasBbox = out[33] === 1;
  const heatLen = out.readUInt32LE(50);
  if (out.length < 54 + heatLen) return null;
  return {
    baselineShare: out.readDoubleLE(5),
    candidateShare: out.readDoubleLE(13),
    rawMismatched: out.readUInt32LE(21),
    perceptualMismatched: out.readUInt32LE(25),
    antialiased: out.readUInt32LE(29),
    bbox: hasBbox
      ? {
          x: out.readUInt32LE(34),
          y: out.readUInt32LE(38),
          width: out.readUInt32LE(42),
          height: out.readUInt32LE(46),
        }
      : null,
    heatmap: new Uint8Array(out.buffer, out.byteOffset + 54, heatLen),
  };
}

export function nativeDiffImages(
  baseline: Uint8Array,
  candidate: Uint8Array | null,
  width: number,
  height: number,
  yiqThreshold: number,
  exact: boolean,
): NativeDiffResult | null {
  const bin = resolvePixelDiffBinary();
  if (bin === null) return null;
  const identical = candidate === null;
  const flags = (exact ? 1 : 0) | (identical ? 2 : 0);
  const head = Buffer.allocUnsafe(22);
  MAGIC.copy(head, 0);
  head[4] = OP_DIFF_IMAGES;
  head.writeUInt32LE(width, 5);
  head.writeUInt32LE(height, 9);
  head[13] = flags;
  head.writeDoubleLE(yiqThreshold, 14);
  const payload = identical ? Buffer.concat([head, baseline]) : Buffer.concat([head, baseline, candidate]);
  const out = callSingleShot(payload);
  return out === null ? null : decodeDiffFrame(out);
}

export function nativeUnfilterToRgba(
  raw: Uint8Array,
  width: number,
  height: number,
  colorType: number,
  palette: Uint8Array,
  trns: Uint8Array,
): NativeUnfilterResult | null {
  const bin = resolvePixelDiffBinary();
  if (bin === null) return null;
  const head = Buffer.allocUnsafe(26);
  MAGIC.copy(head, 0);
  head[4] = OP_PNG_UNFILTER;
  head.writeUInt32LE(width, 5);
  head.writeUInt32LE(height, 9);
  head[13] = colorType;
  head.writeUInt32LE(raw.length, 14);
  head.writeUInt32LE(palette.length, 18);
  head.writeUInt32LE(trns.length, 22);
  const out = callSingleShot(Buffer.concat([head, raw, palette, trns]));
  if (out === null || out.length < 9) return null;
  const len = out.readUInt32LE(5);
  if (out.length < 9 + len) return null;
  if (out[4] === 1) return { ok: false, error: out.subarray(9, 9 + len).toString('utf8') };
  if (out[4] !== 0) return null;
  return { ok: true, rgba: new Uint8Array(out.buffer, out.byteOffset + 9, len) };
}

export function nativeFilterRgba(rgba: Uint8Array, width: number, height: number, filterMode: number): Uint8Array | null {
  const bin = resolvePixelDiffBinary();
  if (bin === null) return null;
  const head = Buffer.allocUnsafe(14);
  MAGIC.copy(head, 0);
  head[4] = OP_PNG_FILTER;
  head.writeUInt32LE(width, 5);
  head.writeUInt32LE(height, 9);
  head[13] = filterMode;
  const out = callSingleShot(Buffer.concat([head, rgba]));
  if (out === null || out[4] !== 0 || out.length < 9) return null;
  const len = out.readUInt32LE(5);
  if (out.length < 9 + len) return null;
  return new Uint8Array(out.buffer, out.byteOffset + 9, len);
}

export function nativeCrc32(bytes: Uint8Array): number | null {
  const bin = resolvePixelDiffBinary();
  if (bin === null) return null;
  const head = Buffer.allocUnsafe(9);
  MAGIC.copy(head, 0);
  head[4] = OP_CRC32;
  head.writeUInt32LE(bytes.length, 5);
  const out = callSingleShot(Buffer.concat([head, bytes]));
  if (out === null || out[4] !== 0 || out.length < 9) return null;
  return out.readUInt32LE(5);
}

interface PendingFrame {
  readonly headerLen: number;
  readonly totalLen: (head: Buffer) => number;
  readonly resolve: (b: Buffer) => void;
  readonly reject: (e: Error) => void;
}

/** Persistent async `--worker` client for batch screenshot pipelines with clean crash/EOF rejection. */
export function createPixelWorker(binPath?: string): PixelWorker | null {
  const bin = binPath ?? resolvePixelDiffBinary();
  if (bin === null) return null;
  const ac = new AbortController();
  const child = spawn(bin, ['--worker'], {
    stdio: ['pipe', 'pipe', 'pipe'],
    signal: ac.signal,
    env: { PATH: process.env['PATH'] ?? '/usr/bin:/bin', TZ: 'UTC' },
  });
  const { stdin, stdout } = child;
  const chunks: Buffer[] = [];
  let buffered = 0;
  let closed = false;
  let closeReason = 'bedrock-pixel-diff worker closed unexpectedly';
  let pending: PendingFrame | null = null;
  let chain: Promise<void> = Promise.resolve();

  const failPending = (reason: string): void => {
    closed = true;
    closeReason = reason;
    if (pending !== null) {
      const p = pending;
      pending = null;
      p.reject(new Error(reason));
    }
  };

  const exited = new Promise<void>((done) => {
    child.once('error', (err) => {
      failPending(`bedrock-pixel-diff worker error: ${err.message}`);
      done();
    });
    child.once('close', (code, signal) => {
      const detail = signal !== null ? `signal ${signal}` : `exit ${String(code)}`;
      failPending(`bedrock-pixel-diff worker closed unexpectedly (${detail})`);
      done();
    });
  });

  stdin.on('error', (err) => {
    failPending(`bedrock-pixel-diff worker stdin error: ${err.message}`);
  });

  const takeBytes = (n: number): Buffer => {
    if (chunks.length === 1 && chunks[0] !== undefined) {
      const only = chunks[0];
      if (only.length === n) {
        chunks.length = 0;
        buffered = 0;
        return only;
      }
      const head = only.subarray(0, n);
      chunks[0] = only.subarray(n);
      buffered -= n;
      return head;
    }
    const merged = Buffer.concat(chunks, buffered);
    chunks.length = 0;
    if (merged.length === n) {
      buffered = 0;
      return merged;
    }
    chunks.push(merged.subarray(n));
    buffered = merged.length - n;
    return merged.subarray(0, n);
  };

  const peekHeader = (n: number): Buffer => {
    if (chunks[0] !== undefined && chunks[0].length >= n) return chunks[0];
    const merged = Buffer.concat(chunks, buffered);
    chunks.length = 0;
    chunks.push(merged);
    return merged;
  };

  const tryDeliver = (): void => {
    if (pending === null || buffered < pending.headerLen) return;
    const total = pending.totalLen(peekHeader(pending.headerLen));
    if (buffered < total) return;
    const frame = takeBytes(total);
    const p = pending;
    pending = null;
    p.resolve(frame);
  };

  stdout.on('data', (chunk: Buffer) => {
    chunks.push(chunk);
    buffered += chunk.length;
    tryDeliver();
  });
  stdout.once('end', () => {
    if (pending !== null) failPending('bedrock-pixel-diff worker closed stdout before frame completed');
  });

  const readFrame = (headerLen: number, totalLen: (head: Buffer) => number): Promise<Buffer> =>
    new Promise((resolveFrame, rejectFrame) => {
      if (closed) {
        rejectFrame(new Error(closeReason));
        return;
      }
      pending = { headerLen, totalLen, resolve: resolveFrame, reject: rejectFrame };
      tryDeliver();
    });

  return {
    pid: child.pid,
    diffImages(baseline, candidate, width, height, yiqThreshold, exact) {
      const run = async (): Promise<NativeDiffResult> => {
        if (closed) throw new Error(closeReason);
        const identical = candidate === null;
        const flags = (exact ? 1 : 0) | (identical ? 2 : 0);
        const head = Buffer.allocUnsafe(22);
        MAGIC.copy(head, 0);
        head[4] = OP_DIFF_IMAGES;
        head.writeUInt32LE(width, 5);
        head.writeUInt32LE(height, 9);
        head[13] = flags;
        head.writeDoubleLE(yiqThreshold, 14);
        const framePromise = readFrame(54, (b) => 54 + b.readUInt32LE(50));
        stdin.write(head);
        stdin.write(baseline);
        if (!identical) stdin.write(candidate);
        const out = await framePromise;
        const decoded = decodeDiffFrame(out);
        if (decoded === null) throw new Error('bedrock-pixel-diff worker returned malformed diff frame');
        return decoded;
      };
      const result = chain.then(run, run);
      chain = result.then(
        () => undefined,
        () => undefined,
      );
      return result;
    },
    kill(signal: NodeJS.Signals = 'SIGKILL') {
      return child.kill(signal);
    },
    async close() {
      if (!closed) stdin.end();
      const timer = setTimeout(() => {
        if (!closed) ac.abort();
      }, WORKER_CLOSE_TIMEOUT_MS);
      timer.unref();
      try {
        await exited;
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

// ---- Pure-TypeScript PNG codec (zero external deps, node:zlib only) ----------------------------------------

const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const CHANNELS: Readonly<Record<number, number>> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

const CRC_TABLE = ((): Uint32Array => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

/** CRC-32 (ISO-HDLC, used by PNG chunks). */
export function crc32(bytes: Uint8Array): number {
  if (bytes.length >= NATIVE_CRC_THRESHOLD || forceNativeEnabled()) {
    const native = nativeCrc32(bytes);
    if (native !== null) return native;
  }
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = (CRC_TABLE[(c ^ (bytes[i] ?? 0)) & 0xff] ?? 0) ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

function unfilterRow(filter: number, row: Uint8Array, prev: Uint8Array, bpp: number): void {
  const n = row.length;
  switch (filter) {
    case 0:
      return;
    case 1:
      for (let i = bpp; i < n; i++) row[i] = ((row[i] ?? 0) + (row[i - bpp] ?? 0)) & 0xff;
      return;
    case 2:
      for (let i = 0; i < n; i++) row[i] = ((row[i] ?? 0) + (prev[i] ?? 0)) & 0xff;
      return;
    case 3:
      for (let i = 0; i < n; i++) {
        const left = i >= bpp ? (row[i - bpp] ?? 0) : 0;
        row[i] = ((row[i] ?? 0) + ((left + (prev[i] ?? 0)) >> 1)) & 0xff;
      }
      return;
    case 4:
      for (let i = 0; i < n; i++) {
        const a = i >= bpp ? (row[i - bpp] ?? 0) : 0;
        const c = i >= bpp ? (prev[i - bpp] ?? 0) : 0;
        row[i] = ((row[i] ?? 0) + paeth(a, prev[i] ?? 0, c)) & 0xff;
      }
      return;
    default:
      throw new PngError(`png: unknown filter type ${filter}`);
  }
}

function filterRow(filter: PngFilter, row: Uint8Array, prev: Uint8Array, bpp: number, out: Uint8Array): void {
  out[0] = filter;
  for (let i = 0; i < row.length; i++) {
    const x = row[i] ?? 0;
    const a = i >= bpp ? (row[i - bpp] ?? 0) : 0;
    const b = prev[i] ?? 0;
    const c = i >= bpp ? (prev[i - bpp] ?? 0) : 0;
    const pred = filter === 0 ? 0 : filter === 1 ? a : filter === 2 ? b : filter === 3 ? (a + b) >> 1 : paeth(a, b, c);
    out[i + 1] = (x - pred) & 0xff;
  }
}

const ascii = (b: Uint8Array): string => String.fromCharCode(...b);

interface PngHeader {
  readonly width: number;
  readonly height: number;
  readonly depth: number;
  readonly colorType: number;
  readonly interlace: number;
}

function toRgba(px: Uint8Array, count: number, colorType: number, palette: Uint8Array, trns: Uint8Array): Uint8Array {
  if (colorType === 6) return px;
  const out = new Uint8Array(count * 4);
  for (let i = 0; i < count; i++) {
    const o = i * 4;
    if (colorType === 2) {
      out[o] = px[i * 3] ?? 0;
      out[o + 1] = px[i * 3 + 1] ?? 0;
      out[o + 2] = px[i * 3 + 2] ?? 0;
      out[o + 3] = 255;
    } else if (colorType === 0) {
      const g = px[i] ?? 0;
      out[o] = g;
      out[o + 1] = g;
      out[o + 2] = g;
      out[o + 3] = 255;
    } else if (colorType === 4) {
      const g = px[i * 2] ?? 0;
      out[o] = g;
      out[o + 1] = g;
      out[o + 2] = g;
      out[o + 3] = px[i * 2 + 1] ?? 0;
    } else {
      const k = px[i] ?? 0;
      if (k * 3 + 2 >= palette.length) throw new PngError(`png: palette index ${k} out of range`);
      out[o] = palette[k * 3] ?? 0;
      out[o + 1] = palette[k * 3 + 1] ?? 0;
      out[o + 2] = palette[k * 3 + 2] ?? 0;
      out[o + 3] = trns[k] ?? 255;
    }
  }
  return out;
}

/** Decode an 8-bit non-interlaced PNG (colour types 0, 2, 3, 4, 6) into RGBA, checking every chunk CRC-32. */
export function decodePng(buf: Uint8Array): RgbaImage {
  if (buf.length < 8 || SIGNATURE.some((b, i) => buf[i] !== b)) throw new PngError('png: bad signature');
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const idat: Uint8Array[] = [];
  let header: PngHeader | null = null;
  let palette: Uint8Array = new Uint8Array(0);
  let trns: Uint8Array = new Uint8Array(0);
  let pos = 8;
  let ended = false;
  while (pos + 12 <= buf.length && !ended) {
    const length = view.getUint32(pos);
    if (pos + 12 + length > buf.length) throw new PngError('png: truncated chunk');
    const type = ascii(buf.subarray(pos + 4, pos + 8));
    const data = buf.subarray(pos + 8, pos + 8 + length);
    if (crc32(buf.subarray(pos + 4, pos + 8 + length)) !== view.getUint32(pos + 8 + length)) {
      throw new PngError(`png: CRC mismatch in ${type}`);
    }
    pos += 12 + length;
    if (type === 'IHDR') {
      const h = new DataView(data.buffer, data.byteOffset, data.byteLength);
      header = {
        width: h.getUint32(0),
        height: h.getUint32(4),
        depth: data[8] ?? 0,
        colorType: data[9] ?? 0,
        interlace: data[12] ?? 0,
      };
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') ended = true;
    else if (/^[A-Z]/.test(type)) throw new PngError(`png: unknown critical chunk ${type}`);
  }
  if (!header || !ended) throw new PngError('png: missing IHDR or IEND');
  const { width, height, depth, colorType, interlace } = header;
  const channels = CHANNELS[colorType];
  if (depth !== 8 || channels === undefined || interlace !== 0) {
    throw new PngError(`png: unsupported depth ${depth} / colour type ${colorType} / interlace ${interlace}`);
  }
  if (width < 1 || height < 1) throw new PngError('png: empty image');
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  if (raw.length < height * (stride + 1)) throw new PngError('png: image data is truncated');
  if (forceNativeEnabled()) {
    const native = nativeUnfilterToRgba(raw, width, height, colorType, palette, trns);
    if (native !== null) {
      if (!native.ok) throw new PngError(native.error);
      return { width, height, data: native.rgba };
    }
  }
  const px = new Uint8Array(height * stride);
  let prev: Uint8Array = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const row = px.subarray(y * stride, (y + 1) * stride);
    row.set(raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)));
    unfilterRow(raw[y * (stride + 1)] ?? 0, row, prev, channels);
    prev = row;
  }
  return { width, height, data: toRgba(px, width * height, colorType, palette, trns) };
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

function sumAbs(row: Uint8Array): number {
  let s = 0;
  for (let i = 1; i < row.length; i++) {
    const v = row[i] ?? 0;
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

/** Encode RGBA as a deterministic 8-bit colour-type-6 PNG (fixed filter 0..4 or adaptive min-sum-of-absolutes). */
export function encodePng(image: RgbaImage, filter: PngFilter | 'adaptive' = 'adaptive'): Uint8Array {
  const { width, height, data } = image;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || data.length !== width * height * 4) {
    throw new PngError(`png: ${width}x${height} does not match ${data.length} RGBA bytes`);
  }
  const stride = width * 4;
  let filtered: Uint8Array | null = null;
  if ((filter === 'adaptive' && width * height >= NATIVE_PIXEL_THRESHOLD) || forceNativeEnabled()) {
    filtered = nativeFilterRgba(data, width, height, filter === 'adaptive' ? 255 : filter);
  }
  if (filtered === null) {
    filtered = new Uint8Array(height * (stride + 1));
    const trial = new Uint8Array(stride + 1);
    let prev: Uint8Array = new Uint8Array(stride);
    for (let y = 0; y < height; y++) {
      const row = data.subarray(y * stride, (y + 1) * stride);
      const dest = filtered.subarray(y * (stride + 1), (y + 1) * (stride + 1));
      if (filter !== 'adaptive') filterRow(filter, row, prev, 4, dest);
      else {
        let best = Number.POSITIVE_INFINITY;
        for (const f of PNG_FILTERS) {
          filterRow(f, row, prev, 4, trial);
          const score = sumAbs(trial);
          if (score < best) {
            best = score;
            dest.set(trial);
          }
        }
      }
      prev = row;
    }
  }
  const ihdr = new Uint8Array(13);
  const hv = new DataView(ihdr.buffer);
  hv.setUint32(0, width);
  hv.setUint32(4, height);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const idat = deflateSync(filtered, { level: 9 });
  return Buffer.concat([SIGNATURE, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', new Uint8Array(0))]);
}

// ---- Pure-TypeScript YIQ / Vysniauskas AA differ + vacuity guard -------------------------------------------

const round4 = (n: number): number => Math.round(n * 10_000) / 10_000;

/** The share (0..1) of pixels painted in the image's most common RGBA colour. */
export function dominantShare(img: RgbaImage): number {
  const total = img.width * img.height;
  if (total === 0) return 1;
  if (total >= NATIVE_PIXEL_THRESHOLD || forceNativeEnabled()) {
    const native = nativeDominantShare(img.data, img.width, img.height);
    if (native !== null) return native;
  }
  const counts = new Map<number, number>();
  let top = 0;
  const d = img.data;
  const expected = Math.min(d.length, total * 4);
  for (let i = 0; i + 3 < expected; i += 4) {
    const key = (((d[i] ?? 0) << 24) | ((d[i + 1] ?? 0) << 16) | ((d[i + 2] ?? 0) << 8) | (d[i + 3] ?? 0)) >>> 0;
    const n = (counts.get(key) ?? 0) + 1;
    counts.set(key, n);
    if (n > top) top = n;
  }
  return top / total;
}

/** Why an image alone proves nothing (blank or a 1x1 stub), or empty arrays when it carries content. */
export function vacuity(
  img: RgbaImage,
  label: string,
  blankShare = 0.995,
): { readonly refusals: readonly PixelRefusal[]; readonly details: readonly string[] } {
  if (img.width * img.height <= 1) {
    return { refusals: ['VACUOUS_STUB'], details: [`${label} is a ${img.width}x${img.height} stub`] };
  }
  const share = dominantShare(img);
  if (share > blankShare) {
    return {
      refusals: ['VACUOUS_BLANK_SCREEN'],
      details: [`${label} is ${round4(share * 100)}% one colour (blank above ${round4(blankShare * 100)}%)`],
    };
  }
  return { refusals: [], details: [] };
}

const rgb2y = (r: number, g: number, b: number): number => r * 0.29889531 + g * 0.58662247 + b * 0.11448223;
const rgb2i = (r: number, g: number, b: number): number => r * 0.59597799 - g * 0.2741761 - b * 0.32180189;
const rgb2q = (r: number, g: number, b: number): number => r * 0.21147017 - g * 0.52261711 + b * 0.31114694;
const blend = (c: number, a: number): number => 255 + (c - 255) * a;

function colorDelta(a: Uint8Array, b: Uint8Array, k: number, m: number, yOnly: boolean): number {
  let r1 = a[k] ?? 0;
  let g1 = a[k + 1] ?? 0;
  let b1 = a[k + 2] ?? 0;
  let r2 = b[m] ?? 0;
  let g2 = b[m + 1] ?? 0;
  let b2 = b[m + 2] ?? 0;
  const a1 = a[k + 3] ?? 0;
  const a2 = b[m + 3] ?? 0;
  if (a1 === a2 && r1 === r2 && g1 === g2 && b1 === b2) return 0;
  if (a1 < 255) {
    const f = a1 / 255;
    r1 = blend(r1, f);
    g1 = blend(g1, f);
    b1 = blend(b1, f);
  }
  if (a2 < 255) {
    const f = a2 / 255;
    r2 = blend(r2, f);
    g2 = blend(g2, f);
    b2 = blend(b2, f);
  }
  const y1 = rgb2y(r1, g1, b1);
  const y2 = rgb2y(r2, g2, b2);
  const y = y1 - y2;
  if (yOnly) return y;
  const i = rgb2i(r1, g1, b1) - rgb2i(r2, g2, b2);
  const q = rgb2q(r1, g1, b1) - rgb2q(r2, g2, b2);
  const delta = 0.5053 * y * y + 0.299 * i * i + 0.1957 * q * q;
  return y1 > y2 ? -delta : delta;
}

function hasManySiblings(d: Uint8Array, x1: number, y1: number, w: number, h: number): boolean {
  const x0 = Math.max(x1 - 1, 0);
  const y0 = Math.max(y1 - 1, 0);
  const x2 = Math.min(x1 + 1, w - 1);
  const y2 = Math.min(y1 + 1, h - 1);
  const pos = (y1 * w + x1) * 4;
  let zeroes = x1 === x0 || x1 === x2 || y1 === y0 || y1 === y2 ? 1 : 0;
  for (let x = x0; x <= x2; x++) {
    for (let y = y0; y <= y2; y++) {
      if (x === x1 && y === y1) continue;
      const p = (y * w + x) * 4;
      if (d[pos] === d[p] && d[pos + 1] === d[p + 1] && d[pos + 2] === d[p + 2] && d[pos + 3] === d[p + 3]) zeroes++;
      if (zeroes > 2) return true;
    }
  }
  return false;
}

function antialiased(d: Uint8Array, x1: number, y1: number, w: number, h: number, other: Uint8Array): boolean {
  const x0 = Math.max(x1 - 1, 0);
  const y0 = Math.max(y1 - 1, 0);
  const x2 = Math.min(x1 + 1, w - 1);
  const y2 = Math.min(y1 + 1, h - 1);
  const pos = (y1 * w + x1) * 4;
  let zeroes = x1 === x0 || x1 === x2 || y1 === y0 || y1 === y2 ? 1 : 0;
  let min = 0;
  let max = 0;
  let minX = 0;
  let minY = 0;
  let maxX = 0;
  let maxY = 0;
  for (let x = x0; x <= x2; x++) {
    for (let y = y0; y <= y2; y++) {
      if (x === x1 && y === y1) continue;
      const delta = colorDelta(d, d, pos, (y * w + x) * 4, true);
      if (delta === 0) {
        zeroes++;
        if (zeroes > 2) return false;
      } else if (delta < min) {
        min = delta;
        minX = x;
        minY = y;
      } else if (delta > max) {
        max = delta;
        maxX = x;
        maxY = y;
      }
    }
  }
  if (min === 0 || max === 0) return false;
  return (
    (hasManySiblings(d, minX, minY, w, h) && hasManySiblings(other, minX, minY, w, h)) ||
    (hasManySiblings(d, maxX, maxY, w, h) && hasManySiblings(other, maxX, maxY, w, h))
  );
}

/** Compare two RGBA images. Refusals (blank, stub, size mismatch) are always checked before any match verdict. */
export function diffImages(baseline: RgbaImage, candidate: RgbaImage, opts: DiffOptions = {}): DiffResult {
  const blank = opts.blankShare ?? 0.995;
  const t = opts.yiqThreshold ?? 0.1;
  const { width, height } = baseline;
  const total = width * height;
  const sameSize = width === candidate.width && height === candidate.height;
  const stub = total <= 1 || candidate.width * candidate.height <= 1;

  if (sameSize && !stub && (total >= NATIVE_PIXEL_THRESHOLD || forceNativeEnabled())) {
    const identical = Buffer.compare(baseline.data, candidate.data) === 0;
    const native = nativeDiffImages(baseline.data, identical ? null : candidate.data, width, height, t, opts.exact === true);
    if (native !== null) {
      const refusals: PixelRefusal[] = [];
      const details: string[] = [];
      for (const [share, label] of [
        [native.baselineShare, 'baseline'],
        [native.candidateShare, 'candidate'],
      ] as const) {
        if (share > blank) {
          if (!refusals.includes('VACUOUS_BLANK_SCREEN')) refusals.push('VACUOUS_BLANK_SCREEN');
          details.push(`${label} is ${round4(share * 100)}% one colour (blank above ${round4(blank * 100)}%)`);
        }
      }
      return {
        refusals,
        details,
        width,
        height,
        rawMismatched: native.rawMismatched,
        rawMismatchPct: round4((native.rawMismatched / total) * 100),
        perceptualMismatched: native.perceptualMismatched,
        perceptualPct: round4((native.perceptualMismatched / total) * 100),
        antialiased: native.antialiased,
        bbox: native.bbox,
        heatmap: { width, height, data: native.heatmap },
      };
    }
  }

  const refusals: PixelRefusal[] = [];
  const details: string[] = [];
  for (const [img, label] of [
    [baseline, 'baseline'],
    [candidate, 'candidate'],
  ] as const) {
    const v = vacuity(img, label, blank);
    for (const r of v.refusals) if (!refusals.includes(r)) refusals.push(r);
    details.push(...v.details);
  }
  if (!sameSize) {
    refusals.push('DIMENSION_MISMATCH');
    details.push(`baseline ${width}x${height} vs candidate ${candidate.width}x${candidate.height}`);
  }
  const empty = {
    width,
    height,
    rawMismatched: 0,
    rawMismatchPct: 0,
    perceptualMismatched: 0,
    perceptualPct: 0,
    antialiased: 0,
    bbox: null,
    heatmap: null,
  };
  if (refusals.includes('DIMENSION_MISMATCH') || refusals.includes('VACUOUS_STUB')) {
    return { refusals, details, ...empty };
  }

  const a = baseline.data;
  const b = candidate.data;
  const maxDelta = 35_215 * t * t;
  const heat = new Uint8Array(a.length);
  let raw = 0;
  let diff = 0;
  let aa = 0;
  let x0 = width;
  let y0 = height;
  let x1 = -1;
  let y1 = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const p = (y * width + x) * 4;
      const same = a[p] === b[p] && a[p + 1] === b[p + 1] && a[p + 2] === b[p + 2] && a[p + 3] === b[p + 3];
      if (!same) raw++;
      const delta = same ? 0 : colorDelta(a, b, p, p, false);
      let r: number;
      let g: number;
      let bl: number;
      if (Math.abs(delta) > maxDelta) {
        if (antialiased(a, x, y, width, height, b) || antialiased(b, x, y, width, height, a)) {
          aa++;
          r = 255;
          g = 255;
          bl = 0;
        } else {
          diff++;
          r = 255;
          g = 0;
          bl = 0;
          if (x < x0) x0 = x;
          if (y < y0) y0 = y;
          if (x > x1) x1 = x;
          if (y > y1) y1 = y;
        }
      } else {
        const grey = blend(rgb2y(a[p] ?? 0, a[p + 1] ?? 0, a[p + 2] ?? 0), 0.1 * ((a[p + 3] ?? 0) / 255));
        r = grey;
        g = grey;
        bl = grey;
      }
      if (opts.exact === true && !same) {
        r = 255;
        g = 0;
        bl = 0;
        if (x < x0) x0 = x;
        if (y < y0) y0 = y;
        if (x > x1) x1 = x;
        if (y > y1) y1 = y;
      }
      heat[p] = r;
      heat[p + 1] = g;
      heat[p + 2] = bl;
      heat[p + 3] = 255;
    }
  }
  return {
    refusals,
    details,
    width,
    height,
    rawMismatched: raw,
    rawMismatchPct: round4((raw / total) * 100),
    perceptualMismatched: diff,
    perceptualPct: round4((diff / total) * 100),
    antialiased: aa,
    bbox: x1 < 0 ? null : { x: x0, y: y0, width: x1 - x0 + 1, height: y1 - y0 + 1 },
    heatmap: { width, height, data: heat },
  };
}
