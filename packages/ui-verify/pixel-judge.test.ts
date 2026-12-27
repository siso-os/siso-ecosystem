// pixel-judge.test: planted-bug tests for pure visual + DOM landmark + off-loopback verdict judge and CLI wiring.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { encodePng, type RgbaImage } from './pixel-diff.ts';
import {
  BLANK_SHARE,
  blankVerdict,
  findOffLoopbackUrls,
  formatPixelJudgement,
  healthIssues,
  judgePixels,
  landmarkDiffs,
  LAYOUT_PROBE_SCRIPT,
  makeJudgeSide,
  pairBlankShare,
  parseJudgeProbePayload,
  parseLayoutProbe,
  pixelSha256,
  SPARSE_BLANK_SHARE,
  type LayoutLandmark,
  type LayoutProbe,
} from './pixel-judge.ts';
import { runCli, type CliDeps } from './siso-ui.ts';

type Rgb = readonly [number, number, number];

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

const BLUE: Rgb = [37, 99, 235];
const RED: Rgb = [220, 38, 38];

const makePageImage = (dx = 0, btnColor: Rgb = BLUE): RgbaImage =>
  canvas(200, 100, [
    { x: 0, y: 0, w: 200, h: 20, c: [17, 24, 39] },
    { x: 40 + dx, y: 50, w: 60, h: 20, c: btnColor },
  ]);

const makeLandmarks = (dx = 0, overrides: Partial<LayoutLandmark> = {}): LayoutLandmark[] => [
  { key: 'header:nav', x: 0, y: 0, width: 200, height: 20, color: 'rgb(255, 255, 255)', background: 'rgb(17, 24, 39)' },
  {
    key: 'button:Save',
    x: 40 + dx,
    y: 50,
    width: 60,
    height: 20,
    color: 'rgb(255, 255, 255)',
    background: 'rgb(37, 99, 235)',
    ...overrides,
  },
];

const makeProbe = (dx = 0, overrides: Partial<LayoutProbe> = {}): LayoutProbe => ({
  textLength: 42,
  scrollWidth: 200,
  clientWidth: 200,
  brokenImages: [],
  landmarks: makeLandmarks(dx),
  ...overrides,
});

test('clean match and clean shift within tolerance pass with deterministic pixel SHA-256', () => {
  const base = makeJudgeSide({ label: 'baseline', image: makePageImage(0), probe: makeProbe(0) });
  const same = makeJudgeSide({ label: 'candidate', image: makePageImage(0), probe: makeProbe(0) });

  const exactPass = judgePixels(base, same);
  assert.equal(exactPass.verdict, 'PASS');
  assert.deepEqual(exactPass.reasons, []);
  assert.deepEqual(exactPass.findings, []);
  assert.equal(exactPass.baselineSha256, exactPass.candidateSha256);
  assert.equal(exactPass.baselineSha256, pixelSha256(base.image));
  assert.match(formatPixelJudgement(exactPass), /^PASS siso-ui pixel-judge \(200x100\): perceptual=0%/);

  // Clean 1px shift within threshold (40/20000 = 0.2% <= 0.5%) and landmarkTolerancePx: 2 passes.
  const shifted = makeJudgeSide({ label: 'candidate', image: makePageImage(1), probe: makeProbe(1) });
  const tolPass = judgePixels(base, shifted, { thresholdPct: 0.5, landmarkTolerancePx: 2 });
  assert.equal(tolPass.verdict, 'PASS');
  assert.deepEqual(tolPass.reasons, []);

  // Same 1px shift with strict landmarkTolerancePx: 0 fails LANDMARK_SHIFT.
  const strictFail = judgePixels(base, shifted, { thresholdPct: 0.5, landmarkTolerancePx: 0 });
  assert.equal(strictFail.verdict, 'FAIL');
  assert.deepEqual(strictFail.reasons, ['LANDMARK_SHIFT']);
});

