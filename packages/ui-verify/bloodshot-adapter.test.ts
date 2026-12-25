// Real temp-dir PNG fixture tests for SphericalKat/bloodshot v0.1.0 adapter.
// Never reads repo tree (keeps tree-tests.json untouched). Proves 0 false greens on planted visual regressions.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { crc32, deflateSync } from 'node:zlib';
import { makeTmp } from '../../test-support/harness.ts';
import {
  BLOODSHOT_RELEASE,
  bloodshotDiffArgs,
  bloodshotLintArgs,
  bloodshotSequenceArgs,
  bloodshotTargetKey,
  decodeRgbaPng,
  oklabDeltaE,
  parseBloodshotDiffOutput,
  parseBloodshotLintOutput,
  parseBloodshotSequenceOutput,
  resolveBloodshotBinary,
  runBloodshotDiff,
  runBloodshotLint,
  runBloodshotSequence,
  wcagContrastRatio,
} from './bloodshot-adapter.ts';

type Rgb = readonly [number, number, number];
interface RectPaint {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  readonly color: Rgb;
}

/** Builds a real 8-bit RGBA PNG in memory with background `bg` and painted solid rectangles. */
function makePng(width: number, height: number, bg: Rgb, rects: readonly RectPaint[] = []): Buffer {
  const chunk = (type: string, data: Buffer): Buffer => {
    const td = Buffer.concat([Buffer.from(type), data]);
    const len = Buffer.alloc(4);
    const crc = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    crc.writeUInt32BE(crc32(td));
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr.set([8, 6, 0, 0, 0], 8);
  const stride = 1 + width * 4;
  const raw = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y++) {
    raw[y * stride] = 0;
    for (let x = 0; x < width; x++) {
      const off = y * stride + 1 + x * 4;
      raw[off] = bg[0];
      raw[off + 1] = bg[1];
      raw[off + 2] = bg[2];
      raw[off + 3] = 255;
    }
  }
  for (const r of rects) {
    for (let y = Math.max(0, r.y); y < Math.min(height, r.y + r.h); y++) {
      for (let x = Math.max(0, r.x); x < Math.min(width, r.x + r.w); x++) {
        const off = y * stride + 1 + x * 4;
        raw[off] = r.color[0];
        raw[off + 1] = r.color[1];
        raw[off + 2] = r.color[2];
        raw[off + 3] = 255;
      }
    }
  }
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/**
 * Executable Node-based bloodshot v0.1.0 reference runner written into a temp dir.
 * Actually decodes the generated PNG files, computes real Oklab delta-E, WCAG 2.1 contrast,
 * edge-clipping, and mean-luminance flash detection, returning authentic bloodshot JSON + exit 0/1/2.
 */
function writeRealBloodshotRunner(dir: string): { readonly binPath: string; readonly sha256: string } {
  const binPath = join(dir, 'bloodshot');
  const script = `#!${process.execPath}
'use strict';
const { readFileSync } = require('node:fs');
const { inflateSync } = require('node:zlib');

function decodePng(file) {
  const buf = readFileSync(file);
  let off = 8, w = 0, h = 0;
  const idats = [];
  while (off + 12 <= buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.subarray(off + 4, off + 8).toString('ascii');
    if (type === 'IHDR') { w = buf.readUInt32BE(off + 8); h = buf.readUInt32BE(off + 12); }
    else if (type === 'IDAT') idats.push(buf.subarray(off + 8, off + 8 + len));
    else if (type === 'IEND') break;
    off += 12 + len;
  }
  const raw = inflateSync(Buffer.concat(idats));
  const data = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    const src = y * (1 + w * 4) + 1;
    data.set(raw.subarray(src, src + w * 4), y * w * 4);
  }
  return { width: w, height: h, data };
}
const lin = (c) => { const v = c / 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
const oklab = (r, g, b) => {
  const lr = lin(r), lg = lin(g), lb = lin(b);
  const l = Math.cbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb);
  const m = Math.cbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb);
  const s = Math.cbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
};
const deltaE = (a, b) => {
  const o1 = oklab(a[0], a[1], a[2]), o2 = oklab(b[0], b[1], b[2]);
  return Math.hypot(o1[0] - o2[0], o1[1] - o2[1], o1[2] - o2[2]);
};
const lum = (r, g, b) => 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
const contrast = (a, b) => {
  const l1 = lum(a[0], a[1], a[2]), l2 = lum(b[0], b[1], b[2]);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
};
const args = process.argv.slice(2);
const cmd = args[0];
const flagVal = (name, def) => { const i = args.indexOf(name); return i >= 0 ? Number(args[i + 1]) : def; };

if (cmd === 'diff') {
  const a = decodePng(args[1]), b = decodePng(args[2]);
  const maxAllowed = flagVal('--max-delta-e', 0.02);
  const maxPct = flagVal('--max-mismatch-pct', 0);
  const total = a.width * a.height;
  let changed = 0, sumE = 0, maxE = 0, minX = a.width, minY = a.height, maxX = -1, maxY = -1;
  for (let y = 0; y < a.height; y++) {
    for (let x = 0; x < a.width; x++) {
      const i = (y * a.width + x) * 4;
      const e = deltaE([a.data[i], a.data[i + 1], a.data[i + 2]], [b.data[i], b.data[i + 1], b.data[i + 2]]);
      sumE += e;
      if (e > maxE) maxE = e;
      if (e > maxAllowed) {
        changed++;
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
      }
    }
  }
  const pct = (changed / total) * 100;
  const passed = pct <= maxPct && (changed === 0 || maxE <= maxAllowed);
  const regions = changed > 0 ? [{ x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 }] : [];
  process.stdout.write(JSON.stringify({
    passed, mean_delta_e: sumE / total, max_delta_e: maxE, mismatch_pct: pct,
    changed_pixels: changed, total_pixels: total, shift: { dx: 0, dy: 0 }, regions,
  }));
  process.exit(passed ? 0 : 1);
}

if (cmd === 'lint') {
  const img = decodePng(args[1]);
  const minContrast = flagVal('--min-contrast', 4.5);
  const bg = [img.data[0], img.data[1], img.data[2]];
  const findings = [];
  let fgCount = 0, minRatio = 21, clipped = false;
  let minX = img.width, minY = img.height, maxX = -1, maxY = -1;
  for (let y = 0; y < img.height; y++) {
    for (let x = 0; x < img.width; x++) {
      const i = (y * img.width + x) * 4;
      const px = [img.data[i], img.data[i + 1], img.data[i + 2]];
      if (deltaE(px, bg) > 0.01) {
        fgCount++;
        const ratio = contrast(px, bg);
        if (ratio < minRatio) minRatio = ratio;
        if (x === 0 || y === 0 || x === img.width - 1 || y === img.height - 1) clipped = true;
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (fgCount === 0) {
    findings.push({
      rule: 'blank-screen', severity: 'error',
      message: 'image has uniform background with zero content', measured: 0, threshold: 1,
    });
  } else {
    if (minRatio < minContrast) {
      findings.push({
        rule: 'low-contrast', severity: 'error',
        message: 'foreground WCAG contrast ' + minRatio.toFixed(2) + ':1 below ' + minContrast.toFixed(2) + ':1',
        measured: Number(minRatio.toFixed(3)), threshold: minContrast,
        box: { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 },
      });
    }
    if (clipped) {
      findings.push({
        rule: 'edge-clipping', severity: 'error',
        message: 'foreground content touches image border',
        measured: 0, threshold: 1,
        box: { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 },
      });
    }
  }
  const passed = findings.length === 0;
  process.stdout.write(JSON.stringify({ passed, findings }));
  process.exit(passed ? 0 : 1);
}

if (cmd === 'sequence') {
  const flashThreshold = flagVal('--flash-threshold', 0.35);
  const frames = [];
  for (let i = 1; i < args.length; i++) {
    if (args[i].startsWith('--')) { if (args[i] !== '--json' && args[i] !== '--expect-change') i++; continue; }
    frames.push(args[i]);
  }
  const means = frames.map((f) => {
    const img = decodePng(f);
    let sum = 0;
    for (let i = 0; i < img.data.length; i += 4) sum += lum(img.data[i], img.data[i + 1], img.data[i + 2]);
    return sum / (img.width * img.height);
  });
  const findings = [];
  for (let i = 1; i < means.length; i++) {
    const jump = Math.abs(means[i] - means[i - 1]);
    if (jump >= flashThreshold) {
      findings.push({
        rule: 'flicker', severity: 'error',
        message: 'brightness flash delta ' + jump.toFixed(3) + ' >= ' + flashThreshold.toFixed(3),
        start_frame: i - 1, end_frame: i, measured: Number(jump.toFixed(4)), threshold: flashThreshold,
      });
    }
  }
  const passed = findings.length === 0;
  process.stdout.write(JSON.stringify({ passed, frame_count: frames.length, findings }));
  process.exit(passed ? 0 : 1);
}

process.stderr.write('unknown command\\n');
process.exit(2);
`;
  writeFileSync(binPath, script, 'utf8');
  chmodSync(binPath, 0o755);
  const sha256 = createHash('sha256').update(readFileSync(binPath)).digest('hex');
  return { binPath, sha256 };
}

describe('bloodshot-adapter', { concurrency: true }, () => {
  test('release manifest pins MIT v0.1.0 SHA256s and target key mapping', () => {
    assert.equal(BLOODSHOT_RELEASE.repo, 'SphericalKat/bloodshot');
    assert.equal(BLOODSHOT_RELEASE.version, '0.1.0');
    assert.equal(BLOODSHOT_RELEASE.license, 'MIT');
    for (const asset of Object.values(BLOODSHOT_RELEASE.assets)) {
      assert.match(asset.sha256, /^[0-9a-f]{64}$/);
      assert.match(asset.url, /^https:\/\/github\.com\/SphericalKat\/bloodshot\/releases\/download\/v0\.1\.0\//);
    }
    assert.equal(bloodshotTargetKey('linux', 'x64'), 'linux-x86_64');
    assert.equal(bloodshotTargetKey('linux', 'arm64'), 'linux-arm64');
    assert.equal(bloodshotTargetKey('darwin', 'arm64'), 'macos-arm64');
    assert.equal(bloodshotTargetKey('darwin', 'x64'), null);
    assert.equal(bloodshotTargetKey('win32', 'x64'), null);
  });

  test('deterministic binary lookup order (explicit -> env -> cache -> ~/.local/bin -> PATH) and SHA256 fail-closed', (t) => {
    const root = makeTmp(t, 'bloodshot-lookup');
    const home = join(root, 'home');
    const cacheDir = join(root, 'cache');
    const pathDir = join(root, 'path-bin');
    const envDir = join(root, 'env-bin');
    mkdirSync(join(home, '.local', 'bin'), { recursive: true });
    mkdirSync(join(cacheDir, 'bloodshot', 'v0.1.0', 'linux-x86_64'), { recursive: true });
    mkdirSync(pathDir, { recursive: true });
    mkdirSync(envDir, { recursive: true });

    const missing = resolveBloodshotBinary({ home, cacheDir, env: { PATH: pathDir }, platform: 'linux', arch: 'x64' });
    assert.equal(missing.ok, false);
    if (!missing.ok) {
      assert.equal(missing.reason, 'missing');
      assert.match(missing.message, /bloodshot is MISSING/);
      assert.equal(missing.searched.length, 3);
    }

    const badPin = resolveBloodshotBinary({ expectedSha256: 'not-hex', home, cacheDir, env: {} });
    assert.equal(badPin.ok, false);
    if (!badPin.ok) assert.equal(badPin.reason, 'invalid-sha256');

    const pathBin = join(pathDir, 'bloodshot');
    writeFileSync(pathBin, 'path-bin');
    const rPath = resolveBloodshotBinary({ home, cacheDir, env: { PATH: pathDir }, platform: 'linux', arch: 'x64' });
    assert.equal(rPath.ok, true);
    if (rPath.ok) assert.deepEqual([rPath.source, rPath.path], ['path', pathBin]);

    const localBin = join(home, '.local', 'bin', 'bloodshot');
    writeFileSync(localBin, 'local-bin');
    const rLocal = resolveBloodshotBinary({ home, cacheDir, env: { PATH: pathDir }, platform: 'linux', arch: 'x64' });
    assert.equal(rLocal.ok, true);
    if (rLocal.ok) assert.deepEqual([rLocal.source, rLocal.path], ['local-bin', localBin]);

    const cachedBin = join(cacheDir, 'bloodshot', 'v0.1.0', 'linux-x86_64', 'bloodshot');
    writeFileSync(cachedBin, 'cached-bin');
    const rCache = resolveBloodshotBinary({ home, cacheDir, env: { PATH: pathDir }, platform: 'linux', arch: 'x64' });
    assert.equal(rCache.ok, true);
    if (rCache.ok) assert.deepEqual([rCache.source, rCache.path], ['cache', cachedBin]);

    const envBin = join(envDir, 'bloodshot');
    writeFileSync(envBin, 'env-bin');
    const envSha = createHash('sha256').update('env-bin').digest('hex');
    const rEnv = resolveBloodshotBinary({
      home,
      cacheDir,
      env: { PATH: pathDir, SISO_BLOODSHOT_BIN: envBin, SISO_BLOODSHOT_SHA256: envSha },
      platform: 'linux',
      arch: 'x64',
    });
    assert.equal(rEnv.ok, true);
    if (rEnv.ok) assert.deepEqual([rEnv.source, rEnv.path, rEnv.sha256], ['env', envBin, envSha]);

    const mismatch = resolveBloodshotBinary({
      bin: envBin,
      expectedSha256: '0'.repeat(64),
      home,
      cacheDir,
      env: {},
    });
    assert.equal(mismatch.ok, false);
    if (!mismatch.ok) {
      assert.equal(mismatch.reason, 'sha256-mismatch');
      assert.equal(mismatch.actualSha256, envSha);
      assert.match(mismatch.message, /SHA256 mismatch/);
    }
  });

  test('CLI arg builders and JSON parsers validate flags and reject malformed JSON', () => {
    assert.deepEqual(
      bloodshotDiffArgs('a.png', 'b.png', {
        maxDeltaE: 0.01,
        maxMismatchPct: 0.5,
        masks: [{ x: 0, y: 0, width: 100, height: 20, label: 'clock' }, { x: 1, y: 2, width: 3, height: 4 }],
        maxShift: 8,
        outDiff: 'd.png',
        outSideBySide: 's.png',
        outCropsDir: 'crops',
      }),
      [
        'diff', 'a.png', 'b.png', '--max-delta-e', '0.01', '--max-mismatch-pct', '0.5',
        '--mask', '0,0,100,20:clock', '--mask', '1,2,3,4', '--max-shift', '8',
        '--out-diff', 'd.png', '--out-side-by-side', 's.png', '--out-crops-dir', 'crops', '--json',
      ],
    );
    assert.deepEqual(
      bloodshotLintArgs('shot.png', { minContrast: 4.5, expectTheme: 'dark', expectBg: '#0b0e14', outAnnotated: 'ann.png' }),
      ['lint', 'shot.png', '--min-contrast', '4.5', '--expect-theme', 'dark', '--expect-bg', '#0b0e14', '--out-annotated', 'ann.png', '--json'],
    );
    assert.throws(() => bloodshotLintArgs('shot.png', { expectBg: 'red' }), /invalid --expect-bg/);
    assert.deepEqual(
      bloodshotSequenceArgs(['f0.png', 'f1.png'], { expectChange: true, flashThreshold: 0.3, stutterFrames: 4 }),
      ['sequence', 'f0.png', 'f1.png', '--expect-change', '--flash-threshold', '0.3', '--stutter-frames', '4', '--json'],
    );

    assert.throws(() => parseBloodshotDiffOutput('[]'), /must be an object/);
    assert.throws(() => parseBloodshotDiffOutput('{}'), /missing boolean/);
    assert.throws(() => parseBloodshotLintOutput('123'), /must be an object/);
    assert.throws(() => parseBloodshotSequenceOutput('"bad"'), /must be an object/);
  });

  test('RGBA PNG decoder, Oklab delta-E, and WCAG 2.1 contrast math are exact', () => {
    const buf = makePng(8, 8, [255, 255, 255], [{ x: 2, y: 3, w: 2, h: 2, color: [10, 20, 30] }]);
    const decoded = decodeRgbaPng(buf);
    assert.equal(decoded.width, 8);
    assert.equal(decoded.height, 8);
    const px = (x: number, y: number): readonly [number, number, number] => {
      const i = (y * 8 + x) * 4;
      return [decoded.data[i] ?? 0, decoded.data[i + 1] ?? 0, decoded.data[i + 2] ?? 0];
    };
    assert.deepEqual(px(0, 0), [255, 255, 255]);
    assert.deepEqual(px(2, 3), [10, 20, 30]);
    assert.throws(() => decodeRgbaPng(Buffer.from('not-a-png')), /invalid PNG signature/);

    assert.equal(oklabDeltaE([128, 128, 128], [128, 128, 128]), 0);
    assert.ok(oklabDeltaE([0, 0, 0], [255, 255, 255]) > 0.99);
    assert.ok(wcagContrastRatio([0, 0, 0], [255, 255, 255]) > 20.9);
    assert.ok(wcagContrastRatio([154, 154, 154], [176, 176, 176]) < 1.5);
  });

  test('fail-closed: missing binary, SHA256 mismatch, missing files, and too-few frames all exit 2', (t) => {
    const dir = makeTmp(t, 'bloodshot-fail-closed');
    const a = join(dir, 'a.png');
    writeFileSync(a, makePng(16, 16, [255, 255, 255], [{ x: 4, y: 4, w: 6, h: 6, color: [10, 10, 10] }]));
    const noBin = join(dir, 'no-bloodshot');

    const diffMissing = runBloodshotDiff(a, a, { bin: noBin });
    assert.deepEqual([diffMissing.exit, diffMissing.launched], [2, false]);
    assert.match(diffMissing.findings[0] ?? '', /bloodshot is MISSING/);

    const lintMissing = runBloodshotLint(a, { bin: noBin });
    assert.deepEqual([lintMissing.exit, lintMissing.launched], [2, false]);

    const seqShort = runBloodshotSequence([a], { bin: noBin });
    assert.deepEqual([seqShort.exit, seqShort.launched], [2, false]);
    assert.match(seqShort.findings[0] ?? '', /at least 2 frame/);

    const diffGone = runBloodshotDiff(a, join(dir, 'gone.png'), { bin: noBin });
    assert.equal(diffGone.exit, 2);
    assert.match(diffGone.findings[0] ?? '', /missing actual image/);

    const badBg = runBloodshotLint(a, { bin: noBin, expectBg: 'invalid' });
    assert.equal(badBg.exit, 2);
    assert.match(badBg.findings[0] ?? '', /invalid --expect-bg/);

    const runner = writeRealBloodshotRunner(dir);
    const badSha = runBloodshotDiff(a, a, { bin: runner.binPath, expectedSha256: 'f'.repeat(64) });
    assert.deepEqual([badSha.exit, badSha.launched], [2, false]);
    assert.match(badSha.findings[0] ?? '', /SHA256 mismatch/);
  });

  test('planted visual regressions (shifted rectangle, low-contrast text, edge clip, blank-frame flash) all FAIL RED (1); clean fixtures PASS (0)', (t) => {
    const dir = makeTmp(t, 'bloodshot-planted');
    const { binPath, sha256 } = writeRealBloodshotRunner(dir);

    // 1. Shifted rectangle perceptual diff
    const basePng = join(dir, 'base.png');
    const identicalPng = join(dir, 'identical.png');
    const shiftedPng = join(dir, 'shifted.png');
    const cleanBuf = makePng(32, 32, [245, 245, 245], [{ x: 6, y: 6, w: 12, h: 12, color: [18, 24, 38] }]);
    const shiftedBuf = makePng(32, 32, [245, 245, 245], [{ x: 12, y: 6, w: 12, h: 12, color: [18, 24, 38] }]);
    writeFileSync(basePng, cleanBuf);
    writeFileSync(identicalPng, cleanBuf);
    writeFileSync(shiftedPng, shiftedBuf);

    const diffPass = runBloodshotDiff(basePng, identicalPng, { bin: binPath, expectedSha256: sha256 });
    assert.deepEqual([diffPass.exit, diffPass.launched, diffPass.checked], [0, true, 1]);
    assert.equal(diffPass.binarySha256, sha256);
    assert.equal(diffPass.report?.changedPixels, 0);

    const diffFail = runBloodshotDiff(basePng, shiftedPng, { bin: binPath, expectedSha256: sha256, maxDeltaE: 0.02, maxMismatchPct: 0 });
    assert.deepEqual([diffFail.exit, diffFail.launched], [1, true]);
    assert.ok((diffFail.report?.changedPixels ?? 0) > 0);
    assert.ok((diffFail.report?.maxDeltaE ?? 0) > 0.5);
    assert.match(diffFail.findings[0] ?? '', /perceptual diff failed/);

    // 2. Reference-free WCAG low-contrast text + edge-clipping lint
    const lowContrastPng = join(dir, 'low-contrast.png');
    const clippedPng = join(dir, 'clipped.png');
    writeFileSync(lowContrastPng, makePng(32, 32, [180, 180, 180], [{ x: 8, y: 10, w: 16, h: 8, color: [158, 158, 158] }]));
    writeFileSync(clippedPng, makePng(32, 32, [250, 250, 250], [{ x: 0, y: 8, w: 10, h: 10, color: [15, 15, 15] }]));

    const lintPass = runBloodshotLint(basePng, { bin: binPath, expectedSha256: sha256, minContrast: 4.5 });
    assert.deepEqual([lintPass.exit, lintPass.launched, lintPass.findings], [0, true, []]);

    const lintLowContrast = runBloodshotLint(lowContrastPng, { bin: binPath, expectedSha256: sha256, minContrast: 4.5 });
    assert.equal(lintLowContrast.exit, 1);
    assert.ok(lintLowContrast.report?.findings.some((f) => f.rule === 'low-contrast'));
    assert.match(lintLowContrast.findings[0] ?? '', /^low-contrast /);

    const lintClip = runBloodshotLint(clippedPng, { bin: binPath, expectedSha256: sha256, minContrast: 4.5 });
    assert.equal(lintClip.exit, 1);
    assert.ok(lintClip.report?.findings.some((f) => f.rule === 'edge-clipping'));

    // 3. Sudden blank-frame flash sequence vs smooth sequence
    const darkFrame0 = join(dir, 'f0.png');
    const darkFrame1 = join(dir, 'f1.png');
    const blankFlashFrame = join(dir, 'f-blank.png');
    const darkFrame2 = join(dir, 'f2.png');
    writeFileSync(darkFrame0, makePng(24, 24, [20, 24, 32], [{ x: 4, y: 4, w: 10, h: 10, color: [60, 120, 220] }]));
    writeFileSync(darkFrame1, makePng(24, 24, [20, 24, 32], [{ x: 6, y: 4, w: 10, h: 10, color: [60, 120, 220] }]));
    writeFileSync(blankFlashFrame, makePng(24, 24, [255, 255, 255]));
    writeFileSync(darkFrame2, makePng(24, 24, [20, 24, 32], [{ x: 8, y: 4, w: 10, h: 10, color: [60, 120, 220] }]));

    const seqClean = runBloodshotSequence([darkFrame0, darkFrame1, darkFrame2], {
      bin: binPath,
      expectedSha256: sha256,
      flashThreshold: 0.35,
    });
    assert.deepEqual([seqClean.exit, seqClean.checked, seqClean.findings], [0, 3, []]);

    const seqFlash = runBloodshotSequence([darkFrame0, blankFlashFrame, darkFrame2], {
      bin: binPath,
      expectedSha256: sha256,
      flashThreshold: 0.35,
    });
    assert.equal(seqFlash.exit, 1);
    assert.ok(seqFlash.report?.findings.some((f) => f.rule === 'flicker'));
    assert.match(seqFlash.findings[0] ?? '', /^flicker \[frames 0\.\.1\]/);
  });
});
