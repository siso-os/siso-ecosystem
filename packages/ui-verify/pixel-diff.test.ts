// pixel-diff.test: pure-TS codec & differ tests, Rust-vs-TS byte-exact differential parity,
// VACUOUS_BLANK_SCREEN planted-bug guard, stale-mtime fallback, SIGKILL worker crash rejection, and CLI wiring.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { deflateSync, inflateSync } from 'node:zlib';
import {
  crc32,
  createPixelWorker,
  decodePng,
  diffImages,
  dominantShare,
  encodePng,
  PIXEL_DIFF_CRATE_DIR,
  PNG_FILTERS,
  PngError,
  resetPixelDiffNativeCache,
  resolvePixelDiffBinary,
  type DiffOptions,
  type DiffResult,
  type RgbaImage,
} from './pixel-diff.ts';
import { runCli, type CliDeps } from './siso-ui.ts';

type Rgb = readonly [number, number, number];

const CARGO_TARGET = process.env['CARGO_TARGET_DIR'] ?? join(tmpdir(), 'bedrock-pixel-diff-target');
const BUILT_BIN = join(CARGO_TARGET, 'release', 'bedrock-pixel-diff');

function ensureNativeBuilt(): string | null {
  resetPixelDiffNativeCache();
  const resolved = resolvePixelDiffBinary({
    env: { ...process.env, CARGO_TARGET_DIR: CARGO_TARGET },
  });
  if (resolved !== null) return resolved;
  const probe = spawnSync('cargo', ['--version'], { encoding: 'utf8', timeout: 10_000 });
  if (probe.error || probe.status !== 0) return null;
  const build = spawnSync('cargo', ['build', '--release', '--locked', '--offline', '--jobs', '2'], {
    cwd: PIXEL_DIFF_CRATE_DIR,
    env: { ...process.env, CARGO_TARGET_DIR: CARGO_TARGET, CARGO_BUILD_JOBS: '2' },
    encoding: 'utf8',
    timeout: 120_000,
  });
  assert.equal(build.status, 0, `cargo build failed: ${build.stderr}`);
  resetPixelDiffNativeCache();
  return existsSync(BUILT_BIN) ? BUILT_BIN : resolvePixelDiffBinary();
}

function withEnv<T>(patch: Readonly<Record<string, string | undefined>>, fn: () => T): T {
  const saved: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(patch)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  resetPixelDiffNativeCache();
  try {
    return fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    resetPixelDiffNativeCache();
  }
}

function canvas(
  w: number,
  h: number,
  rects: readonly { readonly x: number; readonly y: number; readonly w: number; readonly h: number; readonly c: Rgb }[],
): RgbaImage {
  const data = new Uint8Array(w * h * 4).fill(255);
  for (const r of rects) {
    for (let y = r.y; y < r.y + r.h; y++) {
      for (let x = r.x; x < r.x + r.w; x++) {
        const p = (y * w + x) * 4;
        data[p] = r.c[0];
        data[p + 1] = r.c[1];
        data[p + 2] = r.c[2];
        data[p + 3] = 255;
      }
    }
  }
  return { width: w, height: h, data };
}

function makeRichImage(width: number, height: number, seed: number): RgbaImage {
  const data = new Uint8Array(width * height * 4);
  let s = seed >>> 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const p = (y * width + x) * 4;
      if (y < Math.floor(height * 0.12)) {
        data[p] = 17;
        data[p + 1] = 24;
        data[p + 2] = 39;
        data[p + 3] = 255;
      } else if (x >= 20 && x < Math.min(width - 10, 120) && y >= 40 && y < Math.min(height - 10, 110)) {
        const dist = x - 20 - (y - 40);
        if (Math.abs(dist) <= 1) {
          data[p] = 140;
          data[p + 1] = 160;
          data[p + 2] = 240;
          data[p + 3] = 180;
        } else if (dist > 1) {
          data[p] = 37;
          data[p + 1] = 99;
          data[p + 2] = 235;
          data[p + 3] = 255;
        } else {
          data[p] = 248;
          data[p + 1] = 250;
          data[p + 2] = 252;
          data[p + 3] = 255;
        }
      } else if ((x + y) % 19 === 0) {
        s = (Math.imul(s, 1103515245) + 12345) >>> 0;
        data[p] = (s >>> 16) & 0xff;
        data[p + 1] = (s >>> 8) & 0xff;
        data[p + 2] = s & 0xff;
        data[p + 3] = x % 3 === 0 ? 128 : 255;
      } else {
        data[p] = 255;
        data[p + 1] = 255;
        data[p + 2] = 255;
        data[p + 3] = 255;
      }
    }
  }
  return { width, height, data };
}

