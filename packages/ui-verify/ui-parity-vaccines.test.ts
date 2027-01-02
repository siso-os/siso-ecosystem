import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runVaccineSuite } from '../scar-promote/vaccines/index.ts';
import { runCli as sisoUiCli } from './siso-ui.ts';
import {
  auditMatrixReceiptFile,
  auditRepoUi,
  createCleanUiParityState,
  runStaticUiParityVaccines,
  runUiParityVaccines,
  scanUiParityState,
  UI_PARITY_VACCINES,
} from './ui-parity-vaccines.ts';

test('UI_PARITY_VACCINES registers VAX-UI-01..06, delegates to ui-verify, and passes 6/6 self-tests', () => {
  assert.deepEqual(
    UI_PARITY_VACCINES.map((v) => v.id),
    ['VAX-UI-01', 'VAX-UI-02', 'VAX-UI-03', 'VAX-UI-04', 'VAX-UI-05', 'VAX-UI-06'],
  );

  const clean = createCleanUiParityState();
  const report = runVaccineSuite(UI_PARITY_VACCINES, clean);
  assert.equal(report.schema, 'bedrock.vaccines/1');
  assert.equal(report.total, 6);
  assert.equal(report.selfTestsPassed, 6);
  assert.equal(report.targetPassed, 6);
  assert.equal(report.ok, true, JSON.stringify(report.rows));

  const staticReport = runStaticUiParityVaccines(clean);
  assert.equal(staticReport.total, 4);
  assert.equal(staticReport.ok, true);

  for (const vaccine of UI_PARITY_VACCINES) {
    const broken = runUiParityVaccines(vaccine.brokenFixture);
    assert.equal(broken.selfTestsPassed, 6);
    assert.equal(broken.ok, false, `${vaccine.id} brokenFixture must fail`);
    const row = broken.rows.find((r) => r.id === vaccine.id);
    assert.ok(row !== undefined);
    assert.equal(row.selfTestPassed, true);
    assert.equal(row.targetPassed, false);
    assert.ok(row.detail.length > 5);

    const fixed = runUiParityVaccines(vaccine.fixedFixture);
    assert.equal(fixed.ok, true, `${vaccine.id} fixedFixture must pass: ${JSON.stringify(fixed.rows)}`);
  }
});

test('scanUiParityState, auditRepoUi, and auditMatrixReceiptFile scan real directories and receipts', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'siso-ui-parity-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const clean = createCleanUiParityState();
  mkdirSync(join(dir, 'src/styles'), { recursive: true });
  mkdirSync(join(dir, 'src/flags'), { recursive: true });
  mkdirSync(join(dir, 'fixtures'), { recursive: true });
  mkdirSync(join(dir, '.siso'), { recursive: true });

  writeFileSync(join(dir, 'index.html'), clean.html);
  writeFileSync(join(dir, 'src/styles/app.css'), clean.cssFiles[0]?.content ?? '');
  writeFileSync(join(dir, 'src/flags/shell.ts'), clean.sourceFiles[0]?.content ?? '');
  // Ignored test & fixture files must NOT trigger false positives:
  writeFileSync(join(dir, 'fixtures/bad.ts'), "const x = live.some((h) => host === h || host.endsWith('.' + h));\n");
  writeFileSync(join(dir, 'src/flags/shell.test.ts'), "const y = live.some((h) => host === h || host.endsWith('.' + h));\n");

  const receipt = {
    ...clean.trace,
    controls: [
      { selector: 'button.primary', role: 'primary-button', backgroundColor: 'rgb(37, 99, 235)', borderRadius: '8px', paddingLeft: '16px', borderWidth: '0px' },
      { selector: 'input.text', role: 'bordered-input', backgroundColor: 'rgb(255, 255, 255)', borderRadius: '6px', paddingLeft: '10px', borderWidth: '1px' },
    ],
    layout: [
      {
        viewport: 'mobile', route: '/app', clientWidth: 390, scrollWidth: 390,
        elements: [{ selector: '.panel', left: 0, right: 390 }],
        tapTargets: [{ selector: 'button.primary', width: 48, height: 44 }],
      },
    ],
  };
  const receiptPath = join(dir, '.siso', 'ui-matrix-trace.json');
  writeFileSync(receiptPath, JSON.stringify(receipt));

  const scanned = scanUiParityState(dir, { requireEmbeddedHost: true });
  assert.equal(scanned.htmlFiles?.length, 1);
  assert.equal(scanned.cssFiles.length, 1);
  assert.equal(scanned.sourceFiles.length, 1);
  assert.equal(scanned.trace.checkpoints.length, 4);
  assert.equal(runUiParityVaccines(scanned).ok, true);

  const cleanAudit = auditRepoUi(dir, { tracePath: receiptPath, requireEmbeddedHost: true });
  assert.equal(cleanAudit.ok, true, JSON.stringify(cleanAudit));

  const cleanMatrix = auditMatrixReceiptFile(receiptPath, true);
  assert.equal(cleanMatrix.ok, true);
  assert.equal(cleanMatrix.controls?.length, 0);
  assert.equal(cleanMatrix.layout?.length, 0);

  // Plant a broken control + mobile overflow + body-stylesheet regression and verify fail-closed!
  writeFileSync(join(dir, 'index.html'), '<html><head></head><body><link rel="stylesheet" href="/a.css"></body></html>');
  const badReceipt = join(dir, 'bad-trace.json');
  writeFileSync(badReceipt, JSON.stringify({
    ...clean.trace,
    controls: [{
      selector: 'button.primary', role: 'primary-button',
      backgroundColor: 'rgba(0, 0, 0, 0)', borderRadius: '0px', paddingLeft: '0px', borderWidth: '0px',
    }],
    layout: [{ viewport: 'mobile', route: '/app', clientWidth: 390, scrollWidth: 450, tapTargets: [{ selector: 'button.sm', width: 24, height: 24 }] }],
  }));
  const badMatrix = auditMatrixReceiptFile(badReceipt, true);
  assert.equal(badMatrix.ok, false);
  assert.equal(badMatrix.controls?.length, 1);
  assert.equal(badMatrix.layout?.length, 2);

  const badAudit = auditRepoUi(dir, { tracePath: badReceipt, requireEmbeddedHost: true });
  assert.equal(badAudit.ok, false);
  assert.ok(badAudit.layerViolations.length > 0);
  assert.equal(badAudit.controlViolations.length, 1);
  assert.equal(badAudit.layoutFailures.length, 2);
});