test('planted-bug: blank screen at 0% diff fails VACUOUS_BLANK_SCREEN even with attested DOM', () => {
  const blankImg = canvas(200, 100, []);
  const emptyProbe: LayoutProbe = { textLength: 0, scrollWidth: 200, clientWidth: 200, brokenImages: [], landmarks: [] };
  const baseEmpty = makeJudgeSide({ label: 'baseline', image: blankImg, probe: emptyProbe });
  const candEmpty = makeJudgeSide({ label: 'candidate', image: canvas(200, 100, []), probe: emptyProbe });

  const emptyResult = judgePixels(baseEmpty, candEmpty);
  assert.equal(emptyResult.verdict, 'FAIL');
  assert.equal(emptyResult.diff.rawMismatched, 0);
  assert.equal(emptyResult.diff.perceptualPct, 0);
  assert.ok(emptyResult.reasons.includes('VACUOUS_BLANK_SCREEN'));
  assert.ok(emptyResult.reasons.includes('EMPTY_TEXT'));

  // Even if DOM claims visible text + landmarks, a 100% solid white screen STILL fails (> SPARSE_BLANK_SHARE).
  const baseAttested = makeJudgeSide({ label: 'baseline', image: blankImg, probe: makeProbe(0) });
  const candAttested = makeJudgeSide({ label: 'candidate', image: canvas(200, 100, []), probe: makeProbe(0) });
  assert.equal(pairBlankShare(baseAttested.probe, candAttested.probe), SPARSE_BLANK_SHARE);
  assert.equal(pairBlankShare(emptyProbe, makeProbe(0)), BLANK_SHARE);
  const attestedBlank = judgePixels(baseAttested, candAttested);
  assert.equal(attestedBlank.verdict, 'FAIL');
  assert.deepEqual(attestedBlank.reasons, ['VACUOUS_BLANK_SCREEN']);

  // Sparse DOM-attested screen at 99.6% single colour passes blankVerdict, while unattested 99.6% fails.
  const sparseImg = canvas(200, 100, [{ x: 10, y: 10, w: 10, h: 8, c: BLUE }]); // 80/20000 = 0.4% non-bg -> 99.6%
  assert.equal(blankVerdict(sparseImg, makeProbe(0)).blank, false);
  assert.equal(blankVerdict(sparseImg, emptyProbe).blank, true);
});

test('planted-bug: off-loopback external requests fail closed while loopback and inline schemes pass', () => {
  assert.deepEqual(
    findOffLoopbackUrls([
      'http://127.0.0.1:4173/index.html',
      'http://localhost:3000/api/items',
      'http://[::1]:8080/health',
      'data:image/png;base64,AAAA',
      'blob:http://127.0.0.1:4173/abc',
      'about:blank',
      'https://analytics.example.net/beacon',
      'https://cdn.external-host.test/bundle.js',
    ]),
    ['https://analytics.example.net/beacon', 'https://cdn.external-host.test/bundle.js'],
  );

  const base = makeJudgeSide({
    label: 'baseline',
    image: makePageImage(0),
    probe: makeProbe(0),
    events: { observedRequests: ['http://127.0.0.1:4173/app.js', 'data:text/plain,ok'] },
  });
  const leaky = makeJudgeSide({
    label: 'candidate',
    image: makePageImage(0),
    probe: makeProbe(0),
    events: {
      offLoopback: ['https://tracker.example.org/pixel'],
      observedRequests: ['http://127.0.0.1:4173/app.js', 'https://fonts.example.net/font.woff2'],
    },
  });

  const res = judgePixels(base, leaky);
  assert.equal(res.verdict, 'FAIL');
  assert.deepEqual(res.reasons, ['OFF_LOOPBACK_REQUEST']);
  assert.equal(res.findings.length, 2);
});

test('planted-bug: landmark collapse, disappearance, style drift, and unexpected addition all fail', () => {
  const base = makeJudgeSide({ label: 'baseline', image: makePageImage(0), probe: makeProbe(0) });

  // Disappeared landmark -> LANDMARK_MISSING
  const missingProbe = makeProbe(0, { landmarks: [makeLandmarks(0)[0] as LayoutLandmark] });
  const missingRes = judgePixels(base, makeJudgeSide({ label: 'candidate', image: makePageImage(0), probe: missingProbe }));
  assert.equal(missingRes.verdict, 'FAIL');
  assert.deepEqual(missingRes.reasons, ['LANDMARK_MISSING']);

  // Collapsed landmark (width: 0) -> LANDMARK_COLLAPSED even with huge tolerance
  const collapsedProbe = makeProbe(0, { landmarks: makeLandmarks(0, { width: 0 }) });
  const collapsedRes = judgePixels(
    base,
    makeJudgeSide({ label: 'candidate', image: makePageImage(0), probe: collapsedProbe }),
    { landmarkTolerancePx: 500 },
  );
  assert.equal(collapsedRes.verdict, 'FAIL');
  assert.deepEqual(collapsedRes.reasons, ['LANDMARK_COLLAPSED']);

  // Style drift -> LANDMARK_STYLE
  const recoloredProbe = makeProbe(0, { landmarks: makeLandmarks(0, { background: 'rgb(220, 38, 38)' }) });
  const styleDiffs = landmarkDiffs(base.probe, recoloredProbe);
  assert.deepEqual(styleDiffs.map((d) => d.code), ['LANDMARK_STYLE']);

  // Unexpected new landmark -> LANDMARK_ADDED
  const addedProbe = makeProbe(0, {
    landmarks: [
      ...makeLandmarks(0),
      { key: 'testid:banner', x: 0, y: 20, width: 200, height: 12, color: 'rgb(0, 0, 0)', background: 'rgb(255, 255, 0)' },
    ],
  });
  const addedDiffs = landmarkDiffs(base.probe, addedProbe);
  assert.deepEqual(addedDiffs.map((d) => d.code), ['LANDMARK_ADDED']);
});