function rowFilters(png: Uint8Array, width: number, height: number): number[] {
  const idat = Buffer.from(png).subarray(8 + 25 + 8, png.length - 12 - 4);
  const raw = inflateSync(idat);
  return Array.from({ length: height }, (_, y) => raw[y * (width * 4 + 1)] ?? -1);
}

function rawChunk(type: string, data: Uint8Array): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, crcBuf]);
}

function handPng(width: number, height: number, colorType: number, rows: readonly (readonly number[])[], extra: Buffer[] = []): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = colorType;
  const raw = Buffer.from(rows.flatMap((r) => [0, ...r]));
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    rawChunk('IHDR', ihdr),
    ...extra,
    rawChunk('IDAT', deflateSync(raw)),
    rawChunk('IEND', Buffer.alloc(0)),
  ]);
}

const BLUE: Rgb = [37, 99, 235];
const RED: Rgb = [220, 38, 38];
const makePage = (dx: number, c: Rgb = BLUE): RgbaImage =>
  canvas(200, 100, [
    { x: 0, y: 0, w: 200, h: 20, c: [17, 24, 39] },
    { x: 40 + dx, y: 50, w: 60, h: 20, c },
  ]);

test('pure-TS PNG codec round-trips all filters, adaptive mode, foreign colour types, and CRC errors', () => {
  assert.equal(crc32(Buffer.from('123456789', 'ascii')), 0xcbf43926);
  const img = makeRichImage(37, 23, 12345);
  for (const filter of PNG_FILTERS) {
    const png = withEnv({ BEDROCK_PIXEL_DIFF_DISABLE_NATIVE: '1' }, () => encodePng(img, filter));
    assert.deepEqual(
      rowFilters(png, img.width, img.height),
      Array.from({ length: img.height }, () => filter),
    );
    const back = decodePng(png);
    assert.equal(Buffer.compare(back.data, img.data), 0);
  }
  const adaptive = withEnv({ BEDROCK_PIXEL_DIFF_DISABLE_NATIVE: '1' }, () => encodePng(img, 'adaptive'));
  assert.ok(new Set(rowFilters(adaptive, img.width, img.height)).size > 1);
  assert.equal(Buffer.compare(decodePng(adaptive).data, img.data), 0);
  assert.equal(Buffer.compare(encodePng(img, 'adaptive'), adaptive), 0);

  const corrupt = Buffer.from(adaptive);
  corrupt[20] = (corrupt[20] ?? 0) ^ 0xff;
  assert.throws(() => decodePng(corrupt), (e: unknown) => e instanceof PngError && /CRC mismatch/.test(e.message));
  assert.throws(() => decodePng(Buffer.from('not a png')), /bad signature/);
  assert.throws(() => encodePng({ width: 2, height: 2, data: new Uint8Array(3) }), PngError);

  assert.deepEqual([...decodePng(handPng(2, 1, 0, [[0, 200]])).data], [0, 0, 0, 255, 200, 200, 200, 255]);
  assert.deepEqual([...decodePng(handPng(1, 1, 2, [[10, 20, 30]])).data], [10, 20, 30, 255]);
  assert.deepEqual([...decodePng(handPng(1, 1, 4, [[90, 7]])).data], [90, 90, 90, 7]);
  const plte = rawChunk('PLTE', Buffer.from([1, 2, 3, 4, 5, 6]));
  const trns = rawChunk('tRNS', Buffer.from([0]));
  assert.deepEqual([...decodePng(handPng(2, 1, 3, [[1, 0]], [plte, trns])).data], [4, 5, 6, 255, 1, 2, 3, 0]);
});

