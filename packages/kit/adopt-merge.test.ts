// Upgrading a graft where the client changed it too: real repos, `git show` and `git merge-file`.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import test, { type TestContext } from 'node:test';
import { addGraftModule, GRAFT_LOCK, offerGraftEdits, upgradeGraftModules } from './adopt.ts';

/** An upstream with one module and its history, and a client that copied it at the first version. */
function upstreamAndClient(t: TestContext): { up: string; client: string; commit: (version: string, source: string) => void; mine: string; test: string } {
  const [up, client] = [mkdtempSync(join(tmpdir(), 'adopt-up-')), mkdtempSync(join(tmpdir(), 'adopt-client-'))];
  t.after(() => { rmSync(up, { recursive: true, force: true }); rmSync(client, { recursive: true, force: true }); });
  const git = (...args: string[]): void => {
    const as = ['-c', 'user.name=t', '-c', 'user.email=t@localhost.invalid', '-c', 'commit.gpgsign=false'];
    const r = spawnSync('git', ['-C', up, ...as, ...args], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  };
  mkdirSync(join(up, 'packages/scar-promote/vaccines'), { recursive: true });
  writeFileSync(join(up, 'packages/scar-promote/vaccines/vaccine.test.ts'), "import './vaccine.ts';\n");
  const commit = (version: string, source: string): void => {
    writeFileSync(join(up, 'package.json'), JSON.stringify({ version }));
    writeFileSync(join(up, 'packages/scar-promote/vaccines/vaccine.ts'), source);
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
  assert.deepEqual(offerGraftEdits(client, up), { offered: ['packages/scar-promote/vaccines/vaccine.ts'], conflicts: [] });
  const both = V1.replace('first = 1', 'first = 2').replace('last = 1', 'last = 3');
  assert.equal(readFileSync(join(up, 'packages/scar-promote/vaccines/vaccine.ts'), 'utf8'), both, 'the brand line is untouched');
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

test('an upstream that sits inside a bigger repo is recorded at the commit of that repo', (t) => {
  const outer = mkdtempSync(join(tmpdir(), 'adopt-outer-')), client = mkdtempSync(join(tmpdir(), 'adopt-client-')), up = join(outer, 'kit');
  t.after(() => { rmSync(outer, { recursive: true, force: true }); rmSync(client, { recursive: true, force: true }); });
  mkdirSync(join(up, 'packages/scar-promote/vaccines'), { recursive: true });
  writeFileSync(join(up, 'package.json'), '{"version":"1.0.0"}');
  writeFileSync(join(up, 'packages/scar-promote/vaccines/vaccine.test.ts'), "import './vaccine.ts';\n");
  writeFileSync(join(up, 'packages/scar-promote/vaccines/vaccine.ts'), V1);
  const as = ['-c', 'user.name=t', '-c', 'user.email=t@localhost.invalid', '-c', 'commit.gpgsign=false'];
  const git = (...args: string[]): string => {
    const r = spawnSync('git', ['-C', outer, ...as, ...args], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  git('init', '-q'); git('add', '-A'); git('commit', '-qm', 'all');
  addGraftModule('vaccines', client, up);
  assert.ok(readFileSync(join(client, GRAFT_LOCK), 'utf8').includes(`"ref": "${git('rev-parse', 'HEAD')}"`));
});
