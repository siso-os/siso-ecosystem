import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';

const made: string[] = [];
after(() => { for (const d of made) rmSync(d, { recursive: true, force: true }); });

const COMMAND = join(import.meta.dirname, 'bin/run-ui-laws.ts');

function run(files: Readonly<Record<string, string>>, config?: unknown): { readonly code: number | null; readonly out: string } {
  const root = mkdtempSync(join(tmpdir(), 'ui-laws-'));
  made.push(root);
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  const settings = join(root, 'config.json');
  if (config !== undefined) writeFileSync(settings, JSON.stringify(config));
  const args = config === undefined ? [] : ['--config', settings];
  const r = spawnSync(process.execPath, [COMMAND, '--repo', root, ...args], { encoding: 'utf8' });
  return { code: r.status, out: r.stdout };
}

const CLEAN = { 'src/main.tsx': "import './main.css';\nexport const App = () => <p className=\"note\">hi</p>;\n", 'src/main.css': '.note { margin: 0; }\n' };

test('a clean app passes', () => {
  const r = run(CLEAN);
  assert.equal(r.code, 0, r.out);
});

test('planted faults: a bare fetch and a dead CSS rule fail', () => {
  const r = run({ ...CLEAN, 'src/load.ts': "export const load = () => fetch('/x');\n", 'src/main.css': '.note { margin: 0; }\n.gone { margin: 1px; }\n' });
  assert.equal(r.code, 1);
  assert.match(r.out, /NO_BARE_FETCH/);
  assert.match(r.out, /dead-rule/);
});

test('no source file is NOT MEASURED, never a pass', () => {
  const r = run({ 'notes.md': 'empty' });
  assert.equal(r.code, 2);
  assert.match(r.out, /NOT MEASURED/);
});

test('a folder in the settings that is not there is not measured, not a crash', () => {
  const root = mkdtempSync(join(tmpdir(), 'ui-laws-'));
  made.push(root);
  writeFileSync(join(root, 'ui.json'), JSON.stringify({ roots: ['nowhere'] }));
  const r = spawnSync(process.execPath, [COMMAND, '--repo', root, '--config', join(root, 'ui.json')], { encoding: 'utf8' });
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stdout, /^NOT MEASURED: no folder nowhere/);
});

test('configured alert kinds reject a second error parser on a screen', () => {
  const config = { alerts: { kinds: ['busy'], owners: ['src/parse.ts'] } };
  const guess = 'export const busy = (error: Error) => error.message.includes("busy");';
  const app = { ...CLEAN, 'src/parse.ts': guess };
  assert.equal(run(app, config).code, 0);
  const planted = run({ ...app, 'src/view.tsx': guess }, config);
  assert.equal(planted.code, 1);
  assert.match(planted.out, /src\/view.tsx:1 \[shadow-parser\]/);
  assert.equal(run(app, { alerts: { kinds: [] } }).code, 1);
  assert.equal(run(app, { alerts: {} }).code, 2);
});

test('app entry pages warn until a limit is set and then ratchet independently of nested public sites', () => {
  const page = '<html><head></head></html>';
  const files = { 'index.html': page, 'site/index.html': page };
  const first = run(files);
  assert.equal(first.code, 0, first.out);
  assert.match(first.out, /WARN PROTECT_APP_PAGE: 1/);
  const allow = { PROTECT_APP_PAGE: 1 };
  assert.equal(run(files, { allow }).code, 0);
  assert.equal(run(files, { allow: { PROTECT_APP_PAGE: 0 } }).code, 1);
  const apps = run({ 'one/index.html': page, 'two/index.html': page }, { roots: ['one/', 'two'], allow });
  assert.equal(apps.code, 1);
  assert.match(apps.out, /FAIL PROTECT_APP_PAGE: 2/);
});
