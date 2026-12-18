// The live-and-secret guard in process (no hook spawn): every configured LIVE host is blocked, the first as much as the
// last, a DEV host passes, and with no host configured nothing is blocked by name. Fast enough to guard mutants.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { AGENT_EXEC, evaluate, ledgerPath, loadContext, parsePayload, ruleOf, runHook, type Verdict } from '../.agents/hooks/command-guard.ts';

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
  assert.equal(evaluate('worktree-guard', p, ctx), null, 'reading .env is not the worktree guard\'s call');
  assert.equal(evaluate('live-and-secret-guard', p, ctx)?.guard, 'live-and-secret-guard');
  const bad = runHook(['live-and-secret-guard'], 'not json', env);
  assert.equal(bad.code, 2);
  assert.match(bad.stderr, /^BLOCKED \(live-and-secret-guard\): the hook input could not be parsed \(/);
  assert.deepEqual(runHook(['bash-guard'], input('ls'), env), { code: 0, stderr: '' });
  assert.deepEqual(runHook(['bash-guard'], input('node -e "1"'), env), { code: 0, stderr: '' }, 'no bwrap, no opt-in: code runs as typed');
  const both = runHook(['bash-guard'], input('cat .env && node -e "1"'), { ...env, SISO_AGENT_SANDBOX: '1' }, 'linux');
  assert.equal(both.code, 2);
  assert.match(both.stderr, /BLOCKED \(live-and-secret-guard\)/);
  assert.match(both.stderr,
    /BLOCKED \(tamper-guard\): this session asked for the agent sandbox \(SISO_AGENT_SANDBOX=1\), and bwrap \+ prlimit cannot run here\.\n/,
    'another guard\'s block does not hide that the opted-in sandbox cannot run');
  assert.match(both.stderr, /\nFix: install bubblewrap and util-linux, or run the session without SISO_AGENT_SANDBOX\.\nSee: bin\/siso-agent-exec\.ts\n/,
    'its fix is the agent\'s own');
});

test('macOS has no bwrap: an opted-in sandbox runs code as typed there and writes one ledger row; Linux without bwrap still blocks', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bedrock-darwin-'));
  const ledger = join(dir, 'l.jsonl');
  const env = { PATH: join(repo, 'no-such-bin'), HOME: repo, CLAUDE_PROJECT_DIR: repo, SISO_AGENT_SANDBOX: '1', SISO_GUARD_LEDGER: ledger };
  mkdirSync(join(repo, 'bin'), { recursive: true });
  writeFileSync(join(repo, AGENT_EXEC), '');
  const input = (command: string): string =>
    JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd: repo });
  const rows = (): Array<Record<string, string>> => existsSync(ledger)
    ? readFileSync(ledger, 'utf8').trimEnd().split('\n').map((l) => JSON.parse(l) as Record<string, string>) : [];
  try {
    assert.deepEqual(runHook(['bash-guard'], input('node -e "1"'), env, 'darwin'), { code: 0, stderr: '' }, 'darwin: code runs as typed');
    assert.deepEqual(rows().map((r) => [r['guard'], r['rule'], r['shape']]), [['tamper-guard', 'sandbox-skipped-darwin', 'node -e <arg>']]);
    assert.deepEqual(runHook(['bash-guard'], input('ls'), env, 'darwin'), { code: 0, stderr: '' });
    assert.equal(rows().length, 1, 'a call that runs no code is never routed, so it leaves no row');
    const linux = runHook(['bash-guard'], input('node -e "1"'), env, 'linux');
    assert.equal(linux.code, 2, 'Linux without bwrap stays fail-closed');
    assert.deepEqual(rows().slice(1).map((r) => r['rule']), ['sandbox-unavailable']);
    const off = { ...env, SISO_AGENT_SANDBOX: '0' };
    assert.deepEqual(runHook(['bash-guard'], input('node -e "1"'), off, 'darwin'), { code: 0, stderr: '' });
    assert.equal(rows().length, 2, 'no opt-in, nothing skipped, no row');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- bd-gate-live-secret-overmatch: commands that only name a pattern, a listing glob or one variable pass; real reads still block ----
const verdictOf = (command: string, extra: Record<string, string> = {}): Verdict | null => {
  const p = parsePayload(JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd: repo }));
  const base = { PATH: process.env['PATH'] ?? '/usr/bin:/bin', HOME: repo, CLAUDE_PROJECT_DIR: repo, SISO_LIVE_HOSTS: '' };
  return evaluate('live-and-secret-guard', p, loadContext(p, { ...base, ...extra }));
};
/** Plants empty files in the shared repo and stages them, so git grep reaches them as rg and find do; returns the cleanup.
 *  A glob a search or a find expands itself is judged by what it reaches (2.21.0), so a block needs a file to reach. */
const plant = (files: readonly string[]): (() => void) => {
  for (const f of files) { mkdirSync(join(repo, f, '..'), { recursive: true }); writeFileSync(join(repo, f), ''); }
  spawnSync('git', ['add', '-f', '--', ...files], { cwd: repo });
  return () => {
    spawnSync('git', ['rm', '-q', '--cached', '-f', '--', ...files], { cwd: repo });
    for (const f of files) rmSync(join(repo, f), { force: true });
  };
};

