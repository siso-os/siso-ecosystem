// guard.sh and the compiled guard: which answers it takes from it, and what it does with every other one. The programs here are
// stand-ins; crates/siso-command-guard/tests/parity.test.ts holds the real one to the rules.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { makeTmp } from '../../test-support/support.ts';

function setup(t: TestContext) {
  const dir = makeTmp(t, 'native-guard'), hooks = join(dir, '.agents/hooks'), cache = join(dir, 'cache');
  mkdirSync(hooks, { recursive: true });
  mkdirSync(cache);
  for (const f of ['guard.sh', 'bash-guard.sh', 'worktree-guard.sh']) copyFileSync(join(import.meta.dirname, f), join(hooks, f));
  // The rules: they say that they ran, on what, and block a call that holds "stop".
  writeFileSync(join(hooks, 'command-guard.ts'), `import { readFileSync } from 'node:fs';
const text = readFileSync(0, 'utf8');
process.stderr.write(\`rules \${process.argv[2]} \${text}\`);
process.exitCode = text.includes('stop') ? 2 : 0;\n`);
  const program = (path: string, body: string): string => { writeFileSync(path, `#!/bin/sh\n${body}\n`, { mode: 0o700 }); return path; };
  const ask = (input: string, env: NodeJS.ProcessEnv = {}, entry = 'bash-guard') => {
    const r = spawnSync('sh', [join(hooks, `${entry}.sh`)], { input, encoding: 'utf8',
      env: { PATH: process.env['PATH'], HOME: dir, SISO_NODE: process.execPath, SISO_NATIVE_BIN_DIR: cache, ...env } });
    return [r.status, r.stderr] as const;
  };
  return { dir, hooks, cache, program, ask };
}

test('guard.sh takes a plain yes or no from the compiled guard, and asks the rules about a doubt', (t) => {
  const { dir, cache, program, ask } = setup(t);
  assert.deepEqual(ask('{"a":1}'), [0, 'rules bash-guard {"a":1}'], 'without one the rules judge');
  const seen = join(dir, 'seen');
  const at = program(join(cache, 'siso-command-guard-any-host'), `cat >/dev/null; echo "$@" > ${seen}; printf allow`);
  assert.deepEqual(ask('stop'), [0, '']);
  assert.equal(readFileSync(seen, 'utf8'), `bash-guard ${join(dir, '.agents/hooks')} ${join(dir, '.agents/hooks')}\n`);
  assert.deepEqual(ask('stop', {}, 'worktree-guard'), [2, 'rules worktree-guard stop'], 'an entry it does not answer');
  assert.deepEqual(ask('stop', { SISO_NATIVE_OFF: '1' }), [2, 'rules bash-guard stop']);
  program(at, 'cat >/dev/null; echo no >&2; exit 2');
  assert.deepEqual(ask('x'), [2, 'no\n']);
  program(at, 'cat; exit 3');
  const call = '{"command":"printf \'%s\\n\' \\"$x\\" \\\\ 100% é"}';
  assert.deepEqual(ask(call), [0, `rules bash-guard ${call}`], 'the call reaches the rules as it was');
  assert.deepEqual(ask('stop'), [2, 'rules bash-guard stop']);
  const hydrated = join(dir, 'hydrated');
  mkdirSync(hydrated);
  program(join(hydrated, 'siso-command-guard-any-host'), 'cat >/dev/null; printf allow');
  assert.deepEqual(ask('stop', { SISO_ECOSYSTEM_NATIVE_DIR: hydrated }), [0, ''], "Bedrock's own folder is before the older variable's");
  const named = program(join(dir, 'named'), 'cat >/dev/null; printf allow');
  assert.deepEqual(ask('stop', { SISO_COMMAND_GUARD_BIN: named, SISO_NATIVE_OFF: '1' }), [0, ''], 'a named one is used whatever else is set');
});

test('a compiled guard that is broken never lets a call through', (t) => {
  const { dir, cache, program, ask } = setup(t);
  const at = join(cache, 'siso-command-guard-any-host');
  for (const body of ['cat >/dev/null; exit 0', 'cat >/dev/null; echo yes', 'cat >/dev/null; exit 1', 'kill -9 $$', 'cat >/dev/null; printf allow; exit 1']) {
    program(at, body);
    const [status, stderr] = ask('x');
    assert.equal(status, 2, body);
    assert.match(stderr, /BLOCKED \(bash-guard\): .*siso-command-guard-any-host exited \d+; the guard fails closed\.\nFix: delete it/);
  }
  writeFileSync(at, Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0, 0, 0, 0]));
  // The shell adds its own line about a program it cannot start.
  const judged = (env: NodeJS.ProcessEnv, why: string): void => {
    const [status, stderr] = ask('stop', env);
    assert.equal(status, 2, why);
    assert.match(stderr, /rules bash-guard stop$/, why);
  };
  judged({}, 'built for another machine');
  chmodSync(at, 0o600);
  judged({}, 'not a program');
  judged({ SISO_COMMAND_GUARD_BIN: join(dir, 'absent') }, 'named and not there');
});

test('with a released guard installed, the compiled one must know its rules too', (t) => {
  const { dir, hooks, cache, program, ask } = setup(t);
  const installed = join(dir, '.local/share/siso-bedrock/guard');
  mkdirSync(installed, { recursive: true });
  program(join(installed, 'node'), 'cat >/dev/null; echo released >&2; exit 2');
  const seen = join(dir, 'seen');
  program(join(cache, 'siso-command-guard-any-host'), `echo "$@" > ${seen}; cat; exit 3`);
  assert.deepEqual(ask('x', { SISO_NODE: '' }), [2, 'released\n']);
  assert.equal(readFileSync(seen, 'utf8'), `bash-guard ${hooks} ${installed}\n`);
});
