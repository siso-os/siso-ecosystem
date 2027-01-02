import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { isRecord, parseJson } from '../../../contract/contract.api.ts';
import type { Browser } from '../../../ui-verify/index.ts';
import { runScreenMapCli } from './siso-screen-map.ts';

const EXAMPLE = join(import.meta.dirname, '..', 'example');
const CLI_PATH = join(import.meta.dirname, 'siso-screen-map.ts');

function run(argv: readonly string[], openBrowser?: () => Promise<Browser>): Promise<{ code: number; out: string; err: string }> {
  let out = '', err = '';
  return runScreenMapCli(argv, {
    out: (s) => { out += s; },
    err: (s) => { err += s; },
    ...(openBrowser !== undefined ? { openBrowser } : {}),
  }).then((code) => ({ code, out, err }));
}

function fakeBrowser(words: readonly string[], onClose?: () => void): Browser {
  return {
    newPage: () => Promise.resolve({
      guard: () => Promise.resolve(),
      open: () => Promise.resolve(null),
      wait: () => Promise.resolve(),
      read: (expr: string) => Promise.resolve(
        expr.includes('readyState')
          ? true
          : { width: 390, height: 844, words: words.map((text, i) => ({ text, x: 10, y: 10 + i * 30, w: 80, h: 20 })), popups: [] },
      ),
      close: () => Promise.resolve(),
    }),
    close: () => { onClose?.(); return Promise.resolve(); },
  };
}

test('siso screen-map gaps passes on the example app and ignores .git and non-source files', async (t) => {
  const ok = await run(['gaps', '--map', join(EXAMPLE, 'map.json'), '--dir', join(EXAMPLE, 'app'), '--json']);
  assert.equal(ok.code, 0, ok.err);
  const okBody = parseJson(ok.out);
  assert.ok(isRecord(okBody) && okBody['ok'] === true);

  const dir = mkdtempSync(join(tmpdir(), 'screen-map-cli-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, '.git'));
  writeFileSync(join(dir, '.git', 'ignored.html'), '<dialog open>ignored</dialog>\n');
  writeFileSync(join(dir, 'notes.txt'), '<dialog open>ignored</dialog>\n');
  writeFileSync(join(dir, 'index.html'), '<dialog open>hi</dialog>\n');
  const bad = await run(['gaps', '--map', join(EXAMPLE, 'map.json'), '--dir', dir]);
  assert.equal(bad.code, 1);
  assert.equal(bad.out.trim().split('\n').length, 3, bad.out);
  assert.ok(!bad.out.includes('ignored.html') && !bad.out.includes('notes.txt'), bad.out);
  assert.match(bad.out, /GAP not-on-the-map popup:index\.html:/);
});

test('siso screen-map walk checks screens via browser, honours --only/--known, closes browser, and checks args', async (t) => {
  const help = await run(['--help']);
  assert.equal(help.code, 0);
  const helpLines = help.out.trim().split('\n');
  assert.equal(helpLines.length, 2);
  assert.match(helpLines[0] ?? '', /usage: siso screen-map gaps/);
  assert.match(helpLines[1] ?? '', /siso screen-map walk/);
  assert.equal((await run([])).code, 2);
  assert.equal((await run(['gaps', '--map', join(EXAMPLE, 'map.json')])).code, 2);
  const unknownFlag = await run(['gaps', '--bogus']);
  assert.equal(unknownFlag.code, 2);
  assert.match(unknownFlag.err, /siso screen-map:/);

  let closed = 0;
  const ok = await run(
    ['walk', '--map', join(EXAMPLE, 'map.json'), '--url', 'http://127.0.0.1:4123', '--only', 'home', '--json'],
    () => Promise.resolve(fakeBrowser(['Hello'], () => { closed++; })),
  );
  assert.equal(ok.code, 0, ok.err);
  assert.equal(closed, 1);
  const body = parseJson(ok.out);
  assert.ok(isRecord(body) && body['ok'] === true && Array.isArray(body['screens']) && body['screens'].length === 1);

  const okText = await run(
    ['walk', '--map', join(EXAMPLE, 'map.json'), '--url', 'http://127.0.0.1:4123', '--only', 'home'],
    () => Promise.resolve(fakeBrowser(['Hello'])),
  );
  assert.equal(okText.code, 0, okText.err);
  assert.match(okText.out, /^clean home /m);
  assert.match(okText.out, /PASS: 1 screen\(s\)/);

  const blank = await run(
    ['walk', '--map', join(EXAMPLE, 'map.json'), '--url', 'http://127.0.0.1:4123', '--only', 'home'],
    () => Promise.resolve(fakeBrowser([])),
  );
  assert.equal(blank.code, 1);
  assert.match(blank.out, /blank:/);
  assert.match(blank.out, /FAIL: 1 screen\(s\)/);

  const dir = mkdtempSync(join(tmpdir(), 'screen-map-known-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const writeKnown = (name: string, val: unknown): string => {
    const p = join(dir, name);
    writeFileSync(p, JSON.stringify(val));
    return p;
  };
  const validKnown = writeKnown('ok.json', [{ screen: 'home', kind: 'blank', why: 'being redrawn' }]);
  const knownRes = await run(
    ['walk', '--map', join(EXAMPLE, 'map.json'), '--url', 'http://127.0.0.1:4123', '--only', 'home', '--known', validKnown],
    () => Promise.resolve(fakeBrowser([])),
  );
  assert.equal(knownRes.code, 0, knownRes.err);

  for (const [name, bad] of [
    ['obj.json', {}],
    ['bad-screen.json', [{ screen: 1, kind: 'blank', why: 'x' }]],
    ['bad-kind-type.json', [{ screen: 'home', kind: 1, why: 'x' }]],
    ['bad-kind.json', [{ screen: 'home', kind: 'invalid', why: 'x' }]],
  ] as const) {
    assert.equal(
      (await run(['walk', '--map', join(EXAMPLE, 'map.json'), '--url', 'http://127.0.0.1:4123', '--known', writeKnown(name, bad)])).code,
      2,
      name,
    );
  }

  let closedOnErr = 0;
  const blocked = await run(
    ['walk', '--map', join(EXAMPLE, 'map.json'), '--url', 'https://shop.example'],
    () => Promise.resolve(fakeBrowser(['Hello'], () => { closedOnErr++; })),
  );
  assert.equal(blocked.code, 2);
  assert.equal(closedOnErr, 1);
  assert.match(blocked.err, /screen-map:/);
});

test('siso-screen-map entrypoint runs as a script', () => {
  const res = spawnSync(process.execPath, [CLI_PATH, '--help'], { encoding: 'utf8', timeout: 10_000 });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /usage: siso screen-map gaps/);
});