test('listing, search and pattern arguments that name no secret file pass', () => {
  const passes = [
    "git grep -ln token -- '*.ts' '*.json'", "git grep -ln needle origin/main -- '*.json' ':!*.test.ts'", "rg -l foo -g '*.json' -g '*.md' .",
    "rg -n foo --glob '!node_modules/**' .",
    "ls docs/*.json | head", "wc -l data/*.json", "find . -name '*.json' | head", "find . -name '.env*' | wc -l",
    "find . -path '*/.credentials' -prune -o -name '*.md' -print | sort",
    "fd -t f . --exclude node_modules -E '*.env*'", "grep -rn 'process\\.env' src", "grep -rn 'spawn\\|process.env' src", "grep -n 'RELEASE.env' notes.md",
    "grep -rn --exclude='*.env' token src",
    "git grep -l 'RELEASE.env' -- ':!*.test.*'", "rg -n -e 'a|b' -e '.env' notes.md", "sed -n 's/.*\\.env//p' notes.md", "sed -e 's/.*\\.env//' notes.md",
    "awk '/\\.env/ {print}' notes.md",
    "jq '.env' package.json", "for f in *.json; do echo $f; done", "grep -n x ~/.ssh/config.d", "ssh -i ~/.ssh/id_ed25519 dev.example.com true",
    "ssh -o IdentityFile=~/.ssh/id_ed25519 dev.example.com true",
    "ps -C node -o pid,args", "ps -o pid,args -p 123", "ps -eo pid,etimes,args", "env | grep -c HOME", "env | grep -q '^HOME='", "env | grep '^HOME='",
    "env | grep '^GIT_' | sed 's/=.*//'",
    "env | grep -E '^GIT_' | cut -d= -f1", "env | grep -l x",
    `node -e "require('child_process').spawnSync('ls', { env: { ...process.env, A: '1' } })"`,
    `node -e "require('child_process').spawnSync('ls', { env: process.env })"`,
    `python3 -c "import subprocess, os; subprocess.run(['ls'], env=os.environ.copy())"`,
    `python3 -c "import subprocess, os; subprocess.run(['ls'], env={**os.environ, 'A': '1'})"`,
    `python3 -c "import glob; print(glob.glob('data/*.json'))"`, `python3 -c "import re; print(re.sub(r'.*?', '', 'a'))"`,
    `python3 -c "import re; print(re.sub('//.*', '', 'a'))"`,
    `python3 -c "print('x *.*')"`,
  ];
  const held = passes.filter((c) => verdictOf(c) !== null).map((c) => `${c} -> ${verdictOf(c)?.what}`);
  assert.deepEqual(held, []);
});

test('a real read of a secret file, a key, shell history or the whole environment still blocks', () => {
  const unplant = plant(['cfg/credentials.json', '.env.local', 'server.pem']);
  try {
    const blocks = [
      'cat .env', 'cat .env.production', 'head -3 ~/.ssh/id_ed25519', 'cat ~/.bash_history', 'cat server.pem', 'cat *.pem', 'cat .e*', "grep -rn token .env",
      "grep -e token .env", "rg -e token .env.local",
      "grep -f patterns.txt .env", "sed -n p .env", "sed -e p .env", "awk '{print}' .env", "jq . credentials.json", 'cat cfg/*.json', 'cat $UNKNOWN/*.json',
      "cat '*.pem'", "head $DIR/*.json",
      "bash -c 'cat *.json'", "git grep x -- '.env*'", "git grep x -- '*.pem'", "rg -g '.env*' token .", "rg --glob '*.pem' x .",
      "grep -r --include='*.env' x .", "grep -rn --include '.env*' x .",
      "ssh host cat ~/.ssh/id_ed25519", "ssh -i key host cat .env", "grep x ~/.ssh/id_rsa", "cat ~/.ssh/config.d/../id_rsa",
      "find . -name '.env*' -exec cat {} +", "find . -name '.env*' | xargs cat", "find . -name '*.pem' -print0 | xargs -0 cat",
      "find . -name 'id_rsa' | while read f; do cat $f; done",
      'env', 'printenv', 'env | sort', 'env | grep -i sandbox', "env | grep '^GIT'", "env | grep '^GITHUB_TOKEN='", "env | grep -v '^PATH='",
      "env | grep -f names.txt", "env | grep -o 'sk-[a-z0-9]*'",
      "env | grep '^GIT_' | cat", 'export', 'ps eww', 'ps axe', 'ps -C node eww', 'cat /proc/self/environ',
      `node -e "console.log(process.env)"`, `node -e "const e = process.env; console.log(e)"`,
      `node -e "spawnSync('x', { env: { ...process.env, a: console.log(process.env) } })"`,
      `node -e "console.log(process.env.GITHUB_TOKEN)"`, `python3 -c "import os; print(os.environ)"`, `python3 -c "import os; print(dict(os.environ))"`,
      `python3 -c "import os, subprocess; subprocess.run(['x'], env=os.environ.copy()); print(os.environ)"`, `python3 -c "print(open('.env').read())"`,
      `python3 -c "print(open('/tmp/My Dir/.env').read())"`,
      `python3 -c "import glob; print(glob.glob('.env*'))"`, `python3 -c "import glob; print(glob.glob('cfg/*.json'))"`,
      `python3 -c "import glob; print(glob.glob('*.pem'))"`,
      `python3 -c "import glob; print(glob.glob('/tmp/My Dir/.e*'))"`, 'gh auth token', 'echo "$GITHUB_TOKEN"',
    ];
    const open = blocks.filter((c) => verdictOf(c) === null);
    assert.deepEqual(open, []);
  } finally {
    unplant();
    rmSync(join(repo, 'cfg'), { recursive: true, force: true });
  }
});

