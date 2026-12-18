// The glob words shell-normalize records for command-guard (Cmd.globs), and command-guard's on-disk expansion at its
// edges: a bracket or ? glob, and the 10,000-entry cap exactly.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { evaluate, loadContext, parsePayload } from '../.agents/hooks/command-guard.ts';
import { type Cmd, normalize } from '../.agents/hooks/shell-normalize.ts';

const repo = mkdtempSync(join(tmpdir(), 'bedrock-shell-globs-'));
spawnSync('git', ['init', '-q', '-b', 'main', repo]);
after(() => rmSync(repo, { recursive: true, force: true }));

const put = (f: string): void => { mkdirSync(join(repo, f, '..'), { recursive: true }); writeFileSync(join(repo, f), ''); };
const blocked = (command: string): boolean => {
  const p = parsePayload(JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd: repo }));
  const env = { PATH: process.env['PATH'] ?? '/usr/bin:/bin', HOME: repo, CLAUDE_PROJECT_DIR: repo, SISO_LIVE_HOSTS: '' };
  return evaluate('live-and-secret-guard', p, loadContext(p, env)) !== null;
};
const first = (command: string): Cmd => {
  const c = normalize(command).cmds[0];
  assert.ok(c, command);
  return c;
};

test('Cmd.globs holds the unquoted glob words only, and none that the command also writes quoted', () => {
  assert.deepEqual(first('cat *.txt a.txt').globs, ['*.txt']);
  assert.deepEqual(first('cat a.txt').globs, []);
  assert.deepEqual(first(`cat '*.txt' "*.md"`).globs, []);
  assert.deepEqual(first("find . -name '.e*' -o -name .e*").globs, []);
  const plain = first('cat a.txt');
  assert.deepEqual([plain.dynamicName, plain.dynamicArgs], [false, false]);
  const redirect = first('> out.txt');
  assert.deepEqual([redirect.argv, redirect.dynamicName, redirect.dynamicArgs, redirect.globs], [['true'], false, false, []]);
});

test('a bracket or ? glob that reaches a key on disk is blocked, and the 10,000-entry cap is exact', () => {
  put('server.pem');
  assert.ok(blocked('cat server.p[e]m'), 'a bracket expression stands for one character');
  assert.ok(blocked('cat server.pe?'), '? stands for one character');
  for (let i = 0; i < 9_999; i++) put(`big/f${i}`);
  put('big/.eslintrc');
  assert.ok(!blocked('cat big/.e*'), 'exactly 10,000 entries: expanded, and .eslintrc is no secret');
  put('big/f9999');
  assert.ok(blocked('cat big/.e*'), '10,001 entries: judged as written');
});

test('a quoted heredoc body is text: an apostrophe in it is no quote, inside $( ) and <( ) as at the top level', () => {
  const ok = [
    "cat <<'EOF'\nit's\nEOF", "git commit -m \"$(cat <<'EOF'\nfix: it's done\nEOF\n)\"", "x=$(cat <<'EOF'\nit's\nEOF\n)",
    "echo $(cat <<EOF\nwon't\nEOF\n)", "diff <(cat <<'A'\nit's\nA\n) b", "x=$(cat <<-'EOF'\n\tdon't\n\tEOF\n)", "echo $(( 1 << 2 ))",
    // the body starts on the line after its heredoc, not on the delimiter's last letter: a one-letter delimiter
    "x=$(cat <<E\nit's\nE\n)",
    // two heredocs on one line wait for the newline, then both bodies are skipped in order
    "x=$(cat <<A; cat <<'B'\na\nA\nit's\nB\n)", "x=$(cat <<'EOF'\nEOF\n)", "x=$(cat <<''\n\n)",
    // a shift is no heredoc: arithmetic never opens one, and << with nothing after it opens none inside $( )
    "echo $(( 1 << 2\n))", "x=$(echo $((1 <<\n2)))",
    // a process substitution starts at its own (, not at a quote that ends the word before it
    "cat ')'<(echo x)",
  ];
  assert.deepEqual(ok.filter((c) => normalize(c).broken !== null), []);
  const commit = normalize("git commit -m \"$(cat <<'EOF'\nfix: it's done\nEOF\n)\" && cat .env").cmds.map((c) => c.argv);
  assert.deepEqual(commit, [['cat'], ['git', 'commit', '-m', "fix: it's done"], ['cat', '.env']], 'the body is the message; the next command is still read');
  assert.equal(normalize("x=$(cat <<'EOF'\nit's\n)").broken, 'unterminated $( )', 'a heredoc that never closes is still unreadable');
  assert.ok(blocked("git commit -m \"$(cat <<'EOF'\nit's\nEOF\n)\" && cat .env"), 'what follows the heredoc is still judged');
});
