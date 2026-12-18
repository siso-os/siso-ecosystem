// The live-and-secret guard in process (no hook spawn): every configured LIVE host is blocked, the first as much as the
// last, a DEV host passes, and with no host configured nothing is blocked by name. Fast enough to guard mutants.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { AGENT_EXEC, evaluate, loadContext, parsePayload, runHook } from '../.agents/hooks/command-guard.ts';

const repo = mkdtempSync(join(tmpdir(), 'bedrock-command-guard-'));
spawnSync('git', ['init', '-q', '-b', 'main', repo]);
after(() => rmSync(repo, { recursive: true, force: true }));

const blocked = (command: string, hosts: string): boolean => {
  const p = parsePayload(JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd: repo }));
  return evaluate('live-and-secret-guard', p, loadContext(p, { PATH: process.env['PATH'] ?? '/usr/bin:/bin', HOME: repo, CLAUDE_PROJECT_DIR: repo, SISO_LIVE_HOSTS: hosts })) !== null;
};

test('every configured LIVE host is blocked, the first in the list as much as the last', () => {
  assert.ok(blocked('ssh deploy@live-one.example.com uptime', 'live-one.example.com'), 'a single configured host');
  assert.ok(blocked('curl -fsS https://live-one.example.com/health', 'live-one.example.com,live-two.example.com'), 'the first of two');
  assert.ok(blocked('curl -fsS https://live-two.example.com/health', 'live-one.example.com,live-two.example.com'), 'the second of two');
  assert.ok(blocked('ssh deploy@LIVE-ONE.example.com:22 uptime', 'live-one.example.com'), 'case and a port do not hide it');
});

test('a DEV host, a longer host that ends in the LIVE name, and an unconfigured repo pass', () => {
  assert.ok(!blocked('ssh deploy@dev.example.com uptime', 'live-one.example.com'));
  assert.ok(!blocked('curl -fsS https://notlive-one.example.com/health', 'live-one.example.com'));
  assert.ok(!blocked('ssh deploy@live-one.example.com uptime', ''));
});

test('X1: an ssh alias for a LIVE host is blocked whatever the case of the alias or of its HostName', () => {
  mkdirSync(join(repo, '.ssh'), { recursive: true });
  writeFileSync(join(repo, '.ssh', 'config'), 'Host PROD-VPS Live-Box\n  HostName Live-One.Example.com\n  User deploy\nHost dev-box\n  HostName dev.example.com\n');
  try {
    assert.ok(blocked('ssh PROD-VPS uptime', 'live-one.example.com'), 'upper-case alias');
    assert.ok(blocked('ssh Live-Box uptime', 'live-one.example.com'), 'mixed-case alias');
    assert.ok(blocked('ssh prod-vps uptime', 'live-one.example.com'), 'lower-case spelling of the alias');
    assert.ok(!blocked('ssh dev-box uptime', 'live-one.example.com'), 'an alias for a DEV host passes');
  } finally {
    rmSync(join(repo, '.ssh'), { recursive: true, force: true });
  }
});

const fileTool = (guard: 'tamper-guard' | 'live-and-secret-guard', tool: string, input: Record<string, string>, env: Record<string, string> = {}): boolean => {
  const p = parsePayload(JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: tool, tool_input: input, cwd: repo }));
  return evaluate(guard, p, loadContext(p, { PATH: process.env['PATH'] ?? '/usr/bin:/bin', HOME: repo, CLAUDE_PROJECT_DIR: repo, ...env })) !== null;
};

test('agents own the plane: the Edit tool reaches every enforcement file with no human key, like an ordinary file', () => {
  const plane = ['package.json', 'tsconfig.json', 'packages/lint/oxlint.json', 'packages/gates/bin/siso-gates.ts', 'packages/teeth/enforcement-locks.ts', 'feature-map.json',
    'INVARIANTS.json', 'kit.rules.json', 'gates.local.json', 'RULES.JSON', 'Package.Json', '.git/hooks/pre-commit', '.git/config', 'proof.features.json', 'docs/receipts/x.json',
    'packages/formal/live-promotion.qnt', 'packages/testloop/cache.ts', 'bin/siso-test.ts', '.github/CODEOWNERS', 'bin/fixtures/oss-canary-deny.txt'];
  const held = plane.filter((f) => fileTool('tamper-guard', 'Edit', { file_path: join(repo, f) }));
  assert.deepEqual(held, [], 'tamper-guard holds no enforcement path');
  assert.ok(!fileTool('tamper-guard', 'Edit', { file_path: join(repo, 'src', 'app.ts') }));
});

