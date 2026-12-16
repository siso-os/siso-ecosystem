// Planted-fault + real stock `t3 policy check` tests for @siso/platform/cockpit.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseRoles, renderCockpit, runExitDrill } from './index.ts';

const DIR = dirname(fileURLToPath(import.meta.url));
const ACME_RAW = readFileSync(join(DIR, 'examples', 'acme-roles.json'), 'utf8');

test('cockpit: renders real stock T3 policy (verified by t3 policy check) and passes Exit Drill with 0 agency deps', (t) => {
  const parsed = parseRoles(ACME_RAW);
  if (!parsed.ok) assert.fail(`roles invalid: ${parsed.errors.join('; ')}`);
  const files = renderCockpit(parsed.roles);
  const drill = runExitDrill(files, ACME_RAW);
  assert.equal(drill.pass, true, drill.failures.join('\n'));
  assert.equal(drill.sisoRuntimeDeps, 0);

  if (spawnSync('which', ['t3'], { encoding: 'utf8' }).status === 0) {
    const tmp = mkdtempSync(join(tmpdir(), 'siso-plat-t3-'));
    t.after(() => rmSync(tmp, { recursive: true, force: true }));
    const pol = join(tmp, 't3-policy.json');
    writeFileSync(pol, files['t3-policy.json'] ?? '');
    const chk = spawnSync('t3', ['policy', 'check', pol], { encoding: 'utf8' });
    assert.equal(chk.status, 0, `${chk.stdout}\n${chk.stderr}`);
    assert.match(chk.stdout, /Managed by Acme Trading/);
  }
});

test('cockpit PLANTED FAULTS: rejects float caps, personal names, and agency runtime leaks in Exit Drill', () => {
  const floatCap = parseRoles(ACME_RAW.replace('5000', '50.5'));
  assert.equal(floatCap.ok, false);
  const badSeat = parseRoles(ACME_RAW.replace('seat-o1', 'alice@example.com'));
  assert.equal(badSeat.ok, false);

  const parsed = parseRoles(ACME_RAW);
  if (!parsed.ok) assert.fail(`roles invalid: ${parsed.errors.join('; ')}`);
  const files = renderCockpit(parsed.roles);
  const poisoned = { ...files, 'claude-managed-settings.json': `${files['claude-managed-settings.json']} // https://siso.agency/hook` };
  const drill = runExitDrill(poisoned, ACME_RAW);
  assert.equal(drill.pass, false);
});