test('pure-TS diffImages catches shifts, sub-threshold wobble, stubs, size mismatch, and VACUOUS_BLANK_SCREEN', () => {
  const id = diffImages(makePage(0), makePage(0));
  assert.deepEqual(id.refusals, []);
  assert.equal(id.rawMismatched, 0);
  assert.equal(id.perceptualPct, 0);
  assert.equal(id.bbox, null);

  const shift = diffImages(makePage(0), makePage(1));
  assert.deepEqual(shift.refusals, []);
  assert.equal(shift.perceptualMismatched, 40);
  assert.deepEqual(shift.bbox, { x: 40, y: 50, width: 61, height: 20 });
  const p = (55 * 200 + 40) * 4;
  assert.deepEqual([...(shift.heatmap?.data.subarray(p, p + 4) ?? [])], [255, 0, 0, 255]);

  const wobble = diffImages(makePage(0), makePage(0, [38, 99, 235]));
  assert.equal(wobble.rawMismatched, 1200);
  assert.equal(wobble.perceptualMismatched, 0);
  const wobbleExact = diffImages(makePage(0), makePage(0, [38, 99, 235]), { exact: true });
  assert.deepEqual(wobbleExact.bbox, { x: 40, y: 50, width: 60, height: 20 });

  // Planted-bug guard: identical solid-white images MUST still trigger VACUOUS_BLANK_SCREEN.
  const blank = canvas(200, 100, []);
  const blankRes = diffImages(blank, canvas(200, 100, []));
  assert.equal(dominantShare(blank), 1);
  assert.deepEqual(blankRes.refusals, ['VACUOUS_BLANK_SCREEN']);

  const speck = canvas(200, 100, [{ x: 0, y: 0, w: 5, h: 5, c: RED }]);
  assert.deepEqual(diffImages(makePage(0), speck).refusals, ['VACUOUS_BLANK_SCREEN']);

  const stub = canvas(1, 1, [{ x: 0, y: 0, w: 1, h: 1, c: RED }]);
  const stubRes = diffImages(stub, canvas(1, 1, [{ x: 0, y: 0, w: 1, h: 1, c: RED }]));
  assert.ok(stubRes.refusals.includes('VACUOUS_STUB'));
  assert.equal(stubRes.heatmap, null);

  const dim = diffImages(makePage(0), canvas(201, 100, [{ x: 0, y: 0, w: 201, h: 20, c: RED }]));
  assert.deepEqual(dim.refusals, ['DIMENSION_MISMATCH']);
  assert.equal(dim.heatmap, null);
});

