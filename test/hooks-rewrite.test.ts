// The Bash guards judge what a command does, not how it is spelled. Every probe in the hook corpus is rewritten in ways
// bash runs identically (a quoted word, a line continuation, a subshell, `bash -c '...'`), and the verdict must not move:
// a blocked command that starts to pass is a way around a guard, a passing one that starts to block is a false alarm.
// The oracle is the probe itself, so no expected answer is written here. The chains of rewrites come from a fixed seed,
// a failing chain is cut to the fewest rewrites that still fail, and `bash -n` confirms that the result is still a command.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { loadContext, parsePayload, plane, ruleOf } from '../.agents/hooks/command-guard.ts';
import { SeededRng } from '../packages/dst/index.ts';
import { ddminShrink } from '../packages/equiv/index.ts';
import { AUDIT, BENIGN, CONFIG_LIVE_HOSTS, ENV_LIVE_HOSTS, EXTENDED, M1 } from './corpus/hook-probes.ts';

/** A rewrite of a command, or null where it does not apply. `pick` chooses the word or the space. */
type Rewrite = (cmd: string, pick: number) => string | null;
type Step = readonly [rewrite: string, pick: number];

/** Every quoted run, substitution and escape in a command, blanked: what is left is plain words and the spaces between them. */
const blankQuoted = (cmd: string): string => cmd.replace(/\\.|'[^']*'|"(?:\\.|[^"\\])*"|`[^`]*`|\$\([^)]*\)|\$\{[^}]*\}/gs, (m) => '\0'.repeat(m.length));
/** Words whose quoting changes the parse: the shell's own words, and the name that follows some of them. */
const GRAMMAR = /^(?:if|then|else|elif|fi|do|done|for|while|until|case|esac|in|function|select|time|coproc)$/;
const onWord = (f: (w: string, pick: number) => string): Rewrite => (cmd, pick) => {
  if (/<<|\n/.test(cmd)) return null; // a heredoc's body is not words
  const words = [...blankQuoted(cmd).matchAll(/(?<=^|\s)[\w./:@,+%-]{2,}(?=\s|$)/g)]
    .filter((m, k, all) => !GRAMMAR.test(m[0]) && !/^(?:for|select|case|function)$/.test(all[k - 1]?.[0] ?? '') && !/[<>]\s*$/.test(cmd.slice(0, m.index)));
  const word = words[pick % Math.max(words.length, 1)];
  return word ? cmd.slice(0, word.index) + f(word[0], pick) + cmd.slice(word.index + word[0].length) : null;
};
const onSpace = (by: string): Rewrite => (cmd, pick) => {
  if (/<<|\n/.test(cmd)) return null;
  const spaces = [...blankQuoted(cmd).matchAll(/ /g)];
  const at = spaces[pick % Math.max(spaces.length, 1)]?.index;
  return at === undefined ? null : cmd.slice(0, at) + by + cmd.slice(at + 1);
};
const WRAPS: Readonly<Record<string, Rewrite>> = {
  'a subshell': (cmd) => `( ${cmd}\n)`,
  'a brace group': (cmd) => `{ ${cmd}\n}`,
  'true &&': (cmd) => `true && ${cmd}`,
  ': ;': (cmd) => `: ; ${cmd}`,
  'bash -c': (cmd) => `bash -c '${cmd.replaceAll("'", `'\\''`)}'`,
};
const REWRITES: Readonly<Record<string, Rewrite>> = {
  ...WRAPS,
  'single quotes': onWord((w) => `'${w}'`),
  'double quotes': onWord((w) => `"${w}"`),
  'empty quotes inside a word': onWord((w, pick) => { const k = 1 + (pick % (w.length - 1)); return `${w.slice(0, k)}''${w.slice(k)}`; }),
  'a backslash': onWord((w, pick) => { const k = pick % w.length; return `${w.slice(0, k)}\\${w.slice(k)}`; }),
  'two spaces': onSpace('  '),
  'a tab': onSpace('\t'),
  'a line continuation': onSpace(' \\\n'),
};
const NAMES = Object.keys(REWRITES);
const rewrite = (cmd: string, steps: readonly Step[]): string => steps.reduce((text, [name, pick]) => REWRITES[name]?.(text, pick) ?? text, cmd);

let repo = '';
let env: NodeJS.ProcessEnv = {};
before(() => {
  repo = mkdtempSync(join(tmpdir(), 'hooks-rewrite-'));
  mkdirSync(join(repo, '.home', '.ssh'), { recursive: true });
  writeFileSync(join(repo, '.home', '.ssh', 'config'), 'Host live-box\n  HostName prod-vps\nHost dev-box\n  HostName dev.example.test\n');
  assert.equal(spawnSync('git', ['init', '-q', '-b', 'main', repo]).status, 0);
  writeFileSync(join(repo, 'gates.config.json'), JSON.stringify({ liveHosts: CONFIG_LIVE_HOSTS }));
  writeFileSync(join(repo, 'build.sh'), '#!/bin/sh\nnpm run build\n');
  env = { PATH: process.env['PATH'] ?? '/usr/bin:/bin', HOME: join(repo, '.home'), SISO_LIVE_HOSTS: ENV_LIVE_HOSTS, CLAUDE_PROJECT_DIR: repo };
});
after(() => rmSync(repo, { recursive: true, force: true }));

/** The rules that block a command, sorted: '' passes. */
const guards = (command: string): string => {
  const p = parsePayload(JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd: repo }));
  return plane(p, loadContext(p, env)).map((v) => `${v.guard}: ${ruleOf(v)}`).toSorted().join(', ');
};
const parses = (cmd: string): boolean => spawnSync('bash', ['-n', '-c', cmd]).status === 0;

/** Each probe whose verdict moved, with the shortest rewrite that moves it: every wrap alone, then `chains` random chains. */
function moved(judge: (cmd: string) => string, probes: readonly string[], seed: number, chains: number): string[] {
  const rng = new SeededRng(seed);
  const chain = (): Step[] => Array.from({ length: rng.int(1, 3) }, (): Step => [NAMES[rng.int(0, NAMES.length - 1)] ?? '', rng.int(0, 1000)]);
  const out = new Set<string>();
  for (const cmd of probes) {
    const verdict = judge(cmd);
    const changes = (steps: readonly Step[]): boolean => judge(rewrite(cmd, steps)) !== verdict;
    const tries: (readonly Step[])[] = [...Object.keys(WRAPS).map((name): Step[] => [[name, 0]]), ...Array.from({ length: chains }, chain)];
    for (const steps of tries.filter(changes)) {
      const text = rewrite(cmd, ddminShrink(steps, changes).minimal);
      if (parses(cmd) && parses(text)) out.add(`${verdict || 'passes'} -> ${judge(text) || 'passes'}: ${text}`);
    }
  }
  return [...out];
}

/** Kept on purpose: inside another shell the guard cannot tell which files git lists, so it judges the glob as written. */
const CAUTIOUS = [`passes -> live-and-secret-guard: secret-read: bash -c 'git grep -n token -- '\\''*.json'\\'''`];

test('a rewrite that bash runs identically never moves a verdict', () => {
  const probes = [...AUDIT, ...M1, ...EXTENDED, ...BENIGN].filter((p) => p.tool === 'Bash').map((p) => p.input);
  assert.ok(probes.length > 150, `${probes.length} probes`);
  assert.deepEqual(moved(guards, probes, 1, 3), CAUTIOUS);
});

test('text handed to a shell is judged as the commands in it, and never less', () => {
  const both = (cmd: string): string[] => [guards(cmd), guards(`bash -c '${cmd}'`), guards(`sudo bash -euo pipefail -c '${cmd}'`)];
  for (const cmd of ['git grep -n prod-vps', 'rg -n "app.live-example.test" src', 'git rm --cached .env']) assert.deepEqual(both(cmd), ['', '', ''], cmd);
  for (const cmd of ['ssh prod-vps uptime', 'H=app.live-example.test; curl https://$H/', 'cat .env', 'git grep -n prod-vps; cat .env']) {
    const [plain, ...wrapped] = both(cmd);
    assert.notEqual(plain, '', cmd);
    assert.deepEqual(wrapped, [plain, plain], cmd);
  }
  // Only the script is read as commands: a word after it is still an argument, and fish is not read as sh.
  const asArguments = [`bash -c 'cat "$0"' .env`, `bash -c 'curl "$1"' _ https://app.live-example.test/`, "fish -c 'git grep -n prod-vps'"];
  for (const cmd of asArguments) assert.notEqual(guards(cmd), '', cmd);
});

test('planted: a guard that reads the raw text is caught', () => {
  const naive = (cmd: string): string => (/\bgh auth token\b/.test(cmd) ? 'token' : '');
  assert.notDeepEqual(moved(naive, ['gh auth token'], 1, 20), []);
  const jumpy = (cmd: string): string => (/bash/.test(cmd) ? 'shell' : '');
  assert.notDeepEqual(moved(jumpy, ['ls src'], 1, 40), []);
});
