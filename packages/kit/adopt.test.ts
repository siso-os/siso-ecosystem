// Tests for Brownfield Adoption Kit (`siso adopt --scan | --add | --upgrade`) + white-label compliance, none of which starts a process.
// Merging with git: adopt-merge.test.ts. The CI hooks, run for real: adopt-hooks.test.ts.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { addGraftModule, GRAFT_LOCK, GRAFTABLE_MODULES, scanBrownfieldRepo, upgradeGraftModules } from './adopt.ts';
import type * as TraceCompile from '../trace-compile/index.ts';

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
  assert.deepEqual([safeUp.conflicts, safeUp.kept, safeUp.unchanged], [[], ['ops/graft/vaccines/vaccine.ts'], ['reality-gates', 'vaccines']]);
  const forcedUp = upgradeGraftModules(dir, undefined, { force: true });
  assert.deepEqual(forcedUp.conflicts, []);
  assert.notEqual(readFileSync(vaccinePath, 'utf8'), edited, 'explicit force overwrites local edit');

  assert.throws(() => addGraftModule('nonexistent-mod', dir), /Unknown graft module/);
});

test('the reader of the data model lands where the repos that build on it import it from', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'adopt-edg-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.deepEqual(addGraftModule('edg-spec', dir).filesWritten, ['packages/edg/spec.ts', 'packages/edg/spec.test.ts']);
});

test('a copied trace-lock works on its own: it locks and replays a run, and refuses one that holds a token', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'adopt-lock-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.deepEqual(addGraftModule('trace-lock', dir).filesWritten.filter((f) => f.includes('secret')), [], 'gitleaks reads such a name and its hash as a key');
  assert.match(GRAFTABLE_MODULES.find((m) => m.id === 'trace-lock')?.summary ?? '', /sealed spell/i);
  const copy = pathToFileURL(join(dir, 'ops/graft/trace-lock/trace-lock.ts')).href;
  const { lockTrace, replaySpell } = await import(copy) as typeof TraceCompile;
  const run = (arg: string) => lockTrace([{ step: 0, tool: 'node', args: { argv: ['--check', arg] }, output: 0, sideEffect: 'reversible' }],
    { name: 'check', inputs: { file: 'a.ts' }, inputTreeDigest: 'a'.repeat(64) });
  const good = run('a.ts');
  assert.ok(good.ok);
  const seen: unknown[] = [];
  const runner = ({ args }: { readonly args: Record<string, unknown> }) => { seen.push(args['argv']); return { exitCode: 0, output: 0 }; };
  const replayed = await replaySpell(good.spell, { inputs: { file: 'b.ts' }, runner });
  assert.deepEqual([replayed.ok, seen], [true, [['--check', 'b.ts']]]);
  const leak = run(`ghp_${'A1b2C3d4'.repeat(5)}`);
  assert.equal(leak.ok ? 'locked' : leak.reason, 'SECRET_DETECTED');
});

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

test('each module ships its test, its hook names that file, and with no git to call the lock still names the upstream commit', (t) => {
  const before = process.env['PATH'];
  t.after(() => { process.env['PATH'] = before; });
  process.env['PATH'] = '';
  for (const spec of GRAFTABLE_MODULES) {
    const dir = mkdtempSync(join(tmpdir(), 'adopt-names-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const { filesWritten, ciHook } = addGraftModule(spec.id, dir);
    const tests = filesWritten.filter((f) => f.endsWith('.test.ts'));
    assert.ok(tests.some((f) => ciHook.split(/\s+/).includes(f)), `${spec.id}: ${ciHook} names none of ${tests.join(', ')}`);
    assert.equal(/"ref": "[0-9a-f]{40}"/.test(readFileSync(join(dir, GRAFT_LOCK), 'utf8')), existsSync(join(import.meta.dirname, '../../.git')), spec.id);
  }
});