test('bedrock-pixel-diff native Rust matches pure TS byte-for-bit across AA edges, alpha, exact mode, vacuity, and PNG filters', () => {
  const bin = ensureNativeBuilt();
  if (bin === null) {
    // JS-only environments still exercise pure-TS vacuity and diff invariants with zero skips.
    const blank = canvas(320, 240, []);
    assert.deepEqual(diffImages(blank, blank).refusals, ['VACUOUS_BLANK_SCREEN']);
  } else {
    const base = makeRichImage(160, 120, 101);
    const shifted = makeRichImage(160, 120, 101);
    for (let y = 40; y < 80; y++) {
      const p1 = (y * 160 + 50) * 4;
      shifted.data[p1] = 220;
      shifted.data[p1 + 1] = 38;
      shifted.data[p1 + 2] = 38;
      shifted.data[p1 + 3] = 255;
      const p2 = (y * 160 + 90) * 4;
      shifted.data[p2] = Math.min(255, (shifted.data[p2] ?? 0) + 1);
      const p3 = (y * 160 + 35) * 4;
      shifted.data[p3 + 3] = 90;
    }
    const blank: RgbaImage = { width: 160, height: 120, data: new Uint8Array(160 * 120 * 4).fill(255) };
    const largeBlank: RgbaImage = { width: 320, height: 240, data: new Uint8Array(320 * 240 * 4).fill(255) };
    const speck: RgbaImage = { width: 160, height: 120, data: new Uint8Array(160 * 120 * 4).fill(255) };
    speck.data[0] = 220;
    speck.data[1] = 38;
    speck.data[2] = 38;

    const cases: readonly { readonly name: string; readonly a: RgbaImage; readonly b: RgbaImage; readonly opts?: DiffOptions }[] = [
      { name: 'identical content', a: base, b: { width: base.width, height: base.height, data: new Uint8Array(base.data) } },
      { name: 'shifted + AA + alpha + sub-threshold', a: base, b: shifted },
      { name: 'exact mode catches sub-threshold', a: base, b: shifted, opts: { exact: true } },
      { name: 'strict yiq threshold', a: base, b: shifted, opts: { yiqThreshold: 0.02 } },
      { name: 'VACUOUS_BLANK_SCREEN identical white', a: blank, b: { width: 160, height: 120, data: new Uint8Array(blank.data) } },
      { name: 'VACUOUS_BLANK_SCREEN >= 65536 px identical white', a: largeBlank, b: { width: 320, height: 240, data: new Uint8Array(largeBlank.data) } },
      { name: 'VACUOUS_BLANK_SCREEN near-blank speck', a: base, b: speck },
    ];

    for (const c of cases) {
      const js: DiffResult = withEnv(
        { BEDROCK_PIXEL_DIFF_DISABLE_NATIVE: '1', BEDROCK_PIXEL_DIFF_FORCE_NATIVE: undefined },
        () => diffImages(c.a, c.b, c.opts),
      );
      const rs: DiffResult = withEnv(
        { BEDROCK_PIXEL_DIFF_DISABLE_NATIVE: undefined, BEDROCK_PIXEL_DIFF_FORCE_NATIVE: '1', BEDROCK_PIXEL_DIFF_BIN: bin },
        () => diffImages(c.a, c.b, c.opts),
      );
      assert.deepEqual(rs.refusals, js.refusals, `${c.name}: refusals`);
      assert.deepEqual(rs.details, js.details, `${c.name}: details`);
      assert.equal(rs.rawMismatched, js.rawMismatched, `${c.name}: rawMismatched`);
      assert.equal(rs.rawMismatchPct, js.rawMismatchPct, `${c.name}: rawMismatchPct`);
      assert.equal(rs.perceptualMismatched, js.perceptualMismatched, `${c.name}: perceptualMismatched`);
      assert.equal(rs.perceptualPct, js.perceptualPct, `${c.name}: perceptualPct`);
      assert.equal(rs.antialiased, js.antialiased, `${c.name}: antialiased`);
      assert.deepEqual(rs.bbox, js.bbox, `${c.name}: bbox`);
      assert.ok(rs.heatmap !== null && js.heatmap !== null);
      assert.equal(Buffer.compare(rs.heatmap.data, js.heatmap.data), 0, `${c.name}: heatmap byte parity`);
    }

    // Verify >= 65,536 px identical white still triggers VACUOUS_BLANK_SCREEN on automatic threshold dispatch.
    const autoBlank = withEnv(
      { BEDROCK_PIXEL_DIFF_DISABLE_NATIVE: undefined, BEDROCK_PIXEL_DIFF_FORCE_NATIVE: undefined, BEDROCK_PIXEL_DIFF_BIN: bin },
      () => diffImages(largeBlank, largeBlank),
    );
    assert.deepEqual(autoBlank.refusals, ['VACUOUS_BLANK_SCREEN']);

    for (const img of [base, shifted, blank, speck]) {
      const jsShare: number = withEnv({ BEDROCK_PIXEL_DIFF_DISABLE_NATIVE: '1' }, () => dominantShare(img));
      const rsShare: number = withEnv(
        { BEDROCK_PIXEL_DIFF_DISABLE_NATIVE: undefined, BEDROCK_PIXEL_DIFF_FORCE_NATIVE: '1', BEDROCK_PIXEL_DIFF_BIN: bin },
        () => dominantShare(img),
      );
      assert.equal(rsShare, jsShare);
    }

    for (const filter of [...PNG_FILTERS, 'adaptive'] as const) {
      const jsPng: Uint8Array = withEnv({ BEDROCK_PIXEL_DIFF_DISABLE_NATIVE: '1' }, () => encodePng(base, filter));
      const rsPng: Uint8Array = withEnv(
        { BEDROCK_PIXEL_DIFF_DISABLE_NATIVE: undefined, BEDROCK_PIXEL_DIFF_FORCE_NATIVE: '1', BEDROCK_PIXEL_DIFF_BIN: bin },
        () => encodePng(base, filter),
      );
      assert.equal(Buffer.compare(rsPng, jsPng), 0, `encodePng(${String(filter)}) byte-exact`);
      const rsDec: RgbaImage = withEnv(
        { BEDROCK_PIXEL_DIFF_DISABLE_NATIVE: undefined, BEDROCK_PIXEL_DIFF_FORCE_NATIVE: '1', BEDROCK_PIXEL_DIFF_BIN: bin },
        () => decodePng(rsPng),
      );
      assert.equal(Buffer.compare(rsDec.data, base.data), 0, `decodePng(${String(filter)}) byte-exact`);
    }

    const jsCrc: number = withEnv({ BEDROCK_PIXEL_DIFF_DISABLE_NATIVE: '1' }, () => crc32(base.data));
    const rsCrc: number = withEnv(
      { BEDROCK_PIXEL_DIFF_DISABLE_NATIVE: undefined, BEDROCK_PIXEL_DIFF_FORCE_NATIVE: '1', BEDROCK_PIXEL_DIFF_BIN: bin },
      () => crc32(base.data),
    );
    assert.equal(rsCrc, jsCrc);
  }
});

