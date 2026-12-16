// Tests for Brownfield Adoption Kit (`siso adopt --scan | --add | --upgrade`) + white-label compliance.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { addGraftModule, GRAFT_LOCK, scanBrownfieldRepo, upgradeGraftModules } from './adopt.ts';

test('adopt --scan measures brownfield baseline counts accurately in <1s without modifying repo', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'adopt-scan-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, 'src/legacy.ts'), [
    'const x = input as any;',
    'const price = 19.99;',
    'if (user.role === "admin") setTimeout(fn, 500);',
    'const db = "postgres://postgres:pw@127.0.0.1:5432/app";',
    'export const mail = NO_MAIL;',
  ].join('\n'));

  const rep = scanBrownfieldRepo(dir);
  assert.equal(rep.counts.filesScanned, 1);
  assert.equal(rep.counts.asAny, 1);
  assert.equal(rep.counts.floatMoneyHints, 1);
  assert.equal(rep.counts.roleChecks, 1);
  assert.equal(rep.counts.fixedSleeps, 1);
  assert.equal(rep.counts.pgSuperuserRefs, 1);
  assert.equal(rep.counts.stubSignals, 1);
  assert.ok(rep.recommended.length >= 4);
});

test('adopt --add & --upgrade graft standalone brand-neutral modules cleanly into brownfield repo', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'adopt-graft-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const added = addGraftModule('vaccines', dir);
  assert.equal(added.moduleId, 'vaccines');
  assert.ok(added.filesWritten.length >= 1);
  const lockText = readFileSync(join(dir, GRAFT_LOCK), 'utf8');
  assert.doesNotMatch(lockText, /\bsiso\b/i, 'brand-neutral lockfile passes partner-brand-terms lint');
  for (const rel of added.filesWritten) {
    assert.doesNotMatch(readFileSync(join(dir, rel), 'utf8'), /\bsiso\b/i, `grafted ${rel} must be white-label clean`);
  }

  const addedReality = addGraftModule('reality-gates', dir);
  assert.ok(addedReality.filesWritten.some((f) => f.endsWith('contract-shim.ts')));

  const up = upgradeGraftModules(dir);
  assert.deepEqual(up.unchanged, ['reality-gates', 'vaccines']);
  assert.deepEqual(up.upgraded, []);
  assert.deepEqual(up.conflicts, []);

  // Planted regression (bd-v25-adopt-upgrade-clobber): local edit MUST be preserved, never silently erased as unchanged.
  const vaccinePath = join(dir, 'ops/graft/vaccines/vaccine.ts');
  const edited = `${readFileSync(vaccinePath, 'utf8')}\n// local client customization\n`;
  writeFileSync(vaccinePath, edited);
  const safeUp = upgradeGraftModules(dir);
  assert.equal(readFileSync(vaccinePath, 'utf8'), edited, 'upgrade without force must preserve local edit');
  assert.equal(safeUp.conflicts.length, 1);
  assert.equal(safeUp.conflicts[0]?.moduleId, 'vaccines');
  assert.deepEqual(safeUp.unchanged, ['reality-gates']);
  const forcedUp = upgradeGraftModules(dir, undefined, { force: true });
  assert.deepEqual(forcedUp.conflicts, []);
  assert.notEqual(readFileSync(vaccinePath, 'utf8'), edited, 'explicit force overwrites local edit');

  assert.throws(() => addGraftModule('nonexistent-mod', dir), /Unknown graft module/);
});