test('perceptual threshold, exact mode, page health issues, and probe JSON parsing enforce fail-closed rules', () => {
  const base = makeJudgeSide({ label: 'baseline', image: makePageImage(0), probe: makeProbe(0) });

  // 6% colour diff exceeds 0.5% threshold
  const wrongColor = makeJudgeSide({ label: 'candidate', image: makePageImage(0, RED), probe: makeProbe(0) });
  const colorFail = judgePixels(base, wrongColor);
  assert.equal(colorFail.verdict, 'FAIL');
  assert.deepEqual(colorFail.reasons, ['PIXEL_DIFF_OVER_THRESHOLD']);
  assert.match(colorFail.findings[0]?.detail ?? '', /in 60x20 at 40,50/);

  // Sub-threshold wobble passes default mode, fails exact mode with RAW_PIXEL_MISMATCH
  const wobble = makeJudgeSide({ label: 'candidate', image: makePageImage(0, [38, 99, 235]), probe: makeProbe(0) });
  assert.equal(judgePixels(base, wobble).verdict, 'PASS');
  const exactFail = judgePixels(base, wobble, { exact: true });
  assert.equal(exactFail.verdict, 'FAIL');
  assert.deepEqual(exactFail.reasons, ['RAW_PIXEL_MISMATCH']);

  // Every health code fires on unhealthy page
  const unhealthy = healthIssues(
    { textLength: 0, scrollWidth: 420, clientWidth: 390, brokenImages: ['/missing.png'], landmarks: [] },
    {
      consoleErrors: ['TypeError: x is undefined'],
      pageErrors: ['Uncaught Error'],
      offLoopback: ['https://evil.example.net/x'],
      navError: 'net::ERR_CONNECTION_REFUSED',
      unstable: true,
    },
  );
  assert.deepEqual(
    unhealthy.map((u) => u.code).toSorted((a, b) => a.localeCompare(b)),
    [
      'BROKEN_IMAGE',
      'CONSOLE_ERROR',
      'EMPTY_TEXT',
      'HORIZONTAL_OVERFLOW',
      'NAVIGATION_FAILED',
      'OFF_LOOPBACK_REQUEST',
      'PAGE_ERROR',
      'UNSTABLE_RENDER',
    ],
  );

  // Probe parsing narrows cleanly and never silently passes malformed fields
  const parsed = parseLayoutProbe(JSON.stringify(makeProbe(0)));
  assert.equal(parsed.textLength, 42);
  assert.equal(parsed.landmarks.length, 2);
  const emptyParsed = parseLayoutProbe('null');
  assert.equal(emptyParsed.textLength, 0);
  assert.deepEqual(emptyParsed.landmarks, []);

  const payload = parseJudgeProbePayload(
    JSON.stringify({ probe: makeProbe(0), events: { consoleErrors: ['boom'], unstable: true } }),
  );
  assert.equal(payload.probe.textLength, 42);
  assert.deepEqual(payload.events.consoleErrors, ['boom']);
  assert.equal(payload.events.unstable, true);
  assert.ok(LAYOUT_PROBE_SCRIPT.includes('getBoundingClientRect'));
});

test('siso-ui pixel-judge CLI evaluates PNG + probe payloads and fails closed on vacuity and off-loopback', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'siso-ui-pixel-judge-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const okImg = join(dir, 'ok.png');
  const blankImg = join(dir, 'blank.png');
  const okProbe = join(dir, 'ok-probe.json');
  const leakyProbe = join(dir, 'leaky-probe.json');
  writeFileSync(okImg, encodePng(makePageImage(0)));
  writeFileSync(blankImg, encodePng(canvas(200, 100, [])));
  writeFileSync(okProbe, JSON.stringify({ probe: makeProbe(0), events: { observedRequests: ['http://127.0.0.1:4173/'] } }));
  writeFileSync(
    leakyProbe,
    JSON.stringify({ probe: makeProbe(0), events: { observedRequests: ['https://external.example.net/x.js'] } }),
  );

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

  const pass = await runCapture([
    'pixel-judge',
    '--baseline', okImg,
    '--candidate', okImg,
    '--baseline-probe', okProbe,
    '--candidate-probe', okProbe,
    '--json',
  ]);
  assert.equal(pass.code, 0, pass.err);
  assert.match(pass.out, /"verdict": "PASS"/);

  const failBlank = await runCapture(['pixel-judge', '--baseline', blankImg, '--candidate', blankImg, '--json']);
  assert.equal(failBlank.code, 1);
  assert.match(failBlank.out, /VACUOUS_BLANK_SCREEN/);

  const failLeaky = await runCapture([
    'pixel-judge',
    '--baseline', okImg,
    '--candidate', okImg,
    '--baseline-probe', okProbe,
    '--candidate-probe', leakyProbe,
  ]);
  assert.equal(failLeaky.code, 1);
  assert.match(failLeaky.out, /OFF_LOOPBACK_REQUEST/);

  const badUsage = await runCapture(['pixel-judge', '--baseline', okImg]);
  assert.equal(badUsage.code, 2);
});
