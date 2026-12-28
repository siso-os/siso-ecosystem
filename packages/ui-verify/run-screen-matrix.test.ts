import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DEFAULT_RECEIPT_PATH, main, parseMatrixReceipt, runScreenMatrix } from './bin/run-screen-matrix.ts';

const CLI_PATH = join(import.meta.dirname, 'bin', 'run-screen-matrix.ts');

interface ReceiptDoc {
  checkpoints: Array<Record<string, unknown>>;
  layout: Array<Record<string, unknown>>;
  summaryVerdict?: string;
  claimedPass?: boolean;
  requiredThemes?: string[];
  [key: string]: unknown;
}

function loadDefaultReceipt(): ReceiptDoc {
  return JSON.parse(readFileSync(DEFAULT_RECEIPT_PATH, 'utf8')) as ReceiptDoc;
}

function runIo(args: readonly string[]): { code: number; out: string; err: string } {
  let out = '';
  let err = '';
  const code = main(args, { out: (s) => { out += s; }, err: (s) => { err += s; } });
  return { code, out, err };
}

function withReceipt(doc: ReceiptDoc, fn: (path: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'siso-screen-matrix-'));
  const path = join(dir, 'receipt.json');
  try {
    writeFileSync(path, JSON.stringify(doc, null, 2));
    fn(path);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('committed Chromium receipt passes full dark/light x mobile/tablet/desktop matrix and layout overflow/clipping check', () => {
  const report = runScreenMatrix({ requireLayout: true });
  assert.equal(report.ok, true);
  assert.equal(report.tracePath, DEFAULT_RECEIPT_PATH);
  assert.deepEqual(report.requiredViewports, ['mobile', 'tablet', 'desktop']);
  assert.deepEqual(report.requiredThemes, ['dark', 'light']);
  assert.equal(report.expectedCells, 6);
  assert.equal(report.matrix.totalCheckpoints, 6);
  assert.equal(report.matrix.passedCheckpoints, 6);
  assert.equal(report.matrix.failures.length, 0);
  assert.equal(report.layout?.ok, true);
  assert.equal(report.layout?.checked, 6);

  const passText = runIo([]);
  assert.equal(passText.code, 0);
  assert.equal(passText.out, 'screen-matrix: PASS (6/6 checkpoints covering 6 cell(s), 6 layout sample(s) clean)\n');

  const embeddedFail = runIo(['--require-embedded']);
  assert.equal(embeddedFail.code, 1);
  assert.match(embeddedFail.out, /\[MISSING_EMBEDDED_SURFACE\]/);

  const sub = spawnSync(process.execPath, [CLI_PATH, '--require-layout', '--json'], { encoding: 'utf8', timeout: 15_000 });
  assert.equal(sub.status, 0, sub.stderr);
  const parsed = JSON.parse(sub.stdout) as { ok: boolean; expectedCells: number; tracePath: string };
  assert.equal(parsed.ok, true);
  assert.equal(parsed.expectedCells, 6);
  assert.equal(parsed.tracePath, DEFAULT_RECEIPT_PATH);
});

test('planted: missing dark mode fails clearly even if the receipt itself tries to drop dark from requiredThemes', () => {
  const noDark = loadDefaultReceipt();
  noDark.checkpoints = noDark.checkpoints.filter((cp) => cp['theme'] !== 'dark');
  noDark.requiredThemes = ['light'];
  withReceipt(noDark, (path) => {
    const res = runIo(['--trace', path]);
    assert.equal(res.code, 1);
    assert.match(res.out, /screen-matrix: FAIL/);
    assert.match(res.out, /\[MISSING_THEME_COVERAGE\].*required theme "dark"/);
    assert.match(res.out, /\[MISSING_MATRIX_CELL\].*mobile\/dark/);
    assert.match(res.out, /\[MISSING_MATRIX_CELL\].*tablet\/dark/);
    assert.match(res.out, /\[MISSING_MATRIX_CELL\].*desktop\/dark/);
  });
});

test('planted: missing mobile or tablet viewport fails clearly with coverage and matrix cell diagnostics', () => {
  const noMobile = loadDefaultReceipt();
  noMobile.checkpoints = noMobile.checkpoints.filter((cp) => cp['viewport'] !== 'mobile');
  withReceipt(noMobile, (path) => {
    const res = runIo(['--trace', path]);
    assert.equal(res.code, 1);
    assert.match(res.out, /\[MISSING_VIEWPORT_COVERAGE\].*required viewport "mobile"/);
    assert.match(res.out, /\[MISSING_MATRIX_CELL\].*mobile\/dark/);
    assert.match(res.out, /\[MISSING_MATRIX_CELL\].*mobile\/light/);
  });

  const noTablet = loadDefaultReceipt();
  noTablet.checkpoints = noTablet.checkpoints.filter((cp) => cp['viewport'] !== 'tablet');
  withReceipt(noTablet, (path) => {
    const res = runIo(['--trace', path]);
    assert.equal(res.code, 1);
    assert.match(res.out, /\[MISSING_VIEWPORT_COVERAGE\].*required viewport "tablet"/);
    assert.match(res.out, /\[MISSING_MATRIX_CELL\].*tablet\/dark/);
    assert.match(res.out, /\[MISSING_MATRIX_CELL\].*tablet\/light/);
  });
});

test('planted: missing provenance, wrong viewport width, false-green summary, and layout overflow/tap-target failures are caught', () => {
  const forged = loadDefaultReceipt();
  delete forged.checkpoints[0]?.['screenshotSha256'];
  withReceipt(forged, (path) => {
    const res = runIo(['--trace', path]);
    assert.equal(res.code, 1);
    assert.match(res.out, /\[MISSING_PROVENANCE\].*screenshotSha256/);
  });

  const wrongWidth = loadDefaultReceipt();
  const mob = wrongWidth.checkpoints.find((cp) => cp['viewport'] === 'mobile');
  if (mob) mob['measuredWidth'] = 1440;
  withReceipt(wrongWidth, (path) => {
    const res = runIo(['--trace', path]);
    assert.equal(res.code, 1);
    assert.match(res.out, /\[VIEWPORT_DIMENSION_MISMATCH\].*1440.*390px/);
  });

  const falseGreen = loadDefaultReceipt();
  const last = falseGreen.checkpoints[5];
  if (last) last['pass'] = false;
  falseGreen.summaryVerdict = 'PASS';
  falseGreen.claimedPass = true;
  withReceipt(falseGreen, (path) => {
    const res = runIo(['--trace', path]);
    assert.equal(res.code, 1);
    assert.match(res.out, /\[CHECKPOINT_FAILED\]/);
    assert.match(res.out, /\[FALSE_GREEN_SUMMARY\]/);
  });

  const layoutBad = loadDefaultReceipt();
  const mobLayout = layoutBad.layout.find((l) => l['viewport'] === 'mobile');
  if (mobLayout) {
    mobLayout['scrollWidth'] = 456;
    mobLayout['elements'] = [
      { selector: '#hero', left: -12, right: 320, extra: 'drop-me' },
      { selector: 123, left: -5, right: 10 },
      { selector: '#bad', left: '0', right: 10 },
    ];
    mobLayout['tapTargets'] = [
      { selector: '#cmdBtn', width: 96, height: 34, extra: 'drop-me' },
      { selector: 99, width: 10, height: 10 },
    ];
  }
  const parsedBad = parseMatrixReceipt(layoutBad);
  const parsedMob = parsedBad.layout.find((l) => l.viewport === 'mobile');
  assert.deepEqual(parsedMob?.elements, [{ selector: '#hero', left: -12, right: 320 }]);
  assert.deepEqual(parsedMob?.tapTargets, [{ selector: '#cmdBtn', width: 96, height: 34 }]);
  withReceipt(layoutBad, (path) => {
    const res = runIo(['--trace', path]);
    assert.equal(res.code, 1);
    assert.match(res.out, /\[HORIZONTAL_OVERFLOW\].*scrollWidth=456px > clientWidth=390px/);
    assert.match(res.out, /\[OFFSCREEN_CLIPPING\].*#hero.*left=-12px/);
    assert.match(res.out, /\[TAP_TARGET_TOO_SMALL\].*#cmdBtn.*96x34px/);
  });
});

test('empty trace, missing required layout, malformed JSON, and invalid CLI flags fail closed', () => {
  withReceipt({ checkpoints: [], layout: [] }, (path) => {
    const res = runIo(['--trace', path, '--require-layout']);
    assert.equal(res.code, 1);
    assert.match(res.out, /\[EMPTY_TRACE\]/);
    assert.match(res.out, /\[EMPTY_LAYOUT_SAMPLES\]/);
  });

  const noLayout = loadDefaultReceipt();
  noLayout.layout = [];
  withReceipt(noLayout, (path) => {
    assert.equal(runIo(['--trace', path, '--require-layout']).code, 1);
    assert.equal(runIo(['--trace', path]).code, 0);
  });

  const dir = mkdtempSync(join(tmpdir(), 'siso-screen-matrix-bad-'));
  try {
    const bad = join(dir, 'bad.json');
    writeFileSync(bad, '{"not": "a receipt"}');
    const badRes = runIo(['--trace', bad]);
    assert.equal(badRes.code, 2);
    assert.equal(badRes.err, 'run-screen-matrix: invalid matrix receipt: expected object with checkpoints[] array\n');

    const badCp = join(dir, 'bad-cp.json');
    writeFileSync(badCp, JSON.stringify({
      checkpoints: [{ viewport: 'mobile', theme: 'dark', pass: true }, { viewport: 42, theme: 'dark', pass: true }],
    }));
    const badCpRes = runIo(['--trace', badCp]);
    assert.equal(badCpRes.code, 2);
    assert.equal(badCpRes.err, 'run-screen-matrix: invalid checkpoint at checkpoints[1]: expected { viewport, theme, pass, ... }\n');

    const badLayout = join(dir, 'bad-layout.json');
    writeFileSync(badLayout, JSON.stringify({
      checkpoints: [],
      layout: [{ viewport: 'mobile', route: '/', clientWidth: 390, scrollWidth: 390 }, { viewport: 7 }],
    }));
    const badLayoutRes = runIo(['--trace', badLayout]);
    assert.equal(badLayoutRes.code, 2);
    assert.equal(badLayoutRes.err, 'run-screen-matrix: invalid layout sample at layout[1]\n');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  const expectedUsage = [
    'usage: run-screen-matrix.ts [--trace <receipt.json>] [--viewports mobile,tablet,desktop]',
    '       [--themes dark,light] [--required-route <route>] [--require-embedded] [--require-layout] [--json]',
  ].join('\n');
  const helpRes = runIo(['--help']);
  assert.equal(helpRes.code, 0);
  assert.equal(helpRes.out, `${expectedUsage}\n`);

  const unknownRes = runIo(['--unknown']);
  assert.equal(unknownRes.code, 2);
  assert.match(unknownRes.err, /^run-screen-matrix: Unknown option '--unknown'/);
  assert.ok(unknownRes.err.endsWith(`\n${expectedUsage}\n`));

  const posRes = runIo(['unexpected-positional']);
  assert.equal(posRes.code, 2);
  assert.ok(posRes.err.includes(expectedUsage));

  const badThemesRes = runIo(['--themes', ' , ']);
  assert.equal(badThemesRes.code, 2);
  assert.equal(badThemesRes.err, 'run-screen-matrix: invalid --themes: expected comma-separated non-empty values\n');
});

test('parseMatrixReceipt preserves valid optional fields, drops invalid ones, and CLI overrides viewports and themes', () => {
  const full = parseMatrixReceipt({
    app: 'demo-app',
    source: 'chromium',
    claimedPass: true,
    summaryVerdict: 'PASS',
    checkpoints: [
      {
        id: 'cp-1',
        route: '/a',
        viewport: 'mobile',
        theme: 'dark',
        pass: true,
        surfaceMode: 'standalone',
        standaloneChromeVisible: false,
        iframeVisible: true,
        detail: 'clean capture',
      },
      {
        id: 123,
        route: false,
        viewport: 'desktop',
        theme: 'light',
        pass: false,
        surfaceMode: 'embedded-in-host',
        standaloneChromeVisible: 'no',
        iframeVisible: 1,
        detail: 99,
      },
      {
        viewport: 'tablet',
        theme: 'dark',
        pass: true,
        surfaceMode: 'bogus-surface',
      },
    ],
  });
  assert.equal(full.app, 'demo-app');
  assert.equal(full.source, 'chromium');
  assert.equal(full.trace.claimedPass, true);
  assert.equal(full.trace.summaryVerdict, 'PASS');
  assert.equal(full.trace.checkpoints[0]?.id, 'cp-1');
  assert.equal(full.trace.checkpoints[0]?.route, '/a');
  assert.equal(full.trace.checkpoints[0]?.surfaceMode, 'standalone');
  assert.equal(full.trace.checkpoints[0]?.standaloneChromeVisible, false);
  assert.equal(full.trace.checkpoints[0]?.iframeVisible, true);
  assert.equal(full.trace.checkpoints[0]?.detail, 'clean capture');
  assert.equal(full.trace.checkpoints[1]?.id, undefined);
  assert.equal(full.trace.checkpoints[1]?.route, undefined);
  assert.equal(full.trace.checkpoints[1]?.surfaceMode, 'embedded-in-host');
  assert.equal(full.trace.checkpoints[1]?.standaloneChromeVisible, undefined);
  assert.equal(full.trace.checkpoints[1]?.iframeVisible, undefined);
  assert.equal(full.trace.checkpoints[1]?.detail, undefined);
  assert.equal(full.trace.checkpoints[2]?.surfaceMode, undefined);

  const dropped = parseMatrixReceipt({
    app: 42,
    source: false,
    claimedPass: 'true',
    summaryVerdict: 'MAYBE',
    checkpoints: [],
  });
  assert.equal(dropped.app, undefined);
  assert.equal(dropped.source, undefined);
  assert.equal(dropped.trace.claimedPass, undefined);
  assert.equal(dropped.trace.summaryVerdict, undefined);
  assert.equal(parseMatrixReceipt({ summaryVerdict: 'FAIL', checkpoints: [] }).trace.summaryVerdict, 'FAIL');

  const darkSubset = loadDefaultReceipt();
  darkSubset.checkpoints = darkSubset.checkpoints.filter((cp) => cp['theme'] === 'dark' && cp['viewport'] !== 'tablet');
  darkSubset.layout = [];
  withReceipt(darkSubset, (path) => {
    const res = runIo(['--trace', path, '--viewports', 'mobile, desktop', '--themes', 'dark', '--json']);
    assert.equal(res.code, 0, res.out + res.err);
    const parsed = JSON.parse(res.out) as {
      ok: boolean;
      tracePath: string;
      requiredViewports: string[];
      requiredThemes: string[];
      expectedCells: number;
    };
    assert.equal(parsed.ok, true);
    assert.equal(parsed.tracePath, path);
    assert.deepEqual(parsed.requiredViewports, ['mobile', 'desktop']);
    assert.deepEqual(parsed.requiredThemes, ['dark']);
    assert.equal(parsed.expectedCells, 2);

    const textRes = runIo(['--trace', path, '--viewports', 'mobile,desktop', '--themes', 'dark']);
    assert.equal(textRes.code, 0, textRes.out + textRes.err);
    assert.equal(textRes.out, 'screen-matrix: PASS (2/2 checkpoints covering 2 cell(s))\n');
  });
});

test('CLI --required-route enforces per-route matrix coverage and preserves omitted behavior', () => {
  const base = loadDefaultReceipt();
  const baseCells = base.checkpoints.filter((cp) => cp['viewport'] !== 'tablet');
  const forRoute = (route: string): Array<Record<string, unknown>> => baseCells.map((cp) => ({
    ...cp,
    id: `${route}-${String(cp['id'])}`,
    route,
  }));

  // Split coverage: /a desktop-only + /b mobile-only.
  const splitDoc: ReceiptDoc = {
    checkpoints: [
      ...forRoute('/a').filter((cp) => cp['viewport'] === 'desktop'),
      ...forRoute('/b').filter((cp) => cp['viewport'] === 'mobile'),
    ],
    layout: [],
  };
  withReceipt(splitDoc, (path) => {
    // Without --required-route, legacy union behavior still passes.
    const legacy = runIo(['--trace', path, '--viewports', 'mobile,desktop', '--themes', 'dark,light']);
    assert.equal(legacy.code, 0, legacy.out + legacy.err);

    // Repeatable --required-route catches cross-route borrowing.
    const repeatFail = runIo([
      '--trace', path, '--viewports', 'mobile,desktop', '--themes', 'dark,light',
      '--required-route', '/a', '--required-route', '/b',
    ]);
    assert.equal(repeatFail.code, 1);
    assert.match(repeatFail.out, /\[MISSING_VIEWPORT_COVERAGE\].*route "\/a".*required viewport "mobile"/);
    assert.match(repeatFail.out, /\[MISSING_VIEWPORT_COVERAGE\].*route "\/b".*required viewport "desktop"/);

    // Comma-list --required-route catches cross-route borrowing too.
    const commaFail = runIo([
      '--trace', path, '--viewports', 'mobile,desktop', '--themes', 'dark,light',
      '--required-route', '/a,/b',
    ]);
    assert.equal(commaFail.code, 1);
    assert.match(commaFail.out, /\[MISSING_MATRIX_CELL\].*route "\/a".*mobile\/dark/);
    assert.match(commaFail.out, /\[MISSING_MATRIX_CELL\].*route "\/b".*desktop\/light/);
  });

  // Complete /a with missing /b fails with MISSING_ROUTE_COVERAGE.
  withReceipt({ checkpoints: forRoute('/a'), layout: [] }, (path) => {
    const missing = runIo([
      '--trace', path, '--viewports', 'mobile,desktop', '--themes', 'dark,light',
      '--required-route', '/a', '--required-route', '/b',
    ]);
    assert.equal(missing.code, 1);
    assert.match(missing.out, /\[MISSING_ROUTE_COVERAGE\].*required route "\/b" has 0 passing checkpoints/);
  });

  // Both /a and /b complete passes with expectedCells = 8 and requiredRoutes echoed in JSON.
  withReceipt({ checkpoints: [...forRoute('/a'), ...forRoute('/b')], layout: [] }, (path) => {
    const passJson = runIo([
      '--trace', path, '--viewports', 'mobile,desktop', '--themes', 'dark,light',
      '--required-route', '/a', '--required-route', '/b', '--json',
    ]);
    assert.equal(passJson.code, 0, passJson.out + passJson.err);
    const parsed = JSON.parse(passJson.out) as {
      ok: boolean;
      requiredRoutes: string[];
      expectedCells: number;
    };
    assert.equal(parsed.ok, true);
    assert.deepEqual(parsed.requiredRoutes, ['/a', '/b']);
    assert.equal(parsed.expectedCells, 8);

    const passText = runIo([
      '--trace', path, '--viewports', 'mobile,desktop', '--themes', 'dark,light',
      '--required-route', '/a,/b',
    ]);
    assert.equal(passText.code, 0, passText.out + passText.err);
    assert.equal(passText.out, 'screen-matrix: PASS (8/8 checkpoints covering 8 cell(s) across 2 route(s))\n');
  });

  const badRouteRes = runIo(['--required-route', ' , ']);
  assert.equal(badRouteRes.code, 2);
  assert.equal(badRouteRes.err, 'run-screen-matrix: invalid --required-route: expected comma-separated non-empty values\n');
});
