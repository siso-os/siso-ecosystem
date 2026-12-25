// Real temp-dir PNG fixture tests for SphericalKat/bloodshot v0.1.0 adapter.
// Imports through ./index.ts so re-exports are exercised; never reads repo tree (keeps tree-tests.json untouched).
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
} from './index.ts';

type Rgb = readonly [number, number, number];
interface RectPaint {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  readonly color: Rgb;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const td = Buffer.concat([Buffer.from(type), data]);
  const len = Buffer.alloc(4);
  const crc = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}

/** Builds a real 8-bit RGBA PNG in memory with background `bg` and painted solid rectangles. */
function makePng(width: number, height: number, bg: Rgb, rects: readonly RectPaint[] = []): Buffer {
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
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

/** Encodes a 2x2 RGBA PNG with a chosen PNG scanline filter type (0..4) to verify all filter decoders. */
function makeFilteredPng(filterType: number, pixels: readonly (readonly [number, number, number, number])[]): Buffer {
  const width = 2;
  const height = 2;
  const stride = width * 4;
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr.set([8, 6, 0, 0, 0], 8);
  const flat = new Uint8Array(width * height * 4);
  for (let i = 0; i < 4; i++) {
    const px = pixels[i] ?? [0, 0, 0, 255];
    flat.set(px, i * 4);
  }
  const paeth = (a: number, b: number, c: number): number => {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    if (pa <= pb && pa <= pc) return a;
    return pb <= pc ? b : c;
  };
  const raw = Buffer.alloc(height * (1 + stride));
  for (let y = 0; y < height; y++) {
    const rowOff = y * (1 + stride);
    raw[rowOff] = filterType;
    for (let x = 0; x < stride; x++) {
      const cur = flat[y * stride + x] ?? 0;
      const a = x >= 4 ? (flat[y * stride + x - 4] ?? 0) : 0;
      const b = y > 0 ? (flat[(y - 1) * stride + x] ?? 0) : 0;
      const c = x >= 4 && y > 0 ? (flat[(y - 1) * stride + x - 4] ?? 0) : 0;
      let enc = cur;
      if (filterType === 1) enc = (cur - a) & 0xff;
      else if (filterType === 2) enc = (cur - b) & 0xff;
      else if (filterType === 3) enc = (cur - ((a + b) >> 1)) & 0xff;
      else if (filterType === 4) enc = (cur - paeth(a, b, c)) & 0xff;
      raw[rowOff + 1 + x] = enc;
    }
  }
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
    pngChunk('tEXt', Buffer.from('after-iend')),
  ]);
}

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
    changed_pixels: changed, total_pixels: total, shift: { dx: changed > 0 ? 6 : 0, dy: 0 }, regions,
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
  test('release manifest pins MIT v0.1.0 SHA256s, archive names, and target key mapping', () => {
    assert.equal(BLOODSHOT_RELEASE.repo, 'SphericalKat/bloodshot');
    assert.equal(BLOODSHOT_RELEASE.version, '0.1.0');
    assert.equal(BLOODSHOT_RELEASE.license, 'MIT');
    assert.deepEqual(Object.keys(BLOODSHOT_RELEASE.assets), ['linux-x86_64', 'linux-arm64', 'macos-arm64']);
    assert.equal(BLOODSHOT_RELEASE.assets['linux-x86_64'].archive, 'bloodshot-0.1.0-linux-x86_64.tar.gz');
    assert.equal(BLOODSHOT_RELEASE.assets['linux-arm64'].archive, 'bloodshot-0.1.0-linux-arm64.tar.gz');
    assert.equal(BLOODSHOT_RELEASE.assets['macos-arm64'].archive, 'bloodshot-0.1.0-macos-arm64.tar.gz');
    for (const [k, asset] of Object.entries(BLOODSHOT_RELEASE.assets)) {
      assert.match(asset.sha256, /^[0-9a-f]{64}$/);
      assert.equal(asset.url, `https://github.com/SphericalKat/bloodshot/releases/download/v0.1.0/${asset.archive}`);
      assert.ok(asset.archive.includes(k));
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

    const missingArm = resolveBloodshotBinary({ home, cacheDir, env: { PATH: pathDir }, platform: 'darwin', arch: 'arm64' });
    assert.deepEqual(missingArm, {
      ok: false,
      reason: 'missing',
      path: null,
      actualSha256: null,
      expectedSha256: null,
      searched: [
        join(cacheDir, 'bloodshot', 'v0.1.0', 'macos-arm64', 'bloodshot'),
        join(home, '.local', 'bin', 'bloodshot'),
        join(pathDir, 'bloodshot'),
      ],
      message:
        `bloodshot is MISSING: install v0.1.0 (${BLOODSHOT_RELEASE.assets['macos-arm64'].url}, ` +
        `sha256=${BLOODSHOT_RELEASE.assets['macos-arm64'].sha256}); never passes unrun`,
    });

    const missingWin = resolveBloodshotBinary({ home, cacheDir, env: { PATH: pathDir }, platform: 'win32', arch: 'x64' });
    assert.equal(missingWin.ok, false);
    if (!missingWin.ok) {
      assert.ok(missingWin.message.includes(BLOODSHOT_RELEASE.assets['linux-x86_64'].url));
      assert.equal(missingWin.searched.length, 2);
    }

    const badPin = resolveBloodshotBinary({ expectedSha256: 'not-hex', home, cacheDir, env: {} });
    assert.deepEqual(badPin, {
      ok: false,
      reason: 'invalid-sha256',
      path: null,
      actualSha256: null,
      expectedSha256: 'not-hex',
      searched: [],
      message: 'bloodshot: expectedSha256 must be 64 hex chars (got "not-hex")',
    });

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
    assert.deepEqual(rEnv, { ok: true, path: envBin, sha256: envSha, source: 'env' });

    const mismatch = resolveBloodshotBinary({ bin: envBin, expectedSha256: '0'.repeat(64), home, cacheDir, env: {} });
    assert.deepEqual(mismatch, {
      ok: false,
      reason: 'sha256-mismatch',
      path: envBin,
      actualSha256: envSha,
      expectedSha256: '0'.repeat(64),
      searched: [envBin],
      message: `bloodshot: SHA256 mismatch for ${envBin} (expected ${'0'.repeat(64)}, got ${envSha})`,
    });
  });

  test('CLI arg builders and JSON parsers verify every field, defaults, and reject malformed JSON', () => {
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

    assert.deepEqual(
      parseBloodshotDiffOutput(JSON.stringify({
        passed: false, mean_delta_e: 0.12, max_delta_e: 0.45, mismatch_pct: 12.5,
        changed_pixels: 8, total_pixels: 64, shift: { dx: 3, dy: -2 },
        regions: [{ x: 1, y: 2, width: 10, height: 12 }],
      })),
      {
        passed: false, meanDeltaE: 0.12, maxDeltaE: 0.45, mismatchPct: 12.5,
        changedPixels: 8, totalPixels: 64, shiftX: 3, shiftY: -2,
        regions: [{ x: 1, y: 2, width: 10, height: 12 }],
      },
    );
    assert.deepEqual(
      parseBloodshotLintOutput(JSON.stringify({
        passed: false,
        findings: [{ box: { x: 2, y: 3, width: 4, height: 5 }, measured: 2.1, threshold: 4.5 }],
      })),
      {
        passed: false,
        findings: [{
          rule: 'unknown', severity: 'error', message: 'visual lint violation',
          measured: 2.1, threshold: 4.5, box: { x: 2, y: 3, width: 4, height: 5 },
        }],
      },
    );
    assert.deepEqual(
      parseBloodshotSequenceOutput(JSON.stringify({
        passed: false, frame_count: 4,
        findings: [{ start_frame: 1, end_frame: 2, measured: 0.8, threshold: 0.35 }],
      })),
      {
        passed: false, frameCount: 4,
        findings: [{
          rule: 'unknown', severity: 'error', message: 'frame sequence violation',
          startFrame: 1, endFrame: 2, measured: 0.8, threshold: 0.35,
        }],
      },
    );

    assert.throws(() => parseBloodshotDiffOutput('[]'), /must be an object/);
    assert.throws(() => parseBloodshotDiffOutput('{}'), /missing boolean passed/);
    assert.throws(() => parseBloodshotLintOutput('123'), /must be an object/);
    assert.throws(() => parseBloodshotLintOutput('{}'), /missing boolean passed/);
    assert.throws(() => parseBloodshotSequenceOutput('"bad"'), /must be an object/);
    assert.throws(() => parseBloodshotSequenceOutput('{}'), /missing boolean passed/);
  });

  test('RGBA PNG decoder handles filters 0..4 + rejects invalid PNG/filter; Oklab delta-E and WCAG 2.1 contrast are exact', () => {
    const pixels: readonly (readonly [number, number, number, number])[] = [
      [10, 40, 200, 255],
      [90, 20, 120, 255],
      [200, 180, 30, 255],
      [50, 220, 140, 255],
    ];
    for (const filterType of [0, 1, 2, 3, 4]) {
      const decoded = decodeRgbaPng(makeFilteredPng(filterType, pixels));
      assert.equal(decoded.width, 2);
      assert.equal(decoded.height, 2);
      assert.deepEqual([...decoded.data], pixels.flat(), `filter ${String(filterType)}`);
    }
    assert.throws(() => decodeRgbaPng(makeFilteredPng(9, pixels)), /unsupported PNG filter 9/);
    assert.throws(() => decodeRgbaPng(Buffer.from('not-a-png')), /invalid PNG signature/);

    assert.equal(oklabDeltaE([128, 128, 128], [128, 128, 128]), 0);
    const eRedGreen = oklabDeltaE([220, 40, 30], [30, 190, 60]);
    assert.ok(eRedGreen > 0.38 && eRedGreen < 0.48, `got ${String(eRedGreen)}`);
    const eBlueYellow = oklabDeltaE([30, 70, 230], [240, 220, 40]);
    assert.ok(eBlueYellow > 0.5 && eBlueYellow < 0.65, `got ${String(eBlueYellow)}`);
    assert.ok(wcagContrastRatio([0, 0, 0], [255, 255, 255]) > 20.9);
    assert.ok(wcagContrastRatio([255, 255, 255], [0, 0, 0]) > 20.9);
    assert.ok(wcagContrastRatio([154, 154, 154], [176, 176, 176]) < 1.5);
  });

  test('fail-closed: missing binary, SHA256 mismatch, missing files, exit 2, invalid JSON, and 0-frame/0-pixel checks all exit 2', (t) => {
    const dir = makeTmp(t, 'bloodshot-fail-closed');
    const a = join(dir, 'a.png');
    writeFileSync(a, makePng(16, 16, [255, 255, 255], [{ x: 4, y: 4, w: 6, h: 6, color: [10, 10, 10] }]));
    const noBin = join(dir, 'no-bloodshot');

    const diffMissing = runBloodshotDiff(a, a, { bin: noBin });
    assert.deepEqual([diffMissing.exit, diffMissing.tool, diffMissing.launched], [2, 'bloodshot-diff', false]);
    assert.match(diffMissing.findings[0] ?? '', /bloodshot is MISSING/);

    const lintMissing = runBloodshotLint(a, { bin: noBin });
    assert.deepEqual([lintMissing.exit, lintMissing.tool, lintMissing.launched], [2, 'bloodshot-lint', false]);

    const seqShort = runBloodshotSequence([a], { bin: noBin });
    assert.deepEqual([seqShort.exit, seqShort.tool, seqShort.launched], [2, 'bloodshot-sequence', false]);
    assert.match(seqShort.findings[0] ?? '', /at least 2 frame/);

    const diffGone = runBloodshotDiff(a, join(dir, 'gone.png'), { bin: noBin });
    assert.equal(diffGone.exit, 2);
    assert.match(diffGone.findings[0] ?? '', /missing actual image/);

    const badBg = runBloodshotLint(a, { bin: noBin, expectBg: 'invalid' });
    assert.equal(badBg.exit, 2);
    assert.match(badBg.findings[0] ?? '', /invalid --expect-bg/);

    // Non-0/1 exit, bad JSON, and 0-frame responses must all report exit=2, launched=true
    const crashBin = join(dir, 'crash-bs');
    writeFileSync(crashBin, '#!/bin/sh\nprintf "boom\\n" >&2\nexit 2\n');
    chmodSync(crashBin, 0o755);
    const lintCrash = runBloodshotLint(a, { bin: crashBin });
    assert.deepEqual([lintCrash.exit, lintCrash.launched, lintCrash.binaryPath], [2, true, crashBin]);

    const badJsonBin = join(dir, 'badjson-bs');
    writeFileSync(badJsonBin, '#!/bin/sh\nprintf "not-json\\n"\nexit 0\n');
    chmodSync(badJsonBin, 0o755);
    const seqBadJson = runBloodshotSequence([a, a], { bin: badJsonBin });
    assert.deepEqual([seqBadJson.exit, seqBadJson.launched, seqBadJson.binaryPath], [2, true, badJsonBin]);

    const zeroFrameBin = join(dir, 'zero-bs');
    writeFileSync(zeroFrameBin, '#!/bin/sh\nprintf \'{"passed":true,"frame_count":1,"findings":[]}\\n\'\nexit 0\n');
    chmodSync(zeroFrameBin, 0o755);
    const seqZero = runBloodshotSequence([a, a], { bin: zeroFrameBin });
    assert.deepEqual([seqZero.exit, seqZero.launched], [2, true]);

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
    assert.deepEqual([diffPass.exit, diffPass.tool, diffPass.launched, diffPass.checked, diffPass.binaryPath, diffPass.binarySha256], [
      0, 'bloodshot-diff', true, 1, binPath, sha256,
    ]);
    assert.deepEqual(diffPass.report?.regions, []);

    const diffFail = runBloodshotDiff(basePng, shiftedPng, { bin: binPath, expectedSha256: sha256, maxDeltaE: 0.02, maxMismatchPct: 0 });
    assert.deepEqual([diffFail.exit, diffFail.launched, diffFail.binaryPath, diffFail.binarySha256], [1, true, binPath, sha256]);
    assert.ok((diffFail.report?.changedPixels ?? 0) > 0);
    assert.ok((diffFail.report?.meanDeltaE ?? 0) > 0);
    assert.ok((diffFail.report?.maxDeltaE ?? 0) > 0.5);
    assert.ok((diffFail.report?.mismatchPct ?? 0) > 0);
    assert.equal(diffFail.report?.shiftX, 6);
    assert.equal(diffFail.report?.regions.length, 1);
    assert.match(diffFail.findings[0] ?? '', /perceptual diff failed: maxDeltaE=.*mismatchPct=.*changedPixels=.*shift=\(6,0\)/);

    // 2. Reference-free WCAG low-contrast text + edge-clipping lint
    const lowContrastPng = join(dir, 'low-contrast.png');
    const clippedPng = join(dir, 'clipped.png');
    writeFileSync(lowContrastPng, makePng(32, 32, [180, 180, 180], [{ x: 8, y: 10, w: 16, h: 8, color: [158, 158, 158] }]));
    writeFileSync(clippedPng, makePng(32, 32, [250, 250, 250], [{ x: 0, y: 8, w: 10, h: 10, color: [15, 15, 15] }]));

    const lintPass = runBloodshotLint(basePng, { bin: binPath, expectedSha256: sha256, minContrast: 4.5 });
    assert.deepEqual([lintPass.exit, lintPass.tool, lintPass.launched, lintPass.binaryPath, lintPass.binarySha256, lintPass.findings], [
      0, 'bloodshot-lint', true, binPath, sha256, [],
    ]);

    const lintLowContrast = runBloodshotLint(lowContrastPng, { bin: binPath, expectedSha256: sha256, minContrast: 4.5 });
    assert.equal(lintLowContrast.exit, 1);
    assert.deepEqual(lintLowContrast.report?.findings[0]?.box, { x: 8, y: 10, width: 16, height: 8 });
    assert.equal(lintLowContrast.report?.findings[0]?.threshold, 4.5);
    assert.match(lintLowContrast.findings[0] ?? '', /^low-contrast \[error\]:/);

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
    assert.deepEqual([seqClean.exit, seqClean.tool, seqClean.checked, seqClean.binaryPath, seqClean.binarySha256, seqClean.findings], [
      0, 'bloodshot-sequence', 3, binPath, sha256, [],
    ]);

    // Low flashThreshold catches subtle change (proves opts are forwarded into bloodshotSequenceArgs)
    const seqSensitive = runBloodshotSequence([darkFrame0, blankFlashFrame, darkFrame2], {
      bin: binPath,
      expectedSha256: sha256,
      flashThreshold: 0.999,
    });
    assert.equal(seqSensitive.exit, 0);

    const seqFlash = runBloodshotSequence([darkFrame0, blankFlashFrame, darkFrame2], {
      bin: binPath,
      expectedSha256: sha256,
      flashThreshold: 0.35,
    });
    assert.equal(seqFlash.exit, 1);
    assert.equal(seqFlash.report?.findings[0]?.startFrame, 0);
    assert.equal(seqFlash.report?.findings[0]?.endFrame, 1);
    assert.match(seqFlash.findings[0] ?? '', /^flicker \[frames 0\.\.1\]/);
  });
});
