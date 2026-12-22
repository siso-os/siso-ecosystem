// skill-opening: the parts that decide the verdict, on recorded shapes of agent output. No agent runs here.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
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
