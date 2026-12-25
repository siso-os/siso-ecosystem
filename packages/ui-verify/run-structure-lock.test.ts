import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { must } from '../../test-support/support.ts';
import { resolveCatalogPath } from '../store/index.ts';
import { loadStorefrontDoc, renderStorefrontHtml } from '../store/storefront.ts';
import { DEFAULT_MAP_PATH, main, runStructureLock } from './bin/run-structure-lock.ts';
import { controlsOf } from './ui-structure-lock.ts';

const REPO_ROOT = join(import.meta.dirname, '..', '..');
const FIXTURE_DIR = join(import.meta.dirname, 'fixtures', 'structure-lock');
const STOREFRONT_HTML = join(FIXTURE_DIR, 'screens', 'storefront.html');
const READER_HTML = join(FIXTURE_DIR, 'screens', 'knowledge-reader.html');
const CLI_PATH = join(import.meta.dirname, 'bin', 'run-structure-lock.ts');

function runIo(args: readonly string[]): { code: number; out: string; err: string } {
  let out = '';
  let err = '';
  const code = main(args, { out: (s) => { out += s; }, err: (s) => { err += s; } });
  return { code, out, err };
}

function withTempDir(fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'siso-struct-lock-'));
  try { fn(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}

test('committed two-screen trial passes and matches live repo storefront and reader controls', () => {
  const report = runStructureLock();
  assert.equal(report.ok, true, report.report);
  assert.equal(report.checkedFeatures, 2);
  assert.equal(report.lockedControls, 48);
  assert.equal(report.failures.length, 0);
  assert.equal(report.added.length, 0);

  const catalog = must(resolveCatalogPath(REPO_ROOT, undefined));
  assert.deepEqual(
    controlsOf(readFileSync(STOREFRONT_HTML, 'utf8')),
    controlsOf(renderStorefrontHtml(loadStorefrontDoc(catalog))),
  );
  assert.deepEqual(
    controlsOf(readFileSync(READER_HTML, 'utf8')),
    controlsOf(readFileSync(join(REPO_ROOT, 'packages', 'knowledge', 'reader.html'), 'utf8')),
  );
});

test('planted: removing a required button or form field from either real screen FAILS with exact missing-element diagnostic', () => {
  withTempDir((dir) => {
    const storeNoBtn = join(dir, 'storefront-no-btn.html');
    writeFileSync(storeNoBtn, readFileSync(STOREFRONT_HTML, 'utf8').replace('<button id="themeBtn" type="button">Toggle Light / Dark</button>', ''));
    const r1 = runIo(['--screen', `storefront=${storeNoBtn}`]);
    assert.equal(r1.code, 1);
    assert.match(r1.out, /structure-lock: FAIL \(1 violation\(s\)\)/);
    assert.match(r1.out, /MISSING button "Toggle Light \/ Dark" \[feature bedrock\.storefront, screen storefront\]/);

    const storeNoField = join(dir, 'storefront-no-field.html');
    writeFileSync(storeNoField, readFileSync(STOREFRONT_HTML, 'utf8').replace(/<input id="q"[^>]*>/, ''));
    const r2 = runIo(['--screen', `storefront=${storeNoField}`]);
    assert.equal(r2.code, 1);
    assert.match(r2.out, /MISSING searchbox "Search blocks" \(field "q"\) \[feature bedrock\.storefront, screen storefront\]/);

    const readerNoField = join(dir, 'reader-no-field.html');
    writeFileSync(readerNoField, readFileSync(READER_HTML, 'utf8').replace(/<select id="area"[^>]*><\/select>/, ''));
    const r3 = runIo(['--screen', `knowledge-reader=${readerNoField}`]);
    assert.equal(r3.code, 1);
    assert.match(r3.out, /MISSING combobox "Department or area" \(field "area"\) in main \[feature knowledge\.reader, screen knowledge-reader\]/);

    const readerNoBtn = join(dir, 'reader-no-btn.html');
    writeFileSync(readerNoBtn, readFileSync(READER_HTML, 'utf8').replace(/<button[^>]*id="themeBtn"[^>]*>.*?<\/button>/, ''));
    const r4 = runIo(['--screen', `knowledge-reader=${readerNoBtn}`]);
    assert.equal(r4.code, 1);
    assert.match(r4.out, /MISSING button "Toggle theme" \[feature knowledge\.reader, screen knowledge-reader\]/);
  });
});

test('adding controls passes, while missing screen and vacuous lock fail loudly', () => {
  withTempDir((dir) => {
    const extended = join(dir, 'storefront-extended.html');
    writeFileSync(extended, readFileSync(STOREFRONT_HTML, 'utf8').replace('</header>', '<button type="button">Export JSON</button></header>'));
    const addedRun = runIo(['--screen', `storefront=${extended}`, '--json']);
    assert.equal(addedRun.code, 0);
    const addedJson = JSON.parse(addedRun.out) as { ok: boolean; added: Array<{ role: string; name: string }> };
    assert.equal(addedJson.ok, true);
    assert.deepEqual(addedJson.added, [{ scope: '', role: 'button', name: 'Export JSON' }]);

    const emptyDir = join(dir, 'empty-screens');
    writeFileSync(join(dir, 'empty.html'), '<main></main>');
    const lockRes = runIo(['lock', '--out', join(dir, 'empty-map.json'), '--spec', `blank:blank:Blank screen:${join(dir, 'empty.html')}`]);
    assert.equal(lockRes.code, 0);
    const vacuousRun = runIo(['--map', join(dir, 'empty-map.json'), '--screen', `blank=${join(dir, 'empty.html')}`]);
    assert.equal(vacuousRun.code, 1);
    assert.match(vacuousRun.out, /VACUOUS/);

    const noScreenRun = runIo(['--map', DEFAULT_MAP_PATH, '--screens-dir', emptyDir]);
    assert.equal(noScreenRun.code, 1);
    assert.match(noScreenRun.out, /was not rendered/);
  });
});

test('lock subcommand round-trips HTML to JSON and CLI fails closed on invalid input', () => {
  withTempDir((dir) => {
    const mapOut = join(dir, 'custom-map.json');
    const lockRes = runIo([
      'lock', '--out', mapOut,
      '--spec', `app.store:storefront:Storefront:${STOREFRONT_HTML}`,
      '--spec', `app.reader:knowledge-reader:Reader:${READER_HTML}`,
      '--json',
    ]);
    assert.equal(lockRes.code, 0);
    assert.equal(JSON.parse(lockRes.out).totalControls, 48);
    assert.equal(runIo(['--map', mapOut, '--screen', `storefront=${STOREFRONT_HTML}`, '--screen', `knowledge-reader=${READER_HTML}`]).code, 0);

    const badMap = join(dir, 'bad.json');
    writeFileSync(badMap, JSON.stringify({ version: 2, features: [] }));
    assert.equal(runIo(['--map', badMap]).code, 2);
    assert.equal(runIo(['--bogus']).code, 2);
    assert.equal(runIo(['--screen', 'no-equals-sign']).code, 2);
  });

  const sub = spawnSync(process.execPath, [CLI_PATH, '--json'], { encoding: 'utf8', timeout: 15_000 });
  assert.equal(sub.status, 0, sub.stderr);
  const parsed = JSON.parse(sub.stdout) as { ok: boolean; checkedFeatures: number; lockedControls: number };
  assert.equal(parsed.ok, true);
  assert.equal(parsed.checkedFeatures, 2);
  assert.equal(parsed.lockedControls, 48);
});