test('siso-ui CLI audit & matrix verbs exit 0 on clean repos/receipts, 1 on violations, and 2 on bad usage', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'siso-ui-cli-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const clean = createCleanUiParityState();
  writeFileSync(join(dir, 'index.html'), clean.html);
  const tracePath = join(dir, 'trace.json');
  writeFileSync(tracePath, JSON.stringify(clean.trace));

  const runCapture = async (argv: readonly string[]): Promise<{ code: number; out: string; err: string }> => {
    let out = '';
    let err = '';
    const code = await sisoUiCli(argv, {
      out: (s) => { out += s; },
      err: (s) => { err += s; },
      makeDriver: async () => { throw new Error('no browser needed for audit/matrix'); },
      fetch: async () => { throw new Error('no fetch needed'); },
    });
    return { code, out, err };
  };

  const okAudit = await runCapture(['audit', '--repo', dir, '--trace', tracePath, '--require-embedded']);
  assert.equal(okAudit.code, 0, okAudit.out);
  assert.equal((JSON.parse(okAudit.out) as { ok: boolean }).ok, true);

  const okMatrix = await runCapture(['matrix', '--trace', tracePath, '--require-embedded']);
  assert.equal(okMatrix.code, 0, okMatrix.out);
  assert.equal((JSON.parse(okMatrix.out) as { ok: boolean }).ok, true);

  const missingTrace = await runCapture(['matrix']);
  assert.equal(missingTrace.code, 2);
  assert.match(missingTrace.err, /--trace/);

  // Plant a host-flag bug and verify exit 1!
  writeFileSync(join(dir, 'flag.ts'), [
    "const LIVE_HOSTS = new Set(['prod.example.com']);",
    'const ON_LIVE = true;',
    'export const f = () => ON_LIVE && LIVE_HOSTS.has(window.location.hostname);',
  ].join('\n'));
  const badAudit = await runCapture(['audit', '--repo', dir]);
  assert.equal(badAudit.code, 1);
  assert.equal((JSON.parse(badAudit.out) as { ok: boolean }).ok, false);

  const badTracePath = join(dir, 'empty.json');
  writeFileSync(badTracePath, JSON.stringify({ checkpoints: [] }));
  const badMatrix = await runCapture(['matrix', '--trace', badTracePath]);
  assert.equal(badMatrix.code, 1);
});