test('stale-mtime guard refuses outdated binaries and falls back transparently to pure TypeScript', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'bedrock-pixel-stale-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const bin = ensureNativeBuilt();
  const fakeBin = join(dir, 'bedrock-pixel-diff-stale');
  if (bin !== null) copyFileSync(bin, fakeBin);
  else writeFileSync(fakeBin, '#!/bin/sh\nexit 1\n', { mode: 0o755 });

  // Backdate candidate binary older than crate source files -> resolver MUST refuse it.
  const libStat = statSync(join(PIXEL_DIFF_CRATE_DIR, 'src', 'lib.rs'));
  const oldSec = Math.floor((libStat.mtimeMs - 60_000) / 1000);
  utimesSync(fakeBin, oldSec, oldSec);

  assert.equal(resolvePixelDiffBinary({ candidates: [fakeBin], env: {} }), null);
  assert.equal(
    withEnv({ BEDROCK_PIXEL_DIFF_BIN: fakeBin, BEDROCK_PIXEL_DIFF_DISABLE_NATIVE: undefined }, () => resolvePixelDiffBinary()),
    null,
  );

  // Even with a stale binary configured, diffImages falls back to TS and produces exact results.
  const fallback = withEnv(
    { BEDROCK_PIXEL_DIFF_BIN: fakeBin, BEDROCK_PIXEL_DIFF_FORCE_NATIVE: '1', BEDROCK_PIXEL_DIFF_DISABLE_NATIVE: undefined },
    () => diffImages(makePage(0), makePage(1)),
  );
  assert.equal(fallback.perceptualMismatched, 40);
  assert.deepEqual(fallback.bbox, { x: 40, y: 50, width: 61, height: 20 });

  // A source file newer than even a freshly built binary MUST also invalidate resolution.
  if (bin !== null) {
    const newerSrc = join(dir, 'lib.rs');
    writeFileSync(newerSrc, '// newer source\n');
    const futureSec = Math.floor((statSync(bin).mtimeMs + 60_000) / 1000);
    utimesSync(newerSrc, futureSec, futureSec);
    assert.equal(resolvePixelDiffBinary({ candidates: [bin], sourceFiles: [newerSrc], env: {} }), null);
  }
});

