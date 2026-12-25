import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DEFAULT_RECEIPT_PATH, main, runScreenMatrix } from './bin/run-screen-matrix.ts';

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
  assert.equal(report.expectedCells, 6);
  assert.equal(report.matrix.totalCheckpoints, 6);
  assert.equal(report.matrix.passedCheckpoints, 6);
  assert.equal(report.matrix.failures.length, 0);
  assert.equal(report.layout?.ok, true);
  assert.equal(report.layout?.checked, 6);

  const sub = spawnSync(process.execPath, [CLI_PATH, '--require-layout', '--json'], { encoding: 'utf8', timeout: 15_000 });
  assert.equal(sub.status, 0, sub.stderr);
  const parsed = JSON.parse(sub.stdout) as { ok: boolean; expectedCells: number };
  assert.equal(parsed.ok, true);
  assert.equal(parsed.expectedCells, 6);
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
    mobLayout['tapTargets'] = [{ selector: '#cmdBtn', width: 96, height: 34 }];
  }
  withReceipt(layoutBad, (path) => {
    const res = runIo(['--trace', path]);
    assert.equal(res.code, 1);
    assert.match(res.out, /\[HORIZONTAL_OVERFLOW\].*scrollWidth=456px > clientWidth=390px/);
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
    assert.equal(runIo(['--trace', bad]).code, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  assert.equal(runIo(['--unknown']).code, 2);
  assert.equal(runIo(['--themes', ' , ']).code, 2);
});
