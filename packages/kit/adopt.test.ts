// Tests for Brownfield Adoption Kit (`siso adopt --scan | --add | --upgrade`) + white-label compliance.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { isRecord, parseJson } from '../contract/contract.api.ts';
import { addGraftModule, GRAFT_LOCK, GRAFTABLE_MODULES, scanBrownfieldRepo, upgradeGraftModules } from './adopt.ts';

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
  assert.match(rep.recommended.find((r) => r.id === 'business-core')?.reason ?? '', /1 decimal money value\(s\) and 1 inline role check/);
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

function lockedFiles(dir: string, id: string): Readonly<Record<string, unknown>> {
  const lock = parseJson(readFileSync(join(dir, GRAFT_LOCK), 'utf8'));
  const mod = isRecord(lock) && isRecord(lock['modules']) ? lock['modules'][id] : undefined;
  return isRecord(mod) && isRecord(mod['files']) ? mod['files'] : {};
}

/** Run a printed `ciHook` the way a client's CI would: a shell in the client repo, with no trace of the outer test run. */
function runHook(dir: string, ciHook: string): { readonly status: number | null; readonly ran: number; readonly passed: number; readonly out: string } {
  const { NODE_TEST_CONTEXT: _outer, ...env } = process.env;
  const run = spawnSync('sh', ['-c', ciHook], { cwd: dir, env, encoding: 'utf8' });
  const count = (what: string): number => Number(new RegExp(`^\\S+ ${what} (\\d+)$`, 'm').exec(run.stdout)?.[1] ?? 0);
  return { status: run.status, ran: count('tests'), passed: count('pass'), out: run.stdout + run.stderr };
}

for (const spec of GRAFTABLE_MODULES) {
  test(`grafted ${spec.id} runs its own tests in the client repo, and is red once they are gone`, (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'adopt-hook-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const { filesWritten, ciHook } = addGraftModule(spec.id, dir);
    assert.deepEqual(Object.keys(lockedFiles(dir, spec.id)), filesWritten, 'the lock must hold a hash for every file it wrote');
    for (const rel of filesWritten) assert.doesNotMatch(readFileSync(join(dir, rel), 'utf8'), /\bsiso\b/i, `${rel} must be white-label clean`);
    const hook = runHook(dir, ciHook);
    assert.equal(hook.status, 0, hook.out);
    assert.ok(hook.ran > 0, `ciHook ran no tests: ${hook.out}`);
    assert.equal(hook.passed, hook.ran, hook.out);
    for (const rel of filesWritten.filter((f) => f.endsWith('.test.ts'))) rmSync(join(dir, rel));
    assert.notEqual(runHook(dir, ciHook).status, 0, 'a deleted test file must turn the hook red');
  });
}

test('business-core lands with the app code, not the tooling', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'adopt-where-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.deepEqual(addGraftModule('business-core', dir).filesWritten,
    ['packages/business-core/horizontal-physics.ts', 'packages/business-core/horizontal-physics.test.ts']);
  // The same bytes already there are not a clash, even with the lock gone.
  rmSync(join(dir, GRAFT_LOCK));
  assert.equal(addGraftModule('business-core', dir).filesWritten.length, 2);
});

test("adopt never overwrites a file the client wrote at a graft's path, on --add or --upgrade", (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'adopt-own-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const own = join(dir, 'ops/graft/vaccines/vaccine.test.ts');
  mkdirSync(join(own, '..'), { recursive: true });
  writeFileSync(own, '// the client wrote this\n');
  assert.throws(() => addGraftModule('vaccines', dir), /Refusing to overwrite .*vaccine\.test\.ts: already there/);
  assert.equal(existsSync(join(dir, GRAFT_LOCK)), false, 'a refused graft writes nothing');

  // A graft taken before tests shipped: its lock has no entry for the test file the client has since written.
  addGraftModule('vaccines', dir, undefined, { force: true });
  const lockPath = join(dir, GRAFT_LOCK);
  writeFileSync(lockPath, readFileSync(lockPath, 'utf8').replace(/,\s*"ops\/graft\/vaccines\/vaccine\.test\.ts": "[0-9a-f]+"/, ''));
  writeFileSync(own, '// the client wrote this\n');
  const up = upgradeGraftModules(dir);
  assert.deepEqual(up.conflicts.map((c) => c.path), ['ops/graft/vaccines/vaccine.test.ts']);
  assert.equal(readFileSync(own, 'utf8'), '// the client wrote this\n');
});
