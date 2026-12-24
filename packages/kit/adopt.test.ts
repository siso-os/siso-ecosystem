// Tests for Brownfield Adoption Kit (`siso adopt --scan | --add | --upgrade`) + white-label compliance.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import test, { type TestContext } from 'node:test';
import { isRecord, parseJson } from '../contract/contract.api.ts';
import { addGraftModule, GRAFT_LOCK, GRAFTABLE_MODULES, offerGraftEdits, scanBrownfieldRepo, upgradeGraftModules } from './adopt.ts';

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

test('the reader of the data model lands where the repos that build on it import it from', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'adopt-edg-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.deepEqual(addGraftModule('edg-spec', dir).filesWritten, ['packages/edg/spec.ts', 'packages/edg/spec.test.ts']);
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

/** An upstream with one module and its history, and a client that copied it at the first version. */
function upstreamAndClient(t: TestContext): { up: string; client: string; commit: (version: string, source: string) => void; mine: string; test: string } {
  const [up, client] = [mkdtempSync(join(tmpdir(), 'adopt-up-')), mkdtempSync(join(tmpdir(), 'adopt-client-'))];
  t.after(() => { rmSync(up, { recursive: true, force: true }); rmSync(client, { recursive: true, force: true }); });
  const git = (...args: string[]): void => {
    const as = ['-c', 'user.name=t', '-c', 'user.email=t@localhost.invalid', '-c', 'commit.gpgsign=false'];
    const r = spawnSync('git', ['-C', up, ...as, ...args], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  };
  mkdirSync(join(up, 'packages/vaccines'), { recursive: true });
  writeFileSync(join(up, 'packages/vaccines/vaccine.test.ts'), "import './vaccine.ts';\n");
  const commit = (version: string, source: string): void => {
    writeFileSync(join(up, 'package.json'), JSON.stringify({ version }));
    writeFileSync(join(up, 'packages/vaccines/vaccine.ts'), source);
    git('add', '-A'); git('commit', '-qm', version);
  };
  git('init', '-q');
  commit('1.0.0', V1);
  addGraftModule('vaccines', client, up);
  return { up, client, commit, mine: join(client, 'ops/graft/vaccines/vaccine.ts'), test: join(client, 'ops/graft/vaccines/vaccine.test.ts') };
}
const V1 = '// SISO checks\nexport const first = 1;\n\nexport const middle = 0;\n\nexport const last = 1;\n';

test("an upgrade merges upstream's change with the client's own edit, and says where the copy came from", (t) => {
  const { up, client, commit, mine } = upstreamAndClient(t);
  writeFileSync(mine, readFileSync(mine, 'utf8').replace('last = 1', 'last = 99'));
  commit('1.1.0', V1.replace('first = 1', 'first = 2'));
  assert.deepEqual(upgradeGraftModules(client, up), { upgraded: ['vaccines'], unchanged: [], kept: ['ops/graft/vaccines/vaccine.ts'], conflicts: [] });
  assert.equal(readFileSync(mine, 'utf8'), '// Upstream checks\nexport const first = 2;\n\nexport const middle = 0;\n\nexport const last = 99;\n');
  assert.match(readFileSync(join(client, GRAFT_LOCK), 'utf8'), /"from": \{\s*"version": "1\.1\.0",\s*"ref": "[0-9a-f]{40}"/);
  assert.deepEqual(upgradeGraftModules(client, up).unchanged, ['vaccines'], 'the merged edit still counts as an edit, not as a new version');
});

test('where both changed the same line nothing is touched, unless both versions may be marked for a person', (t) => {
  const { up, client, commit, mine } = upstreamAndClient(t);
  const edited = readFileSync(mine, 'utf8').replace('middle = 0', 'middle = 7');
  writeFileSync(mine, edited);
  commit('2.0.0', V1.replace('middle = 0', 'middle = 8').replace('first = 1', 'first = 2'));
  const lock = readFileSync(join(client, GRAFT_LOCK), 'utf8');
  assert.deepEqual(upgradeGraftModules(client, up).conflicts.map((c) => [c.path, c.reason]),
    [['ops/graft/vaccines/vaccine.ts', 'edited here and changed in 2.0.0 at the same place']]);
  assert.deepEqual([readFileSync(mine, 'utf8'), readFileSync(join(client, GRAFT_LOCK), 'utf8')], [edited, lock]);
  assert.deepEqual(upgradeGraftModules(client, up, { markers: true }).upgraded, ['vaccines']);
  const settle = readFileSync(mine, 'utf8');
  assert.match(settle, /first = 2;[^]*<<<<<<< yours\nexport const middle = 7;\n\|\|\|\|\|\|\| upstream 1\.0\.0\n/);
  assert.match(settle, /=======\nexport const middle = 8;\n>>>>>>> upstream 2\.0\.0/);
});

test("marking conflicts never records a client's own file as a copy", (t) => {
  const { up, client, commit, test: own } = upstreamAndClient(t);
  const lockPath = join(client, GRAFT_LOCK);
  writeFileSync(lockPath, readFileSync(lockPath, 'utf8').replace(/,\s*"ops\/graft\/vaccines\/vaccine\.test\.ts": "[0-9a-f]+"/, ''));
  writeFileSync(own, '// the client wrote this\n');
  commit('1.1.0', V1.replace('first = 1', 'first = 2'));
  const before = readFileSync(lockPath, 'utf8');
  assert.deepEqual(upgradeGraftModules(client, up, { markers: true }).upgraded, []);
  assert.deepEqual([readFileSync(own, 'utf8'), readFileSync(lockPath, 'utf8')], ['// the client wrote this\n', before]);
});

test("a client's fix goes back into the upstream source, without undoing what upstream did since", (t) => {
  const { up, client, commit, mine } = upstreamAndClient(t);
  assert.deepEqual(offerGraftEdits(client, up), { offered: [], conflicts: [] });
  writeFileSync(mine, readFileSync(mine, 'utf8').replace('last = 1', 'last = 3'));
  commit('1.1.0', V1.replace('first = 1', 'first = 2'));
  assert.deepEqual(offerGraftEdits(client, up), { offered: ['packages/vaccines/vaccine.ts'], conflicts: [] });
  const both = V1.replace('first = 1', 'first = 2').replace('last = 1', 'last = 3');
  assert.equal(readFileSync(join(up, 'packages/vaccines/vaccine.ts'), 'utf8'), both, 'the brand line is untouched');
});

test('a file upstream dropped is removed only while it is still the copy, and nothing outside the module goes', (t) => {
  const { up, client } = upstreamAndClient(t);
  const lockPath = join(client, GRAFT_LOCK), dropped = join(client, 'ops/graft/vaccines/old.ts'), beside = join(client, 'ops/graft/vaccines/own.ts');
  const withDropped = (path: string, body: string): void => {
    addGraftModule('vaccines', client, up);
    const hash = createHash('sha256').update(body).digest('hex');
    writeFileSync(lockPath, readFileSync(lockPath, 'utf8').replace('"files": {', `"files": {\n        ${JSON.stringify(path)}: "${hash}",`));
  };
  writeFileSync(beside, '// the client wrote this\n');
  writeFileSync(dropped, 'export {};\n');
  withDropped('ops/graft/vaccines/old.ts', 'export {};\n');
  assert.deepEqual(upgradeGraftModules(client, up).upgraded, ['vaccines']);
  assert.deepEqual([existsSync(dropped), existsSync(beside)], [false, true]);
  assert.doesNotMatch(readFileSync(lockPath, 'utf8'), /old\.ts/);

  writeFileSync(dropped, 'export const edited = 1;\n');
  withDropped('ops/graft/vaccines/old.ts', 'export {};\n');
  for (const opts of [undefined, { markers: true }]) {
    assert.deepEqual(upgradeGraftModules(client, up, opts).conflicts.map((c) => c.reason), ['removed upstream but edited here']);
    assert.equal(readFileSync(dropped, 'utf8'), 'export const edited = 1;\n');
  }
  assert.deepEqual([upgradeGraftModules(client, up, { force: true }).conflicts, existsSync(dropped)], [[], false]);

  // A lock is a file in the client's repo: it must not be able to name a file outside its own module.
  const outside = join(up, 'package.json'), body = readFileSync(outside, 'utf8');
  for (const path of [relative(client, outside), 'README.md']) {
    writeFileSync(join(client, 'README.md'), body);
    withDropped(path, body);
    assert.throws(() => upgradeGraftModules(client, up), /outside/, path);
    assert.deepEqual([existsSync(outside), existsSync(join(client, 'README.md'))], [true, true], path);
  }
});