test('the verdict names the file or the dump, with the one fix the agent can use', () => {
  assert.equal(verdictOf('cat .env')?.what, '`cat .env` reads the env file .env.');
  assert.equal(verdictOf('cat *.pem')?.what, '`cat *.pem` reads files like server.pem (the glob *.pem).');
  assert.equal(verdictOf('env | sort')?.what, '`env` prints the whole environment; the environment holds tokens.');
  assert.equal(verdictOf('ps eww')?.what, '`ps eww` prints process environments; the environment holds tokens.');
  assert.equal(verdictOf('cat $UNKNOWN/*.json')?.what, '`cat $UNKNOWN/*.json` reads files like credentials.json (the glob $UNKNOWN/*.json).');
  assert.equal(verdictOf(`node -e "console.log(process.env)"`)?.what, 'a node one-liner reads the whole environment (`process.env`), which holds tokens.');
  assert.equal(verdictOf('cat .env')?.fix,
    'never read or print it; test that it is set with [ -n "$NAME" ] && echo set, reference files by path in config, or ask the user through request_secret.');
});

test('a listing glob that expands to a secret on disk is judged by the file it reaches', () => {
  const put = (f: string): void => { mkdirSync(join(repo, f, '..'), { recursive: true }); writeFileSync(join(repo, f), ''); };
  put('data/a.json');
  try {
    assert.equal(verdictOf('cat data/*.json'), null, 'no secret among the matches');
    assert.equal(verdictOf('ls data/*.json'), null);
    put('data/credentials.json');
    assert.equal(verdictOf('cat data/*.json')?.what, '`cat data/*.json` reads the secrets file credentials.json.');
    assert.equal(verdictOf(`python3 -c "import glob; print(glob.glob('data/*.json'))"`)?.what, 'a python one-liner reads the secrets file credentials.json.');
  } finally {
    rmSync(join(repo, 'data'), { recursive: true, force: true });
  }
});

