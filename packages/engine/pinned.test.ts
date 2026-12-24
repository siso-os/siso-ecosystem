// The pin names the source beside it. Behind it, every machine quietly runs the six slower tools until somebody notices.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { test } from 'node:test';
import { KIT_ROOT } from '../kit/index.ts';
import { PIN_FILE, readPin, sourceHash } from './index.ts';

test('the pinned release is built from this very source', () => {
  const pin = readPin(KIT_ROOT);
  assert.ok(pin, `${PIN_FILE} is missing or not a pin`);
  assert.equal(pin.source, sourceHash(KIT_ROOT), `packages/engine/blood or gitleaks.toml changed and ${PIN_FILE} did not. `
    + 'Push the source, take the three onepass-* files that the one-pass workflow built from it, put them in a GitHub release, '
    + 'then run: node bin/siso-one-pass.ts pin <release> <folder with the three files>');
});

test('`fetch` leaves the pinned engine on this machine and says where', () => {
  const r = spawnSync(process.execPath, ['bin/siso-one-pass.ts', 'fetch'], { cwd: KIT_ROOT, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const bin = /^the engine is here: (.+)\n$/.exec(r.stdout)?.[1] ?? '';
  assert.ok(existsSync(bin), r.stdout);
});
