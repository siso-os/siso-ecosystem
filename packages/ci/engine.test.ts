import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { LocalEngine, runCommand } from './engine.ts';
import type { CiAdapter } from './engine.api.ts';
import { connectLocal, listenLocal, success } from './local-server.ts';

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'ci-engine-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { stdio: 'pipe' });
  const put = (v: string) => writeFileSync(join(root, 'example.ts'), v);
  git('init', '-q', '-b', 'main');
  put('original');
  git('add', 'example.ts');
  git('-c', 'user.name=fixture', '-c', 'user.email=test@localhost.invalid', 'commit', '-qm', 'base');
  let builds = 0;
  const adapter: CiAdapter = {
    createPlanner() {
      builds++;
      return {
        graph: () => ({ files: ['example.ts'], tests: ['one.test.ts', 'two.test.ts'], edges: [['one.test.ts', 'example.ts']] }),
        plan: files => ({ mode: 'affected', tests: files.length ? ['one.test.ts'] : [], shadow: ['two.test.ts'], reasons: [] }),
      };
    },
    command: () => ({ args: ['-e', 'process.exit(0)'] }),
  };
  return { root, put, adapter, builds: () => builds };
}

const pass = { code: 0, ms: 1, timedOut: false };
function barrier() {
  let open: () => void = () => { throw new Error('missing barrier'); };
  const wait = new Promise<void>(resolve => { open = () => { resolve(); }; });
  return { open, wait };
}

test('stable graph across plans, invalidate on same-size saves, additions and deletions', async t => {
  const f = fixture(t);
  const engine = new LocalEngine(f.root, 'HEAD', f.adapter);
  const plan = await engine.request('plan');
  assert.equal(plan.executed, false);
  assert.equal(plan.status, 'planned');
  assert.equal((await engine.request('graph')).graphHit, true);
  assert.equal((await engine.request('focus')).status, 'empty');
  assert.equal(f.builds(), 1);
  f.put('changed1');
  const a = await engine.request('plan');
  f.put('changed2');
  const b = await engine.request('plan');
  assert.notEqual(a.key, b.key);
  assert.equal(b.graphHit, false);
  writeFileSync(join(f.root, 'new.ts'), 'hello');
  assert.deepEqual((await engine.request('plan')).changed, ['example.ts', 'new.ts']);
  rmSync(join(f.root, 'example.ts'));
  assert.equal((await engine.request('plan')).selection?.mode, 'full');
  await assert.rejects(engine.request('pr'), /clean/);
  await assert.rejects(new LocalEngine(f.root, 'unknown-ref', f.adapter).request('plan'));
});

test('one active run, identical requests share it and only the latest queued edit executes', async t => {
  const f = fixture(t);
  const gate = barrier();
  let runs = 0;
  const engine = new LocalEngine(f.root, 'HEAD', f.adapter, async () => { runs++; await gate.wait; return pass; });
  f.put('a');
  const first = engine.request('focus');
  const same = engine.request('focus');
  f.put('b');
  const old = engine.request('focus');
  f.put('c');
  const fresh = engine.request('focus');
  assert.equal((await old).status, 'superseded');
  gate.open();
  assert.equal((await first).status, 'stale');
  assert.equal((await same).shared, true);
  assert.equal((await same).workMs, 0);
  assert.equal((await first).workMs, pass.ms);
  assert.equal((await same).wallMs, (await same).queueMs);
  assert.equal((await same).runId, (await first).runId);
  assert.notEqual((await fresh).runId, (await first).runId);
  assert.ok((await fresh).queueMs >= 0);
  assert.ok((await fresh).prepareMs >= 0);
  assert.equal((await same).status, 'stale');
  assert.equal((await fresh).status, 'passed');
  assert.equal(runs, 2);
  assert.equal((await engine.request('focus')).executed, true);
  assert.equal(runs, 3, 'finished verdicts are never silently reused by the scheduler');
});

test('socket returns fixed-mode evidence, propagates failure and removes private directory', async t => {
  const f = fixture(t);
  const engine = new LocalEngine(f.root, 'HEAD', f.adapter, async () => ({ ...pass, code: 9 }));
  const service = await listenLocal(engine, 'audit');
  try {
    const result = await connectLocal(service.path);
    assert.equal(success(result), false);
    assert.equal(Reflect.get(Object(result), 'status'), 'failed');
    assert.equal(success({ schema: 'siso.ci-local/1', status: 'passed', mode: 'pr', executed: false }), false);
  } finally { await service.close(); }
  assert.equal(existsSync(dirname(service.path)), false);
});

test('real child failures and deadlines are red and plans never execute code', async t => {
  const f = fixture(t);
  const failed = await runCommand({ args: ['-e', 'process.exit(7)'] }, f.root, 5000);
  assert.equal(failed.code, 7);
  assert.equal(failed.timedOut, false);
  const timed = await runCommand({ args: ['-e', 'setInterval(() => {}, 500)'] }, f.root, 100);
  assert.equal(timed.timedOut, true);
  assert.notEqual(timed.code, 0);
  const engine = new LocalEngine(f.root, 'HEAD', f.adapter, async () => assert.fail('plan executed'));
  assert.equal(success(await engine.request('plan')), true);
});

test('staged content hidden by restoring the worktree still invalidates a clean PR', async t => {
  const f = fixture(t);
  const engine = new LocalEngine(f.root, 'HEAD', f.adapter);
  const clean = engine.current();
  f.put('staged');
  execFileSync('git', ['-C', f.root, 'add', 'example.ts']);
  f.put('original');
  const staged = engine.current();
  assert.notEqual(staged.key, clean.key);
  assert.equal(staged.dirty, true);
  assert.deepEqual(staged.files, ['example.ts']);
  await assert.rejects(engine.request('pr'), /clean/);
});

test('a hidden staged addition or a committed symlink cannot narrow the plan', async t => {
  const f = fixture(t);
  const git = (...args: string[]) => execFileSync('git', ['-C', f.root, ...args], { stdio: 'pipe' });
  const path = join(f.root, 'new.ts');
  writeFileSync(path, 'export {};');
  git('add', 'new.ts');
  rmSync(path);
  const engine = new LocalEngine(f.root, 'HEAD', f.adapter);
  const hidden = await engine.request('plan');
  assert.deepEqual(hidden.changed, ['new.ts']);
  assert.equal(hidden.selection?.mode, 'full');
  symlinkSync('example.ts', path);
  git('add', 'new.ts');
  git('-c', 'user.name=fixture', '-c', 'user.email=test@localhost.invalid', 'commit', '-qm', 'symlink');
  const committed = await new LocalEngine(f.root, 'HEAD^', f.adapter).request('plan');
  assert.deepEqual(committed.changed, ['new.ts']);
  assert.equal(committed.selection?.mode, 'full');
});
