// skill-opening: the parts that decide the verdict, on recorded shapes of agent output, then the whole command with stand-in
// agents first on PATH. No real agent runs here.
import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { fakeBin, makeTmp, runTs, type Ran } from '../test-support/harness.ts';
import { openedIn, readTasks, totals, type Row } from './skill-opening.ts';

const SKILLS = join(import.meta.dirname, '../skills');
const claude = (input: unknown): string => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input }] } });
const codex = (command: string): string => JSON.stringify({ type: 'item.completed', item: { type: 'command_execution', command } });
const row = (want: string | null, opened: string[], worked = true): Row => ({ agent: 'claude', want, opened, worked, seconds: 1 });

test('every offered skill has one task, and no task gives its skill away', () => {
  const { skills } = readTasks();
  const offered = readdirSync(SKILLS).filter((name) => /"when"/.test(readFileSync(join(SKILLS, name, 'skill.json'), 'utf8')));
  assert.deepEqual(Object.keys(skills).toSorted(), offered.toSorted(), 'add a task to evals/skill-opening.json for each skill with a "when" line');
  for (const [name, task] of Object.entries(skills)) assert.ok(!task.includes(name), `the task for ${name} names it`);
});

test('a skill counts as open when an agent runs the command or reads the file, not when text mentions it', () => {
  assert.deepEqual(openedIn(claude({ command: 'node .agents/siso-kit.ts skill ui-hub' })), ['ui-hub']);
  assert.deepEqual(openedIn(claude({ file_path: '/kit/skills/ui-hub/SKILL.md' })), ['ui-hub']);
  assert.deepEqual(openedIn(codex('bash -lc "node .agents/siso-kit.ts skill siso-speed-audit"')), ['siso-speed-audit']);
  assert.deepEqual(openedIn(claude({ command: 'node .agents/siso-kit.ts skill' })), [], 'listing the skills opens none');
  assert.deepEqual(openedIn(JSON.stringify({ type: 'user', message: { content: 'node .agents/siso-kit.ts skill ui-hub' } })), []);
  assert.deepEqual(openedIn('warning: not json'), []);
});

test('8 of 10 passes and 7 of 10 does not; a needless open or a dead run also fails', () => {
  const need = (right: number): Row[] => Array.from({ length: 10 }, (_, i) => row('ui-hub', i < right ? ['ui-hub'] : ['siso-speed-audit']));
  assert.equal(totals(need(8))[0]?.ok, true);
  assert.deepEqual(totals(need(7))[0], { agent: 'claude', right: '7/10', needless: '0/0', failed: 0, ok: false });
  assert.equal(totals([...need(10), row(null, ['ui-hub']), row(null, [])])[0]?.ok, false, 'one needless open in two');
  assert.equal(totals([...need(10), row('ui-hub', [], false)])[0]?.failed, 1);
  assert.equal(totals([row('ui-hub', [], false)])[0]?.ok, false, 'an agent that never ran proves nothing');
});

const quote = (s: string): string => `'${s.replaceAll("'", `'\\''`)}'`;
/** Runs the command with stand-ins for both agents. Each checks the demo repo, logs its arguments, then does `act` with $skill set to
 * the skill its task needs ('' for none). Also returns what the run left in its temp directory. */
function withStandIns(t: TestContext, act: string, ...args: string[]): Ran & { readonly calls: string; readonly left: readonly string[] } {
  const dir = makeTmp(t, 'skill-opening'), bin = join(dir, 'bin'), tmp = join(dir, 'tmp'), log = join(dir, 'calls'), { repo, skills } = readTasks();
  mkdirSync(tmp);
  const cases = Object.entries(skills).map(([name, task]) => `*${quote(task)}*) skill=${name};;`).join('\n');
  const body = `for f in ${Object.keys(repo).map(quote).join(' ')} .git .agents/siso-kit.ts; do [ -e "$f" ] || exit 3; done
grep -q '^A small billing service' README.md && [ "$(grep -c '^export' packages/lease/lease.ts)" = 3 ] && grep -q '^## Skills' AGENTS.md || exit 3
echo "$(basename "$0") $*" >> ${quote(log)}
skill=; case "$*" in ${cases} esac
${act}`;
  for (const agent of ['claude', 'codex']) fakeBin(bin, agent, body);
  const r = runTs('evals/skill-opening.ts', args, { env: { PATH: `${bin}${delimiter}${process.env['PATH'] ?? ''}`, TMPDIR: tmp }, timeoutMs: 60_000 });
  return { ...r, calls: readFileSync(log, 'utf8'), left: readdirSync(tmp) };
}
// Claude's line arrives in two pieces, as a real pipe may cut it.
const opens = (name: string): string => `case "$0" in
*claude) printf '{"type":"assistant","message":{"content":[{"type":"tool_use","input":{"command":"node .agents/siso-kit.ts sk'
  sleep 0.05; printf 'ill %s"}}]}}\\n' "${name}";;
*) printf '{"item":{"type":"command_execution","command":"node .agents/siso-kit.ts skill %s"}}\\n' "${name}";; esac`;
const EDITS = `case "$0" in
*claude) echo '{"type":"assistant","message":{"content":[{"type":"tool_use","input":{}}]}}';;
*) echo '{"item":{"type":"file_change"}}';; esac`;

test('the whole command: each agent gets every task in its own copy of the repo and is stopped once the right skill is open', (t) => {
  const r = withStandIns(t, `if [ -n "$skill" ]; then ${opens('$skill')}; exec sleep 300; fi\n${EDITS}`, '--jobs', '8');
  const lines = r.stdout.trimEnd().split('\n'), ok = 'right skill 10/10, opened when not needed 0/4, failed runs 0: ok';
  assert.deepEqual(lines.slice(-2), [`claude: ${ok}`, `codex: ${ok}`], r.stderr);
  assert.equal(r.status, 0);
  const rows = lines.slice(0, -2).map((l) => JSON.parse(l) as Row);
  assert.equal(rows.length, 28);
  for (const row of rows) assert.deepEqual(row.opened, row.want === null ? [] : [row.want]);
  // Without these an agent would bring the caller's own skills along, or print nothing this command can read.
  assert.equal(r.calls.match(/^claude -p .* --output-format stream-json --verbose --setting-sources project /gm)?.length, 14);
  assert.equal(r.calls.match(/^codex exec --json --skip-git-repo-check -s workspace-write /gm)?.length, 14);
  assert.deepEqual(r.left, [], 'every copy of the repo is gone');
});

test('an agent that opens the wrong skill, or one it does not need, exits 1; one that never acts exits 2', (t) => {
  const wrong = withStandIns(t, opens('not-this-one'), '--agents', 'claude', '--reps', '2', '--jobs', '8');
  assert.match(wrong.stdout, /^claude: right skill 0\/20, opened when not needed 8\/8, failed runs 0: NOT OK$/m);
  assert.equal(wrong.status, 1);
  const dead = withStandIns(t, 'exit 1', '--agents', 'codex', '--jobs', '8');
  assert.match(dead.stdout, /^codex: right skill 0\/0, opened when not needed 0\/0, failed runs 14: NOT OK$/m);
  assert.equal(dead.status, 2);
  const unknown = runTs('evals/skill-opening.ts', ['--agents', 'claude,gemini']);
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /unknown agent gemini; use claude, codex/);
});
