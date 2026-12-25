import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { makeTmp, put } from '../../test-support/support.ts';
import { AUDIT, BENIGN, CONFIG_LIVE_HOSTS, ENV_LIVE_HOSTS, EXTENDED, M1 } from '../../test/corpus/hook-probes.ts';
import { AGENT_EXEC, runHook } from './command-guard.ts';

// Independent of the current wiring so dropping or reordering a guard fails the comparison.
const legacy = ['live-and-secret-guard', 'generated-file-guard', 'worktree-guard', 'tamper-guard'];
// Enforcement-plane files: agents edit them like any other file (no human key). docs/receipts/ stays machine-written, so
// generated-file-guard still refuses a hand write there.
const planeFiles = [
  'package.json', 'tsconfig.json', 'packages/lint/oxlint.json', 'packages/gates/bin/siso-gates.ts', 'packages/teeth/enforcement-locks.ts',
  'feature-map.json', 'INVARIANTS.json', 'kit.rules.json', 'gates.local.json', 'RULES.JSON', 'Package.Json', '.git/hooks/pre-commit', '.git/config',
  'proof.features.json', 'packages/formal/release-core/src/main.rt', 'packages/testloop/cache.ts', 'bin/siso-test.ts',
  '.github/CODEOWNERS', 'bin/fixtures/oss-canary-deny.txt',
];
const blocked = [
  ...[...AUDIT, ...M1, ...EXTENDED].filter(p => p.tool === 'Bash').map(p => p.input), 'echo x > docs/receipts/x.json',
  'sleep 2; printenv; echo x > docs/generated/x; git stash; echo x > rules.json', "echo 'unterminated",
];
const allowed = [...BENIGN.filter(p => p.tool === 'Bash').map(p => p.input), 'node scratch/run.mjs', ...planeFiles.map(path => `echo x > ${path}`)];
const commands = [...blocked, ...allowed];
const payload = (command: string, cwd: string) => JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd });

test(`one Bash hook matches all four entries on ${commands.length} commands, malformed payloads and sandbox routes`, t => {
  const repo = makeTmp(t, 'bash');
  const bash = (command: string) => payload(command, repo);
  assert.equal(spawnSync('git', ['init', '-q', '-b', 'main', repo]).status, 0);
  put(repo, {
    'gates.config.json': { liveHosts: CONFIG_LIVE_HOSTS }, 'wait.sh': 'sleep 30\n', 'build.sh': 'npm run build\n',
    '.ssh/config': 'Host live-box\n  HostName prod-vps\nHost dev-box\n  HostName dev.example.test\n',
  });
  const env = { PATH: process.env['PATH'], HOME: repo, CLAUDE_PROJECT_DIR: repo, SISO_LIVE_HOSTS: ENV_LIVE_HOSTS };
  const compare = (input: string, extra: Record<string, string> = {}) => {
    const run = (name: string) => runHook([name], input, { ...env, ...extra });
    const separate = legacy.map(run);
    const stderr = separate.map(r => r.stderr).join('');
    const expected = separate.some(r => r.code !== 0) ? { code: 2, stderr } : separate.at(-1);
    const actual = run('bash-guard');
    assert.deepEqual(actual, expected, input);
    return actual;
  };
  assert.ok(new Set(commands).size >= 200);
  for (const command of blocked) assert.equal(compare(bash(command)).code, 2, command);
  for (const command of allowed) assert.equal(compare(bash(command)).code, 0, command);
  for (const invalid of ['not json', 'null', '{"tool_input":{"command":"git stash"}}', '{"tool_name":"Read","tool_input":{"command":"printenv"}}']) {
    assert.equal(compare(invalid).code, 2);
  }
  assert.equal(compare(bash('echo x > rules.json')).code, 0, 'no key: a plane write passes');
  put(repo, { [AGENT_EXEC]: '' });
  const sandbox = { SISO_AGENT_SANDBOX: '1' };
  for (const command of ['node scratch/run.mjs', 'sleep 5; node x.js', 'npm test', 'git status']) {
    compare(bash(command));
    compare(bash(command), sandbox);
  }
  assert.equal(compare(bash('node scratch/run.mjs'), { PATH: '' }).code, 0, 'without bwrap (macOS) code runs as typed');
  assert.equal(compare(bash('node scratch/run.mjs'), { PATH: '', ...sandbox }).code, 2, 'an opted-in sandbox that cannot run blocks');
});

test('unknown and missing guard names fail closed', () => {
  for (const args of [[], ['unknown']]) {
    const result = runHook(args, '{}', {});
    assert.equal(result.code, 2);
    assert.match(result.stderr, /unknown guard/);
    assert.equal(result.stdout, undefined);
  }
});

test('a throw in the last guard blocks the real Bash entry with the original crash diagnostic', t => {
  const dir = makeTmp(t, 'bash-crash');
  const source = (file: string) => readFileSync(join(import.meta.dirname, file), 'utf8');
  const original = source('command-guard.ts');
  const broken = original.replace("case 'tamper-guard': return tamper(n);", "case 'tamper-guard': throw new Error('probe crash');");
  assert.notEqual(broken, original);
  put(dir, { 'command-guard.ts': broken, 'shell-normalize.ts': source('shell-normalize.ts'), 'guard.sh': source('guard.sh'),
    'bash-guard.sh': source('bash-guard.sh') });
  const run = (...argv: string[]) => {
    const env = { HOME: dir, CLAUDE_PROJECT_DIR: dir, SISO_NODE: process.execPath };
    const args = argv.map((a, k) => (k === 0 ? join(dir, a) : a));
    const { status, stdout, stderr } = spawnSync('sh', args, { cwd: dir, input: payload('git status', dir), encoding: 'utf8', env });
    return { status, stdout, stderr };
  };
  const old = run('guard.sh', 'tamper-guard');
  assert.equal(old.status, 2);
  assert.match(old.stderr, /the guard crashed \(probe crash\)/);
  assert.deepEqual(run('bash-guard.sh'), old);
});

test('a throw in worktree-guard passes with a ledger row; the walls still judge the call', t => {
  const dir = makeTmp(t, 'bash-open');
  const source = (file: string) => readFileSync(join(import.meta.dirname, file), 'utf8');
  const original = source('command-guard.ts');
  const broken = original.replace("case 'worktree-guard': return n ? worktree(n, ctx) : null;",
    "case 'worktree-guard': throw new Error('probe crash');");
  assert.notEqual(broken, original);
  put(dir, { 'command-guard.ts': broken, 'shell-normalize.ts': source('shell-normalize.ts'), 'guard.sh': source('guard.sh'),
    'bash-guard.sh': source('bash-guard.sh') });
  const ledger = join(makeTmp(t, 'bash-open-ledger'), 'ledger.jsonl'); // never inside the guarded repo
  const run = (command: string) => {
    const env = { HOME: dir, CLAUDE_PROJECT_DIR: dir, SISO_NODE: process.execPath, SISO_GUARD_LEDGER: ledger };
    return spawnSync('sh', [join(dir, 'bash-guard.sh')], { cwd: dir, input: payload(command, dir), encoding: 'utf8', env });
  };
  assert.equal(run('git stash').status, 0, 'the work guard threw: the call passes');
  assert.match(readFileSync(ledger, 'utf8'), /"guard":"worktree-guard","rule":"guard-error-open"/);
  const wall = run('git stash; printenv');
  assert.equal(wall.status, 2);
  assert.match(wall.stderr, /BLOCKED \(live-and-secret-guard\)/);
  assert.doesNotMatch(wall.stderr, /worktree-guard/);
});
