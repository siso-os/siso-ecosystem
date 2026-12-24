// The live-and-secret guard in process (no hook spawn): every configured LIVE host is blocked, the first as much as the
// last, a DEV host passes, and with no host configured nothing is blocked by name. Fast enough to guard mutants.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { evaluate, loadContext, parsePayload, runHook, type Verdict } from '../.agents/hooks/command-guard.ts';

const repo = mkdtempSync(join(tmpdir(), 'bedrock-command-guard-'));
spawnSync('git', ['init', '-q', '-b', 'main', repo]);
after(() => rmSync(repo, { recursive: true, force: true }));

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

// ---- 2.21.0 fail-open, planted in a copy of the hooks: a parser crash, and a throw inside a work guard ----
test('a parser crash blocks each wall with the error it hit; a work guard that throws passes with a ledger row', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bedrock-planted-'));
  const hooks = join(import.meta.dirname, '..', '.agents', 'hooks');
  const plant = (file: string, from: string, to: string): void => {
    const text = readFileSync(join(hooks, file), 'utf8');
    assert.ok(text.includes(from), `${file} still holds the line the probe plants into`);
    writeFileSync(join(dir, file), text.replace(from, to));
  };
  const head = 'export function normalize(command: string, readScript: ScriptReader | null = null): Normalized {';
  plant('shell-normalize.ts', head, `${head}\n  if (command.startsWith('planted-crash')) throw new Error('planted crash');`);
  const wt = "case 'worktree-guard': return n ? worktree(n, ctx) : null;";
  plant('command-guard.ts', wt,
    "case 'worktree-guard': if (n?.cmds.some((c) => c.name === 'planted-throw')) throw new Error('planted throw'); return n ? worktree(n, ctx) : null;");
  const ledger = join(dir, 'ledger', 'l.jsonl');
  const run = (command: string) => spawnSync(process.execPath, [join(dir, 'command-guard.ts'), 'bash-guard'], {
    input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd: repo }), encoding: 'utf8',
    env: { PATH: process.env['PATH'] ?? '/usr/bin:/bin', HOME: repo, CLAUDE_PROJECT_DIR: repo, SISO_LIVE_HOSTS: '', SISO_GUARD_LEDGER: ledger },
  });
  const rows = (): string[] => existsSync(ledger)
    ? readFileSync(ledger, 'utf8').trimEnd().split('\n').map((l) => JSON.parse(l) as Record<string, string>).map((r) => `${r['guard']} ${r['rule']}`)
    : [];
  try {
    const crash = run('planted-crash now');
    const why = 'the command cannot be read (the parser failed: planted crash); a guard that cannot read a command blocks it.';
    assert.deepEqual([crash.status, crash.stderr], [2, ['live-and-secret-guard', 'tamper-guard']
      .map((g) => `BLOCKED (${g}): ${why}\nFix: split the command into simpler steps.\nSee: .agents/hooks/shell-normalize.ts\n`).join('')]);
    assert.deepEqual(rows(), ['live-and-secret-guard unreadable-command', 'tamper-guard unreadable-command',
      'generated-file-guard unreadable-command-open', 'worktree-guard unreadable-command-open']);
    const thrown = run('planted-throw; git status');
    assert.deepEqual([thrown.status, thrown.stderr], [0, ''], 'the work guard threw: the call passes');
    assert.deepEqual(rows().slice(4), ['worktree-guard guard-error-open']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- a filter on a search is no read; a recursive rm is judged by what it can take out ----
const PATH_ONLY = { PATH: process.env['PATH'] ?? '/usr/bin:/bin' };

test('a lane of its own may stage and commit everything; the checkout others share may not', () => {
  const base = mkdtempSync(join(tmpdir(), 'bedrock-own-lane-'));
  try {
    const shared = join(base, 'shared');
    const lane = join(base, 'lane');
    const git = (...args: readonly string[]): number | null => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args]).status;
    assert.equal(git('init', '-q', '-b', 'main', shared), 0);
    assert.equal(git('-C', shared, 'commit', '-q', '--allow-empty', '-m', 'first'), 0);
    assert.equal(git('-C', shared, 'worktree', 'add', '-q', lane), 0);
    const from = (cwd: string, command: string): string => {
      const p = parsePayload(JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd }));
      return evaluate('worktree-guard', p, loadContext(p, { ...PATH_ONLY, HOME: base, CLAUDE_PROJECT_DIR: cwd }))?.what ?? 'pass';
    };
    const sweeping = ['git add -A', 'git add .', 'git add -u', 'git commit -qam x'];
    assert.deepEqual(sweeping.map((c) => from(lane, c)), sweeping.map(() => 'pass'));
    assert.deepEqual(sweeping.map((c) => from(shared, `cd ${lane} && ${c}`)), sweeping.map(() => 'pass'), 'judged where the command runs');
    for (const c of sweeping) assert.match(from(shared, c), /including other agents' work/, c);
    for (const c of sweeping) assert.match(from(lane, `cd ${shared} && ${c}`), /including other agents' work/, c);
    assert.equal(from(shared, 'git add -A src/a.ts docs'), 'pass', 'its files are named');
    for (const c of ['git stash', 'git reset --hard', 'git checkout -- .']) assert.notEqual(from(lane, c), 'pass', c);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

// ---- 2.23.1 (client repo PR review, mutation survivors): each rule the guard still holds has a probe of its own ----
test('each hook skip, rm --no-preserve-root, a bare rm * and an unreadable gates.config.json block (a parser crash is pinned above)', () => {
  const guard = (g: Verdict['guard'], command: string, cwd = repo, extra: Record<string, string> = {}): string => {
    const p = parsePayload(JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd }));
    return evaluate(g, p, loadContext(p, { ...PATH_ONLY, HOME: join(cwd, '.home'), CLAUDE_PROJECT_DIR: cwd, SISO_LIVE_HOSTS: '', ...extra }))?.what ?? 'pass';
  };
  const skips: ReadonlyArray<readonly [string, string]> = [
    ['LEFTHOOK=0 git commit -m x', '`LEFTHOOK=0` switches the commit hooks off.'], ['SKIP=lint git commit -m x', '`SKIP=lint` switches the commit hooks off.'],
    ['PRE_COMMIT_ALLOW_NO_CONFIG=1 git commit -m x', '`PRE_COMMIT_ALLOW_NO_CONFIG=1` switches the commit hooks off.'],
    ['git config core.hooksPath /dev/null', '`git config core.hooksPath /dev/null` points git at another hooks directory, which skips the verify hooks.'],
  ];
  assert.deepEqual(skips.map(([c]) => [c, guard('tamper-guard', c)]), skips.map(([c, w]) => [c, w]));
  for (const c of ['LEFTHOOK=1 git commit -m x', 'SKIP= git commit -m x', 'git config core.editor vim']) assert.equal(guard('tamper-guard', c), 'pass', c);
  for (const c of ['rm --no-preserve-root -rf scratch/x', 'rm --no-preserve-root build.log']) {
    assert.match(guard('worktree-guard', c), /disables rm's root protection/, c);
  }
  for (const c of ['rm *', 'rm -f .*', 'rm /*']) assert.match(guard('worktree-guard', c), /deletes everything under/, c);
  assert.equal(guard('worktree-guard', 'rm -f build.log'), 'pass');
  const broken = mkdtempSync(join(tmpdir(), 'bedrock-broken-config-'));
  try {
    spawnSync('git', ['init', '-q', '-b', 'main', broken]);
    writeFileSync(join(broken, 'gates.config.json'), '{ not json');
    assert.match(guard('live-and-secret-guard', 'ls', broken), /^gates\.config\.json cannot be read, so the LIVE host list is unknown/);
    assert.equal(guard('live-and-secret-guard', 'ls', broken, { SISO_LIVE_HOSTS: 'live.example.com' }), 'pass', 'hosts from the environment are known');
  } finally {
    rmSync(broken, { recursive: true, force: true });
  }
});