test('P10: Glob and Grep globs that reach .env, .dev.vars, keys or shell history are blocked; source globs pass', () => {
  for (const pattern of ['**/.env*', '.e*', '**/.dev.vars', '*.pem', '{.env,README.md}', '**/.*_history', 'config/credentials.json']) {
    assert.ok(fileTool('live-and-secret-guard', 'Glob', { pattern }), `Glob ${pattern}`);
  }
  assert.ok(fileTool('live-and-secret-guard', 'Grep', { pattern: 'TOKEN', glob: '.env*' }), 'Grep restricted to env files');
  assert.ok(fileTool('live-and-secret-guard', 'Read', { file_path: join(repo, '.dev.vars') }), 'Read .dev.vars');
  assert.ok(fileTool('live-and-secret-guard', 'Read', { file_path: join(repo, '.git', 'siso-cache-key') }), 'P19: Read the gate-cache key');
  for (const pattern of ['src/**/*.ts', '**/*.test.ts', 'docs/*.md', '.env.example', '.agents/**', 'ops/ci/*', '*/proc/*']) {
    assert.ok(!fileTool('live-and-secret-guard', 'Glob', { pattern }), `Glob ${pattern} is fine`);
  }
  for (const pattern of ['.credentials/*', '.ssh/*', '/run/secrets/*']) {
    assert.ok(fileTool('live-and-secret-guard', 'Glob', { pattern }), `secret dir Glob ${pattern} stays blocked`);
  }
});

test('a top-level unquoted Bash glob is judged by what it matches; no match, a quoted copy, a nested script or an unknown cwd judge it as written', () => {
  const put = (f: string, s = ''): void => { mkdirSync(join(repo, f, '..'), { recursive: true }); writeFileSync(join(repo, f), s); };
  for (const f of ['dir/a.txt', 'dir/.env', 'build/o.js', 'src/m.ts', 'x/.keep', '.eslintrc']) put(f);
  try {
    for (const c of ['ls dir/*', 'rm build/*', 'cp src/* x/', 'cat dir/*', 'cd dir && cat *']) assert.ok(!blocked(c, ''), `${c} passes`);
    const asWritten = ['cat *.pem', "find . -name '.e*' -o -name .e* -exec cat {} +", "echo 'cat .e*' | sh", 'cd "$NOWHERE" && cat .e*'];
    for (const c of asWritten) assert.ok(blocked(c, ''), `${c} is judged as written`);
    put('src/deep/tls.key');
    assert.ok(blocked('cat **/*', ''), '** descends to a key');
    put('.env', 'SECRET=1'); put('server.pem');
    for (const c of ['cat .e*', 'cat *.pem', 'cat dir/.e*', 'cat *']) assert.ok(blocked(c, ''), `${c} reaches a secret on disk`);
    for (let i = 0; i <= 10_000; i++) put(`big/f${i}`);
    put('big/.eslintrc');
    assert.ok(blocked('cat big/.e*', ''), 'over 10k entries: judged as written');
    assert.ok(fileTool('live-and-secret-guard', 'Grep', { pattern: 'TOKEN', glob: '**/.env*' }), 'Grep restricted to env files');
  } finally {
    for (const f of ['dir', 'build', 'src', 'x', 'big', '.eslintrc', '.env', 'server.pem']) rmSync(join(repo, f), { recursive: true, force: true });
  }
});

test('runHook: a guard answers for itself, unreadable input blocks, a clean call passes, an opted-in sandbox that cannot run blocks', () => {
  // No bwrap on this PATH (as on macOS): code runs as typed, unless the session opted into the sandbox.
  const env = { PATH: join(repo, 'no-such-bin'), HOME: repo, CLAUDE_PROJECT_DIR: repo };
  mkdirSync(join(repo, 'bin'), { recursive: true });
  writeFileSync(join(repo, AGENT_EXEC), '');
  const input = (command: string): string =>
    JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd: repo });
  const p = parsePayload(input('cat .env')), ctx = loadContext(p, env);
  assert.equal(evaluate('block-sleep', p, ctx), null, 'reading .env is not the sleep guard\'s call');
  assert.equal(evaluate('live-and-secret-guard', p, ctx)?.guard, 'live-and-secret-guard');
  const bad = runHook(['block-sleep'], 'not json', env);
  assert.equal(bad.code, 2);
  assert.match(bad.stderr, /^BLOCKED \(block-sleep\): the hook input could not be parsed \(/);
  assert.deepEqual(runHook(['bash-guard'], input('ls'), env), { code: 0, stderr: '' });
  assert.deepEqual(runHook(['bash-guard'], input('node -e "1"'), env), { code: 0, stderr: '' }, 'no bwrap, no opt-in: code runs as typed');
  const both = runHook(['bash-guard'], input('sleep 30 && node -e "1"'), { ...env, SISO_AGENT_SANDBOX: '1' });
  assert.equal(both.code, 2);
  assert.match(both.stderr, /BLOCKED \(block-sleep\)/);
  assert.match(both.stderr,
    /BLOCKED \(tamper-guard\): this session asked for the agent sandbox \(SISO_AGENT_SANDBOX=1\), and bwrap \+ prlimit cannot run here\.\n/,
    'another guard\'s block does not hide that the opted-in sandbox cannot run');
  assert.match(both.stderr, /\nFix: install bubblewrap and util-linux, or run the session without SISO_AGENT_SANDBOX\.\nSee: bin\/siso-agent-exec\.ts\n/,
    'its fix is the agent\'s own');
});
