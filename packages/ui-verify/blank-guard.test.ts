// Planted-fault tests for DOM-attested blank guard (real RGBA PNG encoding/decoding).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { crc32, deflateSync } from 'node:zlib';
import {
  checkBlankGuard,
  checkBlankGuardPair,
  DEFAULT_BLANK_THRESHOLD,
  DOM_ATTESTED_BLANK_THRESHOLD,
  hasDomAttestation,
} from './blank-guard.ts';

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])) >>> 0, 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}

/** Builds a valid 8-bit RGBA PNG of `width x height` where `accentPixels` have a contrasting colour. */
function makeSolidPng(width: number, height: number, accentPixels: number): Buffer {
  const stride = width * 4;
  const raw = Buffer.alloc(height * (stride + 1));
  let placed = 0;
  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    raw[rowStart] = 0; // filter None
    for (let x = 0; x < width; x++) {
      const px = rowStart + 1 + x * 4;
      if (placed < accentPixels) {
        // Dark ink pixel
        raw[px] = 17;
        raw[px + 1] = 24;
        raw[px + 2] = 39;
        raw[px + 3] = 255;
        placed += 1;
      } else {
        // Pure white background pixel
        raw[px] = 255;
        raw[px + 1] = 255;
        raw[px + 2] = 255;
        raw[px + 3] = 255;
      }
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([
    sig,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

test('hasDomAttestation requires positive textLength and non-empty landmarks', () => {
  assert.equal(hasDomAttestation({ textLength: 12, landmarks: ['main'] }), true);
  assert.equal(hasDomAttestation({ textLength: 0, landmarks: ['main'] }), false);
  assert.equal(hasDomAttestation({ textLength: 12, landmarks: [] }), false);
  assert.equal(hasDomAttestation({ textLength: 12, landmarks: ['   '] }), false);
  assert.equal(hasDomAttestation({ textLength: Number.NaN, landmarks: ['main'] }), false);
  assert.equal(hasDomAttestation(undefined), false);
});

test('99.6% single-colour passes with heading + landmark on BOTH sides', () => {
  // 100x100 = 10,000 pixels; 40 accent pixels => 99.60% single colour
  const png = makeSolidPng(100, 100, 40);
  const attested = { textLength: 42, landmarks: ['banner', 'main'] };
  const result = checkBlankGuardPair(
    { image: png, dom: attested, label: 'baseline' },
    { image: png, dom: attested, label: 'candidate' },
  );
  assert.equal(result.bothAttested, true);
  assert.equal(result.threshold, DOM_ATTESTED_BLANK_THRESHOLD);
  assert.equal(result.ok, true);
  assert.equal(result.violations.length, 0);
  assert.equal(result.baseline.stats.dominantRatio, 0.996);
});

test('99.6% single-colour fails with empty DOM on either or both sides', () => {
  const png = makeSolidPng(100, 100, 40);
  const emptyDom = { textLength: 0, landmarks: [] };
  const goodDom = { textLength: 18, landmarks: ['main'] };

  const bothEmpty = checkBlankGuardPair(
    { image: png, dom: emptyDom },
    { image: png, dom: emptyDom },
  );
  assert.equal(bothEmpty.bothAttested, false);
  assert.equal(bothEmpty.threshold, DEFAULT_BLANK_THRESHOLD);
  assert.equal(bothEmpty.ok, false);
  assert.equal(bothEmpty.violations.length, 2);

  // Only one side attested must NOT raise the threshold.
  const oneEmpty = checkBlankGuardPair(
    { image: png, dom: goodDom },
    { image: png, dom: emptyDom },
  );
  assert.equal(oneEmpty.bothAttested, false);
  assert.equal(oneEmpty.threshold, DEFAULT_BLANK_THRESHOLD);
  assert.equal(oneEmpty.ok, false);

  const single = checkBlankGuard({ image: png, dom: goodDom });
  assert.equal(single.threshold, DEFAULT_BLANK_THRESHOLD);
  assert.equal(single.ok, false);
});

test('99.97% single-colour fails EVEN when both sides have DOM text + landmarks', () => {
  // 100x100 = 10,000 pixels; 3 accent pixels => 99.97% single colour
  const png = makeSolidPng(100, 100, 3);
  const attested = { textLength: 120, landmarks: ['navigation', 'main'] };
  const result = checkBlankGuardPair(
    { image: png, dom: attested },
    { image: png, dom: attested },
  );
  assert.equal(result.bothAttested, true);
  assert.equal(result.threshold, DOM_ATTESTED_BLANK_THRESHOLD);
  assert.equal(result.ok, false);
  assert.equal(result.violations.length, 2);
  assert.equal(result.baseline.stats.dominantRatio, 0.9997);
});