// ---- bd-gate-block-ledger ----
test('every block appends one redacted JSON line to the ledger, and nothing else does', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bedrock-ledger-'));
  const file = join(dir, 'state', 'guard-ledger.jsonl');
  const env = { PATH: process.env['PATH'] ?? '/usr/bin:/bin', HOME: dir, CLAUDE_PROJECT_DIR: repo, SISO_GUARD_LEDGER: file, SISO_LIVE_HOSTS: '' };
  const input = (command: string, tool = 'Bash'): string => JSON.stringify({
    hook_event_name: 'PreToolUse', tool_name: tool, tool_input: tool === 'Bash' ? { command } : { file_path: command }, cwd: repo,
  });
  try {
    assert.equal(runHook(['bash-guard'], input('ls -la src'), env).code, 0);
    assert.equal(existsSync(file), false, 'a pass writes nothing');
    const secret = ['ghp', '0123456789'.repeat(3)].join('_'); // built at run time: no token-shaped literal in the source
    const curl = `curl -H "Authorization: Bearer ${secret}" --user admin:${secret} -p${secret} https://example.test/x --data-raw=${secret}`;
    assert.equal(runHook(['bash-guard'], input(`${curl} && cat /srv/user-x/.env`), env).code, 2);
    assert.equal(runHook(['live-and-secret-guard'], input('/srv/user-x/.aws/credentials', 'Read'), env).code, 2);
    const lines = readFileSync(file, 'utf8').trimEnd().split('\n');
    assert.equal(lines.length, 2);
    const rows = lines.map((l) => JSON.parse(l) as Record<string, string>);
    assert.deepEqual(Object.keys(rows[0] ?? {}), ['ts', 'guard', 'rule', 'tool', 'shape', 'repo']);
    assert.match(rows[0]?.['ts'] ?? '', /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
    const [bash, read] = rows;
    const bashRow = [bash?.['guard'], bash?.['rule'], bash?.['tool'], bash?.['repo']];
    assert.deepEqual(bashRow, ['live-and-secret-guard', 'secret-read', 'Bash', require_basename(repo)]);
    assert.equal(bash?.['shape'], 'curl -H <arg> --user <arg> -<opt> <arg> --data-raw=<arg> ; cat <arg>');
    assert.deepEqual([read?.['guard'], read?.['rule'], read?.['tool'], read?.['shape']], ['live-and-secret-guard', 'secret-read', 'Read', '<file>']);
    const text = readFileSync(file, 'utf8');
    for (const leak of [secret, 'user-x', 'Bearer', 'admin', dir, '.aws']) assert.ok(!text.includes(leak), `the ledger holds no ${leak}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const require_basename = (p: string): string => p.slice(p.lastIndexOf('/') + 1);

test('the ledger lives in the XDG state dir, never inside the guarded repo, and a failed append never changes the verdict', () => {
  assert.equal(ledgerPath({ SISO_GUARD_LEDGER: '/x/l.jsonl' }, '/h'), '/x/l.jsonl');
  assert.equal(ledgerPath({ XDG_STATE_HOME: '/xdg' }, '/h'), '/xdg/siso-bedrock/guard-ledger.jsonl');
  assert.equal(ledgerPath({ XDG_STATE_HOME: '' }, '/h'), '/h/.local/state/siso-bedrock/guard-ledger.jsonl');
  const dir = mkdtempSync(join(tmpdir(), 'bedrock-ledger-'));
  const input = JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'cat .env' }, cwd: repo });
  const base = { PATH: process.env['PATH'] ?? '/usr/bin:/bin', HOME: dir, CLAUDE_PROJECT_DIR: repo };
  try {
    const inside = join(repo, 'ledger-inside.jsonl');
    assert.equal(runHook(['bash-guard'], input, { ...base, SISO_GUARD_LEDGER: inside }).code, 2);
    assert.equal(existsSync(inside), false, 'a path inside the repo is refused');
    const home = runHook(['bash-guard'], input, { ...base, HOME: repo });
    assert.equal(home.code, 2);
    assert.equal(existsSync(join(repo, '.local')), false, 'the default state dir under a repo-rooted HOME is refused too');
    writeFileSync(join(dir, 'file'), '');
    const stuck = runHook(['bash-guard'], input, { ...base, SISO_GUARD_LEDGER: join(dir, 'file', 'nested', 'l.jsonl') });
    assert.equal(stuck.code, 2, 'an append that cannot happen still blocks');
    assert.match(stuck.stderr, /^BLOCKED \(live-and-secret-guard\): `cat \.env` reads the env file \.env\.\n/);
    const ls = JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'ls' }, cwd: repo });
    const ok = runHook(['bash-guard'], ls, { ...base, SISO_GUARD_LEDGER: join(dir, 'file', 'nested', 'l.jsonl') });
    assert.deepEqual(ok, { code: 0, stderr: '' }, 'and a pass is still a pass');
    chmodSync(dir, 0o500);
    assert.equal(runHook(['bash-guard'], input, { ...base, SISO_GUARD_LEDGER: join(dir, 'ro', 'l.jsonl') }).code, 2);
  } finally {
    chmodSync(dir, 0o700);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ruleOf gives each block a stable id that holds no command text', () => {
  const v = (guard: Verdict['guard'], what: string): Verdict => ({ guard, what, fix: '', see: '', detail: '' });
  const cases: Array<[Verdict['guard'], string, string]> = [
    ['live-and-secret-guard', 'gates.config.json cannot be read, so the LIVE host list is unknown (x).', 'live-config-unreadable'],
    ['live-and-secret-guard', '`ssh h` targets the LIVE host h; LIVE is frozen.', 'live-host'],
    ['live-and-secret-guard', 'a node one-liner targets the LIVE host h; LIVE is frozen.', 'live-host'],
    ['live-and-secret-guard', '`ssh $H` sends to $H, which the guard cannot resolve, so it cannot rule out a LIVE host.', 'live-host-unresolved'],
    ['live-and-secret-guard', '`env` prints the whole environment; the environment holds tokens.', 'env-dump'],
    ['live-and-secret-guard', '`ps e` prints process environments; the environment holds tokens.', 'env-dump'],
    ['live-and-secret-guard', '`export` prints every exported variable; the environment holds tokens.', 'env-dump'],
    ['live-and-secret-guard', '`set` prints every variable; the environment holds tokens.', 'env-dump'],
    ['live-and-secret-guard', "`docker exec x env` prints a container's environment; the environment holds tokens.", 'env-dump'],
    ['live-and-secret-guard', 'a python one-liner reads the whole environment (`os.environ`), which holds tokens.', 'env-dump-code'],
    ['live-and-secret-guard', '`echo $X` prints the secret-named variable X.', 'secret-variable'],
    ['live-and-secret-guard', 'a node one-liner reads the secret-named variable X.', 'secret-variable'],
    ['live-and-secret-guard', '`gh auth token` exists to print a credential.', 'token-printer'],
    ['live-and-secret-guard', 'Read of x would put the env file .env in the transcript.', 'secret-read'],
    ['live-and-secret-guard', '`cat x` reads files like .env (the glob x).', 'secret-read'],
    ['live-and-secret-guard', '`cat x` reads an SSH private key.', 'secret-read'],
    ['live-and-secret-guard', '`cat x` reads the key file k.pem.', 'secret-read'],
    ['live-and-secret-guard', '`cat x` reads /proc/1/environ.', 'secret-read'], ['live-and-secret-guard', '`ls` reads a .credentials store.', 'secret-read'],
    ['live-and-secret-guard', '`cat x` reads the shell history .bash_history.', 'secret-read'],
    ['generated-file-guard', '`x` writes docs/receipts/a (redirect >); docs/generated and docs/receipts are machine-written.', 'generated-write'],
    ['worktree-guard', '`git reset --hard` throws away uncommitted work in a shared checkout.', 'git-reset-hard'],
    ['worktree-guard', "`git stash` sweeps every agent's uncommitted changes into a stash.", 'git-stash'],
    ['worktree-guard', "`git add -A` stages every change in the checkout, including other agents' work.", 'git-add-all'],
    ['worktree-guard', "`git commit -a` commits every modified file, including other agents' work.", 'git-commit-all'],
    ['worktree-guard', "`git clean -f` deletes untracked files other agents may be writing.", 'git-clean'],
    ['worktree-guard', '`git checkout .` discards uncommitted changes across the whole checkout.', 'git-discard-all'],
    ['worktree-guard', '`git push -f` force-pushes a trunk branch (main, ...).', 'git-trunk'],
    ['worktree-guard', '`git branch -D main` deletes a trunk branch.', 'git-trunk'],
    ['worktree-guard', '`rm -rf *` deletes everything under *.', 'rm-wide'],
    ['worktree-guard', '`rm -rf .` deletes the whole working directory.', 'rm-wide'],
    ['worktree-guard', '`rm -rf $X` deletes $X, a path the guard cannot resolve (x).', 'rm-wide'],
    ['worktree-guard', '`rm -rf /h` deletes /h, which holds the repository or home.', 'rm-wide'],
    ['worktree-guard', '`find / -delete` deletes across the whole repository.', 'rm-wide'],
    ['worktree-guard', "`pkill x` kills processes by name, which hits other agents' processes too.", 'kill-by-name'],
    ['tamper-guard', '`HUSKY=0` switches the commit hooks off.', 'hooks-env-skip'],
    ['tamper-guard', '`git -c core.hooksPath=x` points git at another hooks directory, which skips the verify hooks.', 'hooks-path'],
    ['tamper-guard', '`git commit -n` skips the git hooks (--no-verify).', 'no-verify'],
    ['tamper-guard', 'this session asked for the agent sandbox (SISO_AGENT_SANDBOX=1), and bwrap + prlimit cannot run here.', 'sandbox-unavailable'],
    ['bash-guard', '`x | sh` pipes a decoded or downloaded script into a shell, which no guard can read.', 'opaque-script'],
    ['bash-guard', 'the command cannot be read (unterminated single quote); a guard that cannot read a command blocks it.', 'unreadable-command'],
    ['bash-guard', 'the hook input could not be parsed (x).', 'unreadable-input'],
    ['bash-guard', 'no rule is wired for the guard x; a guard with no rule blocks.', 'unwired-guard'],
    ['stop-verify', 'the work tree has changes and `npm run x` failed (exit 1).', 'stop-verify-failed'], ['stop-verify', 'something new', 'other'],
  ];
  for (const [guard, what, rule] of cases) assert.equal(ruleOf(v(guard, what)), rule, what);
  const quoted = v('worktree-guard', '`echo reads the env file .env` kills processes by name.');
  assert.equal(ruleOf(quoted), 'kill-by-name', 'a command in backticks never picks the rule');
});

test('operand rules: the first operand is the pattern unless -e, -f or -- says otherwise, per tool family and flag value', () => {
  const passes = [
        "grep -n -- 'needle.env' notes.md", "egrep 'a|.env' notes.md", "fgrep .env notes.md", "ag .env src", "ack .env src", "ugrep .env src",
    "gawk '/.env/' notes.md",
        "gsed 's/.env//' notes.md", "yq '.env' notes.md", "grep -A 3 'x.env' notes.md", "grep -m 2 -B 1 -C 1 '.env' notes.md",
    "grep --color never .env notes.md", "rg -t ts .env src",
    "rg -r X .env src", "awk -F: '/.env/ {print}' notes.md", "awk -v a=1 '/.env/' notes.md", "sed -l 5 's/.env//' notes.md",
        "grep -r --exclude '*.env*' token .", "grep -r --exclude-dir '.env*' token .", "grep -r --exclude-dir=.env* token .",
    "rg --ignore-pattern '*.env*' token .",
    "rg --ignore-pattern=*.env* token .", "rg -g '!*.env*' token .", "git grep x -- ':^*.env*'", "git grep x -- ':(exclude)*.env*'", "git grep x -- ':!.env*'",
    "ssh -i ~/.ssh/id_rsa dev.example.com true", "ps -p 1 -o pid,args", "ps -u root -o pid", "ps -ef", "env | grep -L x", "env | egrep '^HOME='",
    "env | grep '^HOME=\\|^TERM='", "find . -name '.env*' | xargs wc -c", "find . -name '.env*' | xargs -0 ls", "find . -name '.env*' | sort | head",
    "find . -path '*/.credentials' | wc -l", "find . -iname '.env*' | wc -l", "find . -wholename '*/.env*' | wc -l", "find . -regex '.*\\.pem' | wc -l",
  ];
  const held = passes.filter((c) => verdictOf(c) !== null).map((c) => `${c} -> ${verdictOf(c)?.what}`);
  assert.deepEqual(held, []);
  const blocks = [
        "grep -n -- needle .env", "egrep a .env", "fgrep a .env", "ag a .env", "gawk '{print}' .env", "gsed p .env", "yq . .env", "grep -A 3 x .env",
    "rg -t ts x .env", "rg -r X x .env",
        "awk -F: '{print}' .env", "awk -v a=1 '{print}' .env", "jq --arg a b . .env", "grep --exclude x token .env",
    "rg --ignore-pattern x token .env", "grep -r --exclude-dir=x token .env",
        "ssh -i k dev.example.com cat .env", "ps -p 1 e", "ps aux e", "env | egrep '^HOME'", "env | grep -f x", "env | grep -ev '^HOME='",
    "env | grep -e HOME -e '^PATH='",
    "env | grep '^TOKEN='", "env | grep '^GIT_' | cut -f1", "env | grep '^GIT_' | sed 's/=/ /'", "find . -name '.env*' | xargs -0 cat",
        "find . -name '.env*' -execdir cat {} +", "find . -name '.env*' -ok cat {} ;", "find . -name '.env*' -fprint out",
    "find . -name '.env*' | xargs sed p", "find . -name '.env*' | tee x",
    "find . -iname '.env*' | xargs head", "find . -name '.env*' | xargs -I{} cat {}", "grep -r x .env*", "cat .env*", "cat ~/.ssh/config.d/../id_rsa",
  ];
  const unplant = plant(['.env.local']);
  try {
    assert.deepEqual(blocks.filter((c) => verdictOf(c) === null), []);
  } finally {
    unplant();
  }
});

test('a bulk extension glob a lister is given is no secret name; a key, env or history glob, or any path a reader is given, is', () => {
  const pass = ['cat a|b.env', 'ls *.yaml', 'ls *.yml', 'ls *.toml', 'ls *.txt', 'ls *.csv', 'ls *.xml', 'ls *.ini', 'ls *.conf',
    'ls *.log', 'ls dir/*.json'];
  // A command argument is a path whatever it looks like: `x(1).env` is an env file, and `{.env,a\|b}` still expands to .env.
  const block = ['cat *.env', 'cat *.env*', 'cat *.key', 'cat id_*', 'cat secrets*', 'cat *.yaml', "cat 'x(1).env'", 'cat {.env,a\\|b}', 'cat .\\env'];
  assert.deepEqual(pass.filter((c) => verdictOf(c) !== null), []);
  assert.deepEqual(block.filter((c) => verdictOf(c) === null), []);
});

// ---- the 2.20.0 verifier probes: every way the first cut of the overmatch fix let a secret file's content through ----
test('a file flag, a reading sed or awk program, a $(...) listing, a brace glob or a content search over a data glob still blocks', () => {
  const blocks = [
    // jq and yq read the second value of --rawfile and --slurpfile, and a -f program file.
    "jq -n --rawfile v .env '$v'", "jq -n --slurpfile v ~/.aws/credentials '$v'", "jq -n --slurpfile v credentials.json '$v'",
    "yq -n --rawfile v .env '$v'", 'jq -n -f .env', 'jq -n --from-file .env',
    // A sed program with r, R, w, W or e, or an s///e or s///w flag, opens or runs what it names.
    "sed 'r .env' /dev/null", "sed 'e cat .env' /dev/null", "sed 'r .env.local' /dev/null", "sed -e 'R ~/.ssh/id_rsa' /dev/null",
    "sed 'e cat server.pem' /dev/null", "sed -n '1r .env' notes.md",
    // A listing feeds a program that reads or runs each name, or hands the names on.
    "find . -name .env | awk '{while((getline l < $0)>0) print l}'", "find . -name .env | awk '{system(\"cat \" $0)}'",
    "find . -name .env | sed 's/^/cat /e'", "find . -name .env | xargs file -f", "find . -name .env -fprintf out '%p'",
    'find . -name .env > names.txt', "find . -name .env -print0 | sort --files0-from=-",
    'cat $(find . -name .env)', 'for f in $(find . -name .env); do cat $f; done', 'cat `find . -name .env`',
    // A reader or a content search over a generic data glob can print a secrets file the glob reaches.
    "find . -name '*.json' -exec cat {} +", "find . -name '*.json' | xargs cat", "find . -name '*.yaml' -exec cat {} \\;",
    "find . -name '*.*' -exec cat {} \\;", "find . -name '*.*' | xargs cat", "find . -name '*.json' -exec grep . {} \\;",
    "git grep . -- '*.json'", "git grep -h '' -- '*.yaml'", "git log -p -- '*.json'", "git log -p -- '*.*'", "git diff --no-index /dev/null '*.json'",
    "rg . -g '*.json'", "rg -g '*.json' -uu .", "rg -g '*.yaml' -uu .", "rg -uu --hidden -g '*.*' .", "git grep -n token -- '*.ts' '*.json'",
    "rg -n foo -g '*.json' -g '*.md' .", "fd -g '*.json' -X cat",
    // A names-only search or a lister counts as one only while its names reach no reader and no content output is asked.
    "rg --files -g '*.json' | xargs cat", "git grep -l . -- '*.json' | xargs cat", "tree -P '*.json' -f -i --noreport | xargs cat",
    "rg -l . -g '*.json' --passthru", "sed '1{r .env\n}' notes.md",
  ];
  const unplant = plant(['cfg/credentials.json', 'cfg/secrets.yaml']);
  try {
    assert.deepEqual(blocks.filter((c) => verdictOf(c) === null), []);
  } finally {
    unplant();
    rmSync(join(repo, 'cfg'), { recursive: true, force: true });
  }
  const passes = [
    'ls -la', 'wc -l *', "git tag -l 'v*'", 'rg --files', 'grep -rn TODO src', "find . -name '*.ts'", "eslint --ignore-pattern '**/fixtures/**'",
    'env | grep -c .', "env | grep '^HOME='", 'find . -name .env -ls', 'find . -name .env | xargs wc -c', "find . -name .env -printf '%p'",
    "find . -name '*.json' | sed 's|^\\./||'", "find . -name '*.json' | awk -F/ '{print $NF}' | sort", "git grep -ln token -- '*.ts' '*.json'",
    "rg -l foo -g '*.json' -g '*.md' .", "rg -c foo -g '*.json' .", "grep -rl token --include='*.json' .", "sed -n '/start/,/end/p;10q' notes.md",
    "sed -e 's/a/b/g' -e '$!N' notes.md", "jq --arg v x '.a' package.json", "jq -n --argjson n 1 '$n'", "awk '$1 > 2 || $2 < 1 {print}' notes.md",
  ];
  assert.deepEqual(passes.filter((c) => verdictOf(c) !== null).map((c) => `${c} -> ${verdictOf(c)?.what}`), []);
});

test('a ledger row keeps program and flag names only, caps the shape, names the repo safely and adds one row per block', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bedrock-ledger-'));
  const file = join(dir, 'l.jsonl');
  const odd = join(dir, 'odd repo name');
  mkdirSync(odd);
  spawnSync('git', ['init', '-q', '-b', 'main', odd]);
  const env = { PATH: process.env['PATH'] ?? '/usr/bin:/bin', HOME: dir, CLAUDE_PROJECT_DIR: odd, SISO_GUARD_LEDGER: file };
  const run = (command: string, tool = 'Bash', guard = 'bash-guard'): number => runHook([guard], JSON.stringify({
    hook_event_name: 'PreToolUse', tool_name: tool, tool_input: tool === 'Bash' ? { command } : { file_path: command }, cwd: odd,
  }), env).code;
  const rows = (): Array<Record<string, string>> => readFileSync(file, 'utf8').trimEnd().split('\n').map((l) => JSON.parse(l) as Record<string, string>);
  try {
    assert.equal(run('FOO=bar cat --long --k=v -ab -abcdefg -p33 file.env ./x/y.sh'), 2);
    assert.equal(rows().at(-1)?.['shape'], 'cat --long --k=<arg> -ab -<opt> -<opt> <arg> <arg>');
    assert.equal(rows().at(-1)?.['repo'], 'odd_repo_name');
    assert.equal(run('sleep 5'), 0, 'a sleep is bounded by the Bash tool timeout: no guard holds it');
    const many = Array.from({ length: 12 }, (_, k) => `cat .env.${k}`).join(' ; ');
    assert.equal(run(many), 2);
    const shape = rows().at(-1)?.['shape'] ?? '';
    assert.equal(shape.split(' ; ').length, 8);
    assert.equal(run('$UNSET_X 5; cat .env'), 2);
    assert.equal(run('/srv/x/key.pem', 'Read', 'live-and-secret-guard'), 2);
    assert.equal(rows().at(-1)?.['shape'], '<.pem>');
    assert.equal(rows().at(-1)?.['tool'], 'Read');
    const before = rows().length;
    assert.equal(run('sleep 5; cat .env; git add -A; git stash'), 2);
    const added = rows().slice(before);
    assert.deepEqual(added.map((r) => r['guard']), ['live-and-secret-guard', 'worktree-guard'], 'one row for each guard that blocked');
    assert.deepEqual(new Set(added.map((r) => r['ts'])).size, 1, 'one call, one timestamp');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- 2.21.0 reach: a glob a search or a find expands itself is judged by what the tool would open, not by its shape ----
describe('a quoted glob git grep, rg or find expands is judged by the files it reaches', () => {
  const box = mkdtempSync(join(tmpdir(), 'bedrock-reach-'));
  const root = join(box, 'r');
  const git = (...args: string[]): void => {
    const r = spawnSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', ...args], { cwd: root, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  };
  const put = (f: string, s = 'x\n'): void => { mkdirSync(join(root, f, '..'), { recursive: true }); writeFileSync(join(root, f), s); };
  mkdirSync(root);
  git('init', '-q', '-b', 'main');
  for (const f of ['src/a.ts', 'src/a.json', 'src/a.yaml']) put(f);
  git('add', '-A');
  git('commit', '-qm', 'base');
  after(() => rmSync(box, { recursive: true, force: true }));
  const judge = (command: string, env: Record<string, string> = {}): string | null => {
    const p = parsePayload(JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd: root }));
    // A loaded test host can take longer than the 300 ms a hook allows a listing; the timeout has its own case below.
    const base = { PATH: process.env['PATH'] ?? '/usr/bin:/bin', HOME: box, CLAUDE_PROJECT_DIR: root, SISO_LIVE_HOSTS: '', SISO_GUARD_REACH_MS: '20000' };
    return evaluate('live-and-secret-guard', p, loadContext(p, { ...base, ...env }))?.what ?? null;
  };
  const shapes = ["git grep -n token -- '*.ts' '*.json'", "rg -n foo -g '*.json' .", "find . -name '*.json' -exec cat {} +",
    "find . -name '*.yaml' | xargs cat"];
  const held = (cmds: readonly string[]): string[] => cmds.filter((c) => judge(c) !== null);
  const open = (cmds: readonly string[]): string[] => cmds.filter((c) => judge(c) === null);
  const drop = (...fs: string[]): void => { for (const f of fs) rmSync(join(root, f), { force: true }); };

  test('each shape passes when no secret-shaped file is reachable, and a revision is listed from its own tree', () => {
    assert.deepEqual(held([...shapes, "git grep -n token HEAD -- '*.json'", "rg -g '.env*' token .", "git grep x -- '*.pem'"]), []);
  });

  test('each shape blocks when a tracked cfg/credentials file exists, naming the file it reaches', () => {
    put('cfg/credentials.json', '{}\n');
    put('cfg/credentials.yaml', 'k: v\n');
    git('add', 'cfg');
    git('commit', '-qm', 'cfg');
    try {
      assert.deepEqual(open([...shapes, "git grep -n token HEAD -- '*.json'"]), []);
      assert.equal(judge(shapes[0] ?? ''), "`git grep -n token -- *.ts *.json` reads the secrets file credentials.json.");
      assert.equal(judge("git grep -n token -- 'src/*.json'"), null, 'a pathspec that excludes cfg/ reaches nothing secret');
      assert.equal(judge("git grep -n token HEAD -- 'src/*.json'"), null, 'the same pathspec over a revision');
    } finally {
      git('rm', '-q', '-r', 'cfg');
      git('commit', '-qm', 'drop cfg');
    }
  });

  test('an untracked env file blocks every tool that would read it; git grep reads tracked files only', () => {
    put('.env.json');
    put('.env.yaml');
    try {
      assert.deepEqual(open(shapes.slice(1)), [], 'rg (its -g glob also lifts the hidden and ignore filters) and find read it');
      assert.equal(judge(shapes[0] ?? ''), null, 'git grep never opens an untracked file');
      assert.ok(judge("git grep --untracked -n token -- '*.json'") !== null, '--untracked is not listed: the shape decides');
      put('.gitignore', '.env.json\n');
      assert.ok(judge("rg -n foo -g '*.json' .") !== null, 'a gitignored file an rg glob names is still listed by rg');
      assert.equal(judge("rg -n foo -t json ."), null, 'a type filter is no glob');
    } finally {
      drop('.env.json', '.env.yaml', '.gitignore');
    }
  });

  test('a symlink with a harmless name that points at a key file blocks', () => {
    writeFileSync(join(box, 'deploy.pem'), 'k\n');
    symlinkSync(join(box, 'deploy.pem'), join(root, 'x.json'));
    symlinkSync(join(box, 'deploy.pem'), join(root, 'x.yaml'));
    git('add', 'x.json', 'x.yaml');
    try {
      assert.deepEqual(open(shapes), []);
      assert.equal(judge(shapes[2] ?? ''), '`find . -name *.json -exec cat {} +` reads the key file deploy.pem.');
    } finally {
      git('rm', '-q', '--cached', 'x.json', 'x.yaml');
      drop('x.json', 'x.yaml', '../deploy.pem');
    }
  });

  test('what cannot be listed the same way keeps the shape judgment', () => {
    const fallback = [
      "rg -n foo -g '*.json' $DIR", 'cd "$NOWHERE" && rg -n foo -g \'*.json\' .', "git grep -n token nosuchrev -- '*.json'",
      "git grep --no-index token -- '*.json'", "git grep x HEAD -- ':(glob)**/*.json'",
      "find . -name '*.json' -files0-from list -exec cat {} +",
    ];
    assert.deepEqual(open(fallback), []);
    assert.ok(judge("rg -n foo -g '*.json' .", { PATH: '/nonexistent' }) !== null, 'a missing tool cannot list, so the shape decides');
    assert.ok(judge("git grep -n token -- '*.ts' '*.json'", { SISO_GUARD_REACH_CAP: '1' }) !== null, 'more paths than the cap: the shape decides');
    assert.equal(judge("git grep -n token -- '*.ts' '*.json'", { SISO_GUARD_REACH_CAP: '5' }), null, 'within the cap the listing decides');
    const bin = join(box, 'bin');
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, 'rg'), '#!/bin/sh\nwhile :; do :; done\n');
    chmodSync(join(bin, 'rg'), 0o755);
    const hung = { PATH: `${bin}:${process.env['PATH'] ?? '/usr/bin:/bin'}`, SISO_GUARD_REACH_MS: '100' };
    assert.ok(judge("rg -n foo -g '*.json' .", hung) !== null, 'a listing that never ends is cut at the budget: the shape decides');
    assert.ok(judge("rg -n foo -g 'id_*' ~/.ssh") !== null, 'a glob inside a secret directory stays a wall');
  });
});

// ---- 2.21.0: generated-file-guard and worktree-guard fail open on a command they cannot read; the walls fail closed ----
test('a command no guard can read passes generated-file-guard and worktree-guard with a ledger row, and still blocks in the walls', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bedrock-open-'));
  const ledger = join(dir, 'l.jsonl');
  const env = { PATH: process.env['PATH'] ?? '/usr/bin:/bin', HOME: repo, CLAUDE_PROJECT_DIR: repo, SISO_GUARD_LEDGER: ledger };
  const input = (command: string): string =>
    JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd: repo });
  const rows = (): Array<[string, string]> => existsSync(ledger)
    ? readFileSync(ledger, 'utf8').trimEnd().split('\n').map((l) => JSON.parse(l) as Record<string, string>).map((r) => [r['guard'] ?? '', r['rule'] ?? ''])
    : [];
  try {
    const broken = "echo 'unterminated";
    assert.deepEqual(runHook(['worktree-guard'], input(broken), env), { code: 0, stderr: '' });
    assert.deepEqual(runHook(['generated-file-guard'], input('echo c2xlZXA= | base64 -d | sh'), env), { code: 0, stderr: '' });
    assert.deepEqual(rows(), [['worktree-guard', 'unreadable-command-open'], ['generated-file-guard', 'opaque-script-open']]);
    assert.equal(runHook(['live-and-secret-guard'], input(broken), env).code, 2);
    assert.equal(runHook(['tamper-guard'], input(broken), env).code, 2);
    const all = runHook(['bash-guard'], input(broken), env);
    assert.equal(all.code, 2, 'the walls still hold the call');
    assert.deepEqual([...all.stderr.matchAll(/^BLOCKED \(([\w-]+)\)/gm)].map((m) => m[1]), ['live-and-secret-guard', 'tamper-guard']);
    assert.deepEqual(runHook(['worktree-guard'], 'not json', env), { code: 0, stderr: '' }, 'unreadable hook input: a work guard passes');
    assert.deepEqual(rows().at(-1), ['worktree-guard', 'unreadable-input-open']);
    assert.equal(runHook(['worktree-guard'], input('git stash'), env).code, 2, 'a readable command is judged as before');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