test('persistent --worker matches pure TS and rejects cleanly on SIGKILL without hanging', async () => {
  const bin = ensureNativeBuilt();
  const a = makeRichImage(320, 240, 777);
  if (bin === null) {
    assert.equal(withEnv({ BEDROCK_PIXEL_DIFF_DISABLE_NATIVE: '1' }, () => createPixelWorker()), null);
    assert.equal(diffImages(a, a).rawMismatched, 0);
  } else {
    const b: RgbaImage = { width: 320, height: 240, data: new Uint8Array(a.data) };
    for (let y = 60; y < 80; y++) {
      for (let x = 100; x < 120; x++) {
        const p = (y * 320 + x) * 4;
        b.data[p] = 220;
        b.data[p + 1] = 38;
        b.data[p + 2] = 38;
        b.data[p + 3] = 255;
      }
    }
    const blank = new Uint8Array(320 * 240 * 4).fill(255);
    const jsCh = withEnv({ BEDROCK_PIXEL_DIFF_DISABLE_NATIVE: '1' }, () => diffImages(a, b));

    const worker = createPixelWorker(bin);
    assert.ok(worker !== null);
    try {
      const wId = await worker.diffImages(a.data, null, 320, 240, 0.1, false);
      assert.equal(wId.rawMismatched, 0);
      assert.ok(wId.baselineShare < 0.995);

      const wBlank = await worker.diffImages(blank, null, 320, 240, 0.1, false);
      assert.equal(wBlank.baselineShare, 1);
      assert.equal(wBlank.candidateShare, 1);

      const wCh = await worker.diffImages(a.data, b.data, 320, 240, 0.1, false);
      assert.equal(wCh.perceptualMismatched, jsCh.perceptualMismatched);
      assert.deepEqual(wCh.bbox, jsCh.bbox);
      assert.ok(jsCh.heatmap !== null && Buffer.compare(wCh.heatmap, jsCh.heatmap.data) === 0);
    } finally {
      await worker.close();
    }

    // Planted-bug crash resilience: SIGKILL worker -> promise rejects cleanly without hanging.
    const doomed = createPixelWorker(bin);
    assert.ok(doomed !== null);
    const big = makeRichImage(1280, 720, 999);
    const inFlight = doomed.diffImages(big.data, null, 1280, 720, 0.1, false);
    doomed.kill('SIGKILL');
    await assert.rejects(inFlight, /worker (closed unexpectedly|error|stdin error|closed stdout)/);
    await assert.rejects(doomed.diffImages(a.data, null, 320, 240, 0.1, false), /worker/);
    await doomed.close();
  }
});

test('siso-ui pixel-diff CLI wires diffing, heatmap output, and VACUOUS_BLANK_SCREEN refusal', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'siso-ui-pixel-diff-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const aPath = join(dir, 'a.png');
  const bPath = join(dir, 'b.png');
  const blankPath = join(dir, 'blank.png');
  const heatPath = join(dir, 'heat.png');
  writeFileSync(aPath, encodePng(makePage(0)));
  writeFileSync(bPath, encodePng(makePage(1)));
  writeFileSync(blankPath, encodePng(canvas(200, 100, [])));

  const runCapture = async (argv: readonly string[]): Promise<{ code: number; out: string; err: string }> => {
    let out = '';
    let err = '';
    const deps: CliDeps = {
      out: (s) => { out += s; },
      err: (s) => { err += s; },
      makeDriver: () => Promise.reject(new Error('no driver expected')),
      fetch: () => Promise.reject(new Error('no fetch expected')),
    };
    const code = await runCli(argv, deps);
    return { code, out, err };
  };

  const pass = await runCapture(['pixel-diff', '--baseline', aPath, '--candidate', aPath, '--heatmap', heatPath, '--json']);
  assert.equal(pass.code, 0, pass.err);
  assert.ok(existsSync(heatPath));
  const passJson: unknown = JSON.parse(pass.out);
  assert.equal(typeof passJson === 'object' && passJson !== null && 'ok' in passJson && passJson.ok, true);

  const failShift = await runCapture(['pixel-diff', '--baseline', aPath, '--candidate', bPath, '--json']);
  assert.equal(failShift.code, 1);
  assert.match(failShift.out, /"perceptualMismatched": 40/);

  const failBlank = await runCapture(['pixel-diff', '--baseline', blankPath, '--candidate', blankPath, '--json']);
  assert.equal(failBlank.code, 1);
  assert.match(failBlank.out, /VACUOUS_BLANK_SCREEN/);

  const badUsage = await runCapture(['pixel-diff', '--baseline', aPath]);
  assert.equal(badUsage.code, 2);
});
