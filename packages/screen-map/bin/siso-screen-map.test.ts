import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { isRecord, parseJson } from '../../contract/contract.api.ts';
import type { Browser } from '../../ui-verify/index.ts';
import { runScreenMapCli } from './siso-screen-map.ts';

const EXAMPLE = join(import.meta.dirname, '..', 'example');

function run(argv: readonly string[], openBrowser?: () => Promise<Browser>): Promise<{ code: number; out: string; err: string }> {
  let out = '', err = '';
  return runScreenMapCli(argv, {
    out: (s) => { out += s; },
    err: (s) => { err += s; },
    ...(openBrowser !== undefined ? { openBrowser } : {}),
  }).then((code) => ({ code, out, err }));
}

function fakeBrowser(words: readonly string[]): Browser {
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
    close: () => Promise.resolve(),
  };
}

test('siso screen-map gaps passes on the example app and fails when a surface is missing', async (t) => {
  const ok = await run(['gaps', '--map', join(EXAMPLE, 'map.json'), '--dir', join(EXAMPLE, 'app'), '--json']);
  assert.equal(ok.code, 0, ok.err);
  const okBody = parseJson(ok.out);
  assert.ok(isRecord(okBody) && okBody['ok'] === true);

  const dir = mkdtempSync(join(tmpdir(), 'screen-map-cli-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'index.html'), '<dialog open>hi</dialog>\n');
  const bad = await run(['gaps', '--map', join(EXAMPLE, 'map.json'), '--dir', dir]);
  assert.equal(bad.code, 1);
  assert.match(bad.out, /GAP /);
});

test('siso screen-map walk checks screens via browser and refuses invalid args or hosts', async (t) => {
  assert.equal((await run(['--help'])).code, 0);
  assert.equal((await run([])).code, 2);
  assert.equal((await run(['gaps', '--map', join(EXAMPLE, 'map.json')])).code, 2);

  const ok = await run(
    ['walk', '--map', join(EXAMPLE, 'map.json'), '--url', 'http://127.0.0.1:4123', '--only', 'home', '--json'],
    () => Promise.resolve(fakeBrowser(['Hello'])),
  );
  assert.equal(ok.code, 0, ok.err);
  const body = parseJson(ok.out);
  assert.ok(isRecord(body) && body['ok'] === true);

  const blank = await run(
    ['walk', '--map', join(EXAMPLE, 'map.json'), '--url', 'http://127.0.0.1:4123', '--only', 'home'],
    () => Promise.resolve(fakeBrowser([])),
  );
  assert.equal(blank.code, 1);
  assert.match(blank.out, /blank:/);

  const dir = mkdtempSync(join(tmpdir(), 'screen-map-known-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const badKnown = join(dir, 'known.json');
  writeFileSync(badKnown, JSON.stringify([{ screen: 'home', kind: 'invalid', why: 'x' }]));
  assert.equal((await run(['walk', '--map', join(EXAMPLE, 'map.json'), '--url', 'http://127.0.0.1:4123', '--known', badKnown])).code, 2);

  const blocked = await run(
    ['walk', '--map', join(EXAMPLE, 'map.json'), '--url', 'https://shop.example'],
    () => Promise.resolve(fakeBrowser(['Hello'])),
  );
  assert.equal(blocked.code, 2);
  assert.match(blocked.err, /screen-map:/);
});
