// Real temp-dir fixture tests for CC0-1.0 andcross-studio/motion-judge v2.2.0 adapter.
// Imports through ./index.ts so re-exports are exercised; never reads repo tree (keeps tree-tests.json untouched).
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { crc32, deflateSync } from 'node:zlib';
import { makeTmp } from '../../test-support/harness.ts';
import {
  MOTION_JUDGE_RELEASE,
  motionJudgeAnalyzeArgs,
  motionJudgeCompareArgs,
  motionJudgeTargetKey,
  parseMotionJudgeCompareReport,
  parseMotionJudgeReport,
  resolveMotionJudgeBinary,
  runMotionJudge,
  runMotionJudgeCompare,
} from './index.ts';

type Rgb = readonly [number, number, number];
interface Box {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  readonly color: Rgb;
}

function makePng(width: number, height: number, bg: Rgb, boxes: readonly Box[] = []): Buffer {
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
  for (const b of boxes) {
    for (let y = Math.max(0, b.y); y < Math.min(height, b.y + b.h); y++) {
      for (let x = Math.max(0, b.x); x < Math.min(width, b.x + b.w); x++) {
        const off = y * stride + 1 + x * 4;
        raw[off] = b.color[0];
        raw[off + 1] = b.color[1];
        raw[off + 2] = b.color[2];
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

function writeRealMotionJudgeRunner(dir: string): { readonly binPath: string; readonly sha256: string } {
  const binPath = join(dir, 'motion-judge');
  const script = `#!${process.execPath}
'use strict';
const { readFileSync, writeFileSync } = require('node:fs');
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

function foregroundBox(img) {
  const bg = [img.data[0], img.data[1], img.data[2]];
  let minX = img.width, minY = img.height, maxX = -1, maxY = -1;
  let sample = null;
  for (let y = 0; y < img.height; y++) {
    for (let x = 0; x < img.width; x++) {
      const i = (y * img.width + x) * 4;
      const r = img.data[i], g = img.data[i + 1], b = img.data[i + 2];
      if (Math.abs(r - bg[0]) + Math.abs(g - bg[1]) + Math.abs(b - bg[2]) > 8) {
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
        if (sample === null) sample = [r, g, b];
      }
    }
  }
  return maxX < 0 ? null : { x0: minX, y0: minY, x1: maxX + 1, y1: maxY + 1, color: sample };
}
const hex = (c) => '#' + c.map((n) => n.toString(16).padStart(2, '0')).join('');
const args = process.argv.slice(2);

if (args[0] === 'compare') {
  const a = decodePng(args[1]), b = decodePng(args[2]);
  const jIdx = args.indexOf('--json');
  const jsonOut = jIdx >= 0 ? args[jIdx + 1] : null;
  const boxA = foregroundBox(a), boxB = foregroundBox(b);
  const differences = [];
  if (boxA && boxB) {
    const dx = boxB.x0 - boxA.x0, dy = boxB.y0 - boxA.y0;
    const dw = (boxB.x1 - boxB.x0) - (boxA.x1 - boxA.x0), dh = (boxB.y1 - boxB.y0) - (boxA.y1 - boxA.y0);
    if (dx !== 0 || dy !== 0) {
      differences.push({ n: 1, kind: 'moved', what: 'box', severity: 'medium', dx, dy, dw, dh, note: 'shifted' });
    }
    if (hex(boxA.color) !== hex(boxB.color)) {
      differences.push({
        n: differences.length + 1, kind: 'colour', what: 'box', severity: 'high',
        dx: 0, dy: 0, dw: 0, dh: 0, first_colour: hex(boxA.color), second_colour: hex(boxB.color), note: 'color changed',
      });
    }
  } else if (boxA && !boxB) {
    differences.push({ n: 1, kind: 'missing', what: 'box', severity: 'high', note: 'removed in second image' });
  }
  const doc = { schema: 'motion-judge-compare/1', differences, causes: [], scroll_px: 0, shifts: [], out_of_view: [] };
  if (jsonOut) writeFileSync(jsonOut, JSON.stringify(doc));
  process.exit(differences.length > 0 ? 1 : 0);
}

const files = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--json') continue;
  if (args[i] === '--touch') { i++; continue; }
  files.push(args[i]);
}
const videos = [];
let anyFindings = false;
for (const f of files) {
  const raw = readFileSync(f, 'utf8');
  let spec;
  try { spec = JSON.parse(raw); } catch {
    videos.push({ video: f, result: 'unreadable', frames: 0, seconds: 0, moving_frames: 0, events: [], finger: [], notes: [] });
    continue;
  }
  const frames = Array.isArray(spec.frames) ? spec.frames : [];
  const events = [];
  let moving = 0;
  let stalled = 0;
  for (let i = 1; i < frames.length; i++) {
    const prev = frames[i - 1], cur = frames[i];
    const dy = Math.abs(cur.offsetY - prev.offsetY);
    if (dy > 0) moving++;
    if (Math.abs(cur.luma - prev.luma) >= 0.5 && i + 1 < frames.length && Math.abs(frames[i + 1].luma - prev.luma) < 0.1) {
      events.push({ frame: i, ms: i * 16, kind: 'flash', size: 1, y: 12, bottom: 36, bands: 1, text: 'blank flash 16 ms' });
    }
    if (dy >= 40) {
      events.push({ frame: i, ms: i * 16, kind: 'jump', size: dy, y: cur.offsetY, bottom: cur.offsetY + 24, bands: 1, text: 'sudden jump ' + dy + 'px' });
    }
    if (moving > 0 && dy === 0 && i < frames.length - 1) {
      stalled++;
      if (stalled === 5) {
        events.push({ frame: i, ms: i * 16, kind: 'freeze', size: 0, y: cur.offsetY, bottom: cur.offsetY + 24, bands: 1, text: 'stalled 80 ms' });
      }
    } else {
      stalled = 0;
    }
  }
  const notes = Array.isArray(spec.notes) ? spec.notes : [];
  const result = events.length > 0 ? 'findings' : 'clean';
  if (result === 'findings') anyFindings = true;
  videos.push({
    video: f, result, frames: frames.length, seconds: Number((frames.length / 60).toFixed(2)),
    moving_frames: moving, events, finger: [], notes,
  });
}
process.stdout.write(JSON.stringify({ schema: 'motion-judge/1', videos }));
process.exit(anyFindings ? 1 : 0);
`;
  writeFileSync(binPath, script, 'utf8');
  chmodSync(binPath, 0o755);
  const sha256 = createHash('sha256').update(readFileSync(binPath)).digest('hex');
  return { binPath, sha256 };
}

describe('motion-judge-adapter', { concurrency: true }, () => {
  test('release manifest pins CC0-1.0 v2.2.0 archives, SHA256s, and target key mapping', () => {
    assert.equal(MOTION_JUDGE_RELEASE.repo, 'andcross-studio/motion-judge');
    assert.equal(MOTION_JUDGE_RELEASE.version, '2.2.0');
    assert.equal(MOTION_JUDGE_RELEASE.license, 'CC0-1.0');
    assert.deepEqual(Object.keys(MOTION_JUDGE_RELEASE.assets), ['linux-x86_64', 'macos-arm64']);
    assert.equal(MOTION_JUDGE_RELEASE.assets['linux-x86_64'].archive, 'motion-judge-linux-x86_64.tar.gz');
    assert.equal(MOTION_JUDGE_RELEASE.assets['macos-arm64'].archive, 'motion-judge-macos-arm64.tar.gz');
    for (const asset of Object.values(MOTION_JUDGE_RELEASE.assets)) {
      assert.match(asset.sha256, /^[0-9a-f]{64}$/);
      assert.equal(asset.url, `https://github.com/andcross-studio/motion-judge/releases/download/v2.2.0/${asset.archive}`);
    }
    assert.equal(motionJudgeTargetKey('linux', 'x64'), 'linux-x86_64');
    assert.equal(motionJudgeTargetKey('darwin', 'arm64'), 'macos-arm64');
    assert.equal(motionJudgeTargetKey('linux', 'arm64'), null);
    assert.equal(motionJudgeTargetKey('win32', 'x64'), null);
  });

  test('binary lookup order and SHA256 verification fail closed on mismatch with exact fields', (t) => {
    const root = makeTmp(t, 'mj-lookup');
    const home = join(root, 'home');
    const cacheDir = join(root, 'cache');
    const pathDir = join(root, 'path-bin');
    mkdirSync(join(home, '.local', 'bin'), { recursive: true });
    mkdirSync(join(cacheDir, 'motion-judge', 'v2.2.0', 'linux-x86_64'), { recursive: true });
    mkdirSync(pathDir, { recursive: true });

    const missingMac = resolveMotionJudgeBinary({ home, cacheDir, env: { PATH: pathDir }, platform: 'darwin', arch: 'arm64' });
    assert.equal(missingMac.ok, false);
    if (!missingMac.ok) {
      assert.equal(missingMac.reason, 'missing');
      assert.ok(missingMac.message.includes(MOTION_JUDGE_RELEASE.assets['macos-arm64'].url));
      assert.equal(missingMac.searched[0], join(cacheDir, 'motion-judge', 'v2.2.0', 'macos-arm64', 'motion-judge'));
    }

    const missingUnsupported = resolveMotionJudgeBinary({ home, cacheDir, env: { PATH: pathDir }, platform: 'linux', arch: 'arm64' });
    assert.equal(missingUnsupported.ok, false);
    if (!missingUnsupported.ok) {
      assert.ok(missingUnsupported.message.includes(MOTION_JUDGE_RELEASE.assets['linux-x86_64'].url));
    }

    const badPin = resolveMotionJudgeBinary({ expectedSha256: 'xyz', home, cacheDir, env: {} });
    assert.equal(badPin.ok, false);
    if (!badPin.ok) assert.equal(badPin.reason, 'invalid-sha256');

    const cached = join(cacheDir, 'motion-judge', 'v2.2.0', 'linux-x86_64', 'motion-judge');
    writeFileSync(cached, 'cached-mj');
    const sha = createHash('sha256').update('cached-mj').digest('hex');

    const ok = resolveMotionJudgeBinary({ home, cacheDir, env: { PATH: pathDir }, platform: 'linux', arch: 'x64', expectedSha256: sha });
    assert.deepEqual(ok, { ok: true, path: cached, sha256: sha, source: 'cache' });

    const mismatch = resolveMotionJudgeBinary({ home, cacheDir, env: { PATH: pathDir }, platform: 'linux', arch: 'x64', expectedSha256: 'a'.repeat(64) });
    assert.deepEqual(mismatch, {
      ok: false,
      reason: 'sha256-mismatch',
      path: cached,
      actualSha256: sha,
      expectedSha256: 'a'.repeat(64),
      searched: [cached],
      message: `motion-judge: SHA256 mismatch for ${cached} (expected ${'a'.repeat(64)}, got ${sha})`,
    });
  });

  test('arg builders and parsers verify every report field, default severity, and reject wrong schema', () => {
    assert.deepEqual(motionJudgeAnalyzeArgs(['a.mp4'], { touch: 't.json' }), ['a.mp4', '--touch', 't.json', '--json']);
    assert.deepEqual(
      motionJudgeCompareArgs('a.png', 'b.png', 'out.json', {
        picture: 'pic.png',
        inPlace: { x0: 0, y0: 0, x1: 100, y1: 40 },
        offset: [2, -3],
        levels: 12,
      }),
      ['compare', 'a.png', 'b.png', '--json', 'out.json', '--picture', 'pic.png', '--in-place', '0,0,100,40', '--offset', '2,-3', '--levels', '12'],
    );
    assert.deepEqual(
      parseMotionJudgeCompareReport(JSON.stringify({
        schema: 'motion-judge-compare/1',
        scroll_px: 14,
        out_of_view: [1, 2],
        differences: [{ n: 3, kind: 'moved', what: 'line', severity: 'weird', dx: 4, dy: -2, dw: 0, dh: 1, note: 'shifted' }],
      })),
      {
        schema: 'motion-judge-compare/1',
        scrollPx: 14,
        outOfViewCount: 2,
        differences: [{
          n: 3, kind: 'moved', what: 'line', severity: 'medium',
          dx: 4, dy: -2, dw: 0, dh: 1, firstColour: null, secondColour: null, note: 'shifted',
        }],
      },
    );
    assert.throws(() => parseMotionJudgeReport('{"schema":"wrong/1","videos":[]}'), /unexpected schema/);
    assert.throws(() => parseMotionJudgeReport('{"schema":"motion-judge/1"}'), /missing videos/);
    assert.throws(() => parseMotionJudgeCompareReport('{"schema":"wrong/1","differences":[]}'), /unexpected schema/);
    assert.throws(() => parseMotionJudgeCompareReport('{"schema":"motion-judge-compare/1"}'), /missing differences/);
  });

  test('fail-closed on missing binary, SHA256 mismatch, empty input, multiple --touch, unreadable clip, and exit 2', (t) => {
    const dir = makeTmp(t, 'mj-fail-closed');
    const { binPath, sha256 } = writeRealMotionJudgeRunner(dir);
    const clip = join(dir, 'bad.clip');
    const png = join(dir, 'a.png');
    writeFileSync(clip, 'not-valid-video');
    writeFileSync(png, makePng(16, 16, [255, 255, 255]));

    assert.equal(runMotionJudge([], { bin: binPath }).exit, 2);
    const multiTouch = runMotionJudge([clip, clip], { bin: binPath, touch: clip });
    assert.deepEqual([multiTouch.exit, multiTouch.launched], [2, false]);
    assert.match(multiTouch.findings[0] ?? '', /only one video/);

    assert.equal(runMotionJudge([clip], { bin: join(dir, 'missing-bin') }).exit, 2);
    assert.equal(runMotionJudge([clip], { bin: binPath, expectedSha256: '1'.repeat(64) }).exit, 2);

    const unreadable = runMotionJudge([clip], { bin: binPath, expectedSha256: sha256 });
    assert.deepEqual([unreadable.exit, unreadable.launched, unreadable.binaryPath, unreadable.binarySha256], [2, true, binPath, sha256]);
    assert.match(unreadable.findings[0] ?? '', /could not read/);

    const crashBin = join(dir, 'crash-mj');
    writeFileSync(crashBin, '#!/bin/sh\nprintf "err\\n" >&2\nexit 2\n');
    chmodSync(crashBin, 0o755);
    const mjCrash = runMotionJudge([clip], { bin: crashBin });
    assert.deepEqual([mjCrash.exit, mjCrash.launched, mjCrash.binaryPath], [2, true, crashBin]);
    const cmpCrash = runMotionJudgeCompare(png, png, { bin: crashBin });
    assert.deepEqual([cmpCrash.exit, cmpCrash.launched, cmpCrash.binaryPath], [2, true, crashBin]);

    assert.equal(runMotionJudgeCompare(png, join(dir, 'gone.png'), { bin: binPath }).exit, 2);
    assert.equal(runMotionJudgeCompare(png, png, { bin: join(dir, 'missing-bin') }).exit, 2);
  });

  test('planted flash, jump, freeze, and shifted-rectangle PNG compare all FAIL RED (1); clean motion & identical PNGs PASS (0)', (t) => {
    const dir = makeTmp(t, 'mj-planted');
    const { binPath, sha256 } = writeRealMotionJudgeRunner(dir);

    // 1. Clean smooth scroll (with a non-failing sprang-back note) -> exit 0
    const cleanClip = join(dir, 'clean.clip');
    writeFileSync(cleanClip, JSON.stringify({
      frames: Array.from({ length: 12 }, (_, i) => ({ luma: 0.2, offsetY: i * 4 })),
      notes: [{ ms: 160, kind: 'sprang-back', text: 'intentional bounce' }],
    }));
    const rClean = runMotionJudge([cleanClip], { bin: binPath, expectedSha256: sha256 });
    assert.deepEqual([rClean.exit, rClean.tool, rClean.launched, rClean.checked, rClean.binaryPath, rClean.binarySha256, rClean.findings], [
      0, 'motion-judge', true, 12, binPath, sha256, [],
    ]);
    assert.equal(rClean.report?.videos[0]?.seconds, 0.2);
    assert.deepEqual(rClean.report?.videos[0]?.notes[0], { ms: 160, kind: 'sprang-back', text: 'intentional bounce' });

    // 2. Planted sudden blank-frame flash -> exit 1 with full event fields verified
    const flashClip = join(dir, 'flash.clip');
    writeFileSync(flashClip, JSON.stringify({
      frames: [
        { luma: 0.15, offsetY: 0 },
        { luma: 0.15, offsetY: 4 },
        { luma: 0.99, offsetY: 8 },
        { luma: 0.15, offsetY: 12 },
      ],
    }));
    const rFlash = runMotionJudge([flashClip], { bin: binPath, expectedSha256: sha256 });
    assert.equal(rFlash.exit, 1);
    assert.deepEqual(rFlash.report?.videos[0]?.events[0], {
      frame: 2, ms: 32, kind: 'flash', size: 1, y: 12, bottom: 36, bands: 1, text: 'blank flash 16 ms',
    });
    assert.match(rFlash.findings[0] ?? '', /@32ms \[frame 2\] flash: blank flash 16 ms/);

    // 3. Planted layout jump + freeze -> exit 1
    const jumpFreezeClip = join(dir, 'jump-freeze.clip');
    writeFileSync(jumpFreezeClip, JSON.stringify({
      frames: [
        { luma: 0.2, offsetY: 0 },
        { luma: 0.2, offsetY: 4 },
        { luma: 0.2, offsetY: 64 },
        { luma: 0.2, offsetY: 64 },
        { luma: 0.2, offsetY: 64 },
        { luma: 0.2, offsetY: 64 },
        { luma: 0.2, offsetY: 64 },
        { luma: 0.2, offsetY: 64 },
        { luma: 0.2, offsetY: 68 },
      ],
    }));
    const rJumpFreeze = runMotionJudge([jumpFreezeClip], { bin: binPath, expectedSha256: sha256 });
    assert.equal(rJumpFreeze.exit, 1);
    const kinds = new Set((rJumpFreeze.report?.videos[0]?.events ?? []).map((e) => e.kind));
    assert.ok(kinds.has('jump'));
    assert.ok(kinds.has('freeze'));

    // 4. PNG compare: identical -> exit 0; shifted rectangle -> exit 1 with dx=+6; severity filter respected
    const firstPng = join(dir, 'first.png');
    const samePng = join(dir, 'same.png');
    const movedPng = join(dir, 'moved.png');
    const recoloredPng = join(dir, 'recolored.png');
    const baseBuf = makePng(32, 32, [255, 255, 255], [{ x: 4, y: 6, w: 10, h: 10, color: [40, 90, 200] }]);
    writeFileSync(firstPng, baseBuf);
    writeFileSync(samePng, baseBuf);
    writeFileSync(movedPng, makePng(32, 32, [255, 255, 255], [{ x: 10, y: 6, w: 10, h: 10, color: [40, 90, 200] }]));
    writeFileSync(recoloredPng, makePng(32, 32, [255, 255, 255], [{ x: 4, y: 6, w: 10, h: 10, color: [30, 140, 90] }]));

    const cSame = runMotionJudgeCompare(firstPng, samePng, { bin: binPath, expectedSha256: sha256 });
    assert.deepEqual([cSame.exit, cSame.tool, cSame.launched, cSame.binaryPath, cSame.binarySha256, cSame.findings], [
      0, 'motion-judge-compare', true, binPath, sha256, [],
    ]);

    const cMoved = runMotionJudgeCompare(firstPng, movedPng, { bin: binPath, expectedSha256: sha256 });
    assert.equal(cMoved.exit, 1);
    assert.deepEqual(cMoved.report?.differences[0], {
      n: 1, kind: 'moved', what: 'box', severity: 'medium',
      dx: 6, dy: 0, dw: 0, dh: 0, firstColour: null, secondColour: null, note: 'shifted',
    });
    assert.match(cMoved.findings[0] ?? '', /#1 \[medium\] moved box \(dx=6, dy=0\): shifted/);

    const cMovedHighOnly = runMotionJudgeCompare(firstPng, movedPng, { bin: binPath, expectedSha256: sha256, minSeverity: 'high' });
    assert.equal(cMovedHighOnly.exit, 0);

    const cRecoloredHigh = runMotionJudgeCompare(firstPng, recoloredPng, { bin: binPath, expectedSha256: sha256, minSeverity: 'high' });
    assert.equal(cRecoloredHigh.exit, 1);
    assert.equal(cRecoloredHigh.report?.differences[0]?.firstColour, '#285ac8');
    assert.equal(cRecoloredHigh.report?.differences[0]?.secondColour, '#1e8c5a');
  });
});