test('VAX-UI-01 scopes CSS per app root, ignores replays/recordings, supports CSP link anchors, and keeps single-app soundness', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'siso-ui-monorepo-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // App A: multiple @layer reset CSS bundles WITH CSP-safe <link> @layer order anchor (mounted prefix).
  mkdirSync(join(dir, 'screens/apps/app-a/shared'), { recursive: true });
  writeFileSync(join(dir, 'screens/apps/app-a/index.html'), [
    '<!doctype html><html><head>',
    '<link rel="stylesheet" href="/ui/shared/layers.css">',
    '<link rel="stylesheet" href="/ui/shared/reset.css">',
    '</head><body><main id="app"></main></body></html>',
  ].join('\n'));
  writeFileSync(join(dir, 'screens/apps/app-a/shared/layers.css'), '@layer reset, base, kit, app, utilities, overrides;\n');
  writeFileSync(join(dir, 'screens/apps/app-a/shared/reset.css'), '@layer reset { button { all: unset; } }\n');

  // App B: plain CSS with no @layer reset and no inline <style> (strict style-src 'self' CSP).
  mkdirSync(join(dir, 'apps/app-b/shared'), { recursive: true });
  mkdirSync(join(dir, 'apps/app-b/pages'), { recursive: true });
  writeFileSync(join(dir, 'apps/app-b/pages/index.html'), [
    '<!doctype html><html><head>',
    '<link rel="stylesheet" href="/ui/shared/styles.css">',
    '</head><body><main id="b"></main></body></html>',
  ].join('\n'));
  writeFileSync(join(dir, 'apps/app-b/shared/styles.css'), 'body { margin: 0; font-family: sans-serif; }\n');

  // Recorded third-party HTML replays/recordings/fixtures/dist MUST be ignored.
  mkdirSync(join(dir, 'packages/adapter/replays/nights'), { recursive: true });
  mkdirSync(join(dir, 'pillars/site/recordings/pages'), { recursive: true });
  mkdirSync(join(dir, 'apps/app-b/dist'), { recursive: true });
  writeFileSync(join(dir, 'packages/adapter/replays/nights/recorded.html'), '<html><head></head><body><link rel="stylesheet" href="/ext.css"></body></html>');
  writeFileSync(join(dir, 'pillars/site/recordings/pages/page.html'), '<html><head></head><body><link rel="stylesheet" href="/ext2.css"></body></html>');
  writeFileSync(join(dir, 'apps/app-b/dist/index.html'), '<html><head></head><body><link rel="stylesheet" href="/built.css"></body></html>');

  const scannedOk = scanUiParityState(dir);
  assert.equal(scannedOk.htmlFiles?.length, 2);
  const okReport = runStaticUiParityVaccines(scannedOk);
  assert.equal(okReport.ok, true, JSON.stringify(okReport.rows));
  assert.equal(auditRepoUi(dir).ok, true);

  // Removing App A's anchor MUST still fail RED and specifically blame App A (never App B).
  writeFileSync(join(dir, 'screens/apps/app-a/index.html'), [
    '<!doctype html><html><head>',
    '<link rel="stylesheet" href="/ui/shared/reset.css">',
    '</head><body><main id="app"></main></body></html>',
  ].join('\n'));
  const brokenA = runStaticUiParityVaccines(scanUiParityState(dir));
  assert.equal(brokenA.ok, false);
  const vax01 = brokenA.rows.find((r) => r.id === 'VAX-UI-01');
  assert.equal(vax01?.targetPassed, false);
  assert.match(vax01?.detail ?? '', /^screens\/apps\/app-a\/index\.html:/);

  // Flat single-app fixture with multiple @layer reset bundles and no anchor MUST still fail RED.
  const flat = createCleanUiParityState();
  const flatBroken = runStaticUiParityVaccines({
    ...flat,
    html: '<html><head><link rel="stylesheet" href="/app.css"></head><body></body></html>',
    cssFiles: [
      { name: 'app.css', content: '@layer app { .x { color: red; } }' },
      { name: 'reset.css', content: '@layer reset { button { all: unset; } }' },
    ],
  });
  assert.equal(flatBroken.ok, false);
  assert.equal(flatBroken.rows.find((r) => r.id === 'VAX-UI-01')?.targetPassed, false);

  // In-memory state replays/recordings HTML entries are ignored too.
  const memReplays = runStaticUiParityVaccines({
    ...flat,
    htmlFiles: [
      { name: 'apps/app-b/index.html', content: '<html><head><link rel="stylesheet" href="/app.css"></head><body></body></html>' },
      { name: 'replays/sample/recorded.html', content: '<html><head></head><body><link rel="stylesheet" href="/late.css"></body></html>' },
      { name: 'recordings/sample/page.html', content: '<html><head></head><body><link rel="stylesheet" href="/late.css"></body></html>' },
    ],
    cssFiles: [{ name: 'apps/app-b/app.css', content: 'body { color: #111; }' }],
  });
  assert.equal(memReplays.ok, true, JSON.stringify(memReplays.rows));
});
