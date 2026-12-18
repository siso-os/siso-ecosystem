// Machine gate for skills/siso-dispatch-brief: brief-lint.py keeps every FAIL rule (exit 64) of the two lints it replaced and
// adds the WARN rules (exit 0) for briefs that build: a landing deliverable, an explicit model and effort, only Opus writes code.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { KIT_ROOT, makeTmp, put } from '../test-support/support.ts';

const SKILL = join(KIT_ROOT, 'skills', 'siso-dispatch-brief');
const LINT = join(SKILL, 'brief-lint.py');
const CLEAN = [
  'TASK: T-1', 'GOAL: add the config parser', 'MODEL: claude-opus-5-5, effort: high',
  'CONSTRAINTS: write only src/parser/**', 'Deliverable: merged PR with tests',
  'RETURN: PR URL, first line PASS or FAIL', 'STOP: when the PR is green, or after 40 turns', '',
].join('\n');

interface Lint { readonly status: number | null; readonly out: string; readonly warns: string[]; readonly fails: string[] }
function lint(brief: string, args: readonly string[] = [], env: NodeJS.ProcessEnv = {}): Lint {
  const r = spawnSync('python3', ['-I', LINT, ...args, ...(args.some((a) => !a.startsWith('--')) ? [] : ['-'])],
    { input: brief, encoding: 'utf8', env: { ...process.env, BRIEF_LINT_WARN: '', ...env } });
  const ids = (kind: string): string[] => [...r.stderr.matchAll(new RegExp(`^${kind} ([\\w-]+): `, 'gm'))].map((m) => m[1] ?? '');
  return { status: r.status, out: r.stderr, warns: ids('WARN'), fails: ids('FAIL') };
}
const without = (line: RegExp): string => CLEAN.split('\n').filter((l) => !line.test(l)).join('\n');
const plus = (...lines: string[]): string => `${CLEAN}${lines.join('\n')}\n`;

test('a brief with a merged-PR deliverable, model and effort passes clean', () => {
  const r = lint(CLEAN);
  assert.equal(r.status, 0, r.out);
  assert.deepEqual([r.warns, r.fails], [[], []], r.out);
  assert.match(r.out, /^brief-lint: OK \(0 warnings\)$/m);
});

test('the SKILL.md brief template lints clean', () => {
  const md = readFileSync(join(SKILL, 'SKILL.md'), 'utf8');
  const block = /```text\n([\s\S]*?)```/.exec(md)?.[1];
  assert.ok(block, 'SKILL.md has a ```text brief template');
  const r = lint(block);
  assert.equal(r.status, 0, r.out);
  assert.deepEqual([r.warns, r.fails], [[], []], r.out);
});

test('existing FAIL rules still reject with exit 64', () => {
  const cases: [string, string][] = [
    [without(/^RETURN:/), 'return-contract'],
    [without(/^STOP:/), 'stop-bound'],
    [plus('If it is big, fan it WIDE.'), 'fan-out-poison'],
    [plus('Spawn haiku sub-agents for each file.'), 'fan-out-poison'],
    [plus('Then fan out further.'), 'fan-out-poison'],
    [plus('When done, continue your lane.'), 'reuse-poison'],
    [plus('Keep this session open.'), 'reuse-poison'],
    [plus('Reuse the pane afterwards.'), 'reuse-poison'],
    [plus('Next task: rename the module.'), 'reuse-poison'],
    [plus('CONTINUES: T-2'), 'continues-match'],
    [plus('TASK: T-3', 'CONTINUES: T-1'), 'continues-match'],
  ];
  for (const [brief, id] of cases) {
    const r = lint(brief);
    assert.equal(r.status, 64, `${id}: ${r.out}`);
    assert.ok(r.fails.includes(id), `${id}: ${r.out}`);
    assert.match(r.out, /^brief-lint: REJECTED/m);
  }
});

test('FAIL rules accept every spelling either old lint accepted', () => {
  for (const ret of ['Return only the diff.', 'OUTPUT: table', 'Write DONE.txt', 'line 1 = PASS', 'PASS | FAIL first']) {
    assert.equal(lint(`${without(/^RETURN:/)}${ret}\n`).status, 0, ret);
  }
  for (const stop of ['stop after 3 turns', 'one-shot', 'a budget of 9 turns', 'at most 5 greps', 'at most 4 files']) {
    assert.equal(lint(`${without(/^STOP:/)}${stop}\n`).status, 0, stop);
  }
  assert.equal(lint(plus('CONTINUES: T-1')).status, 0, 'a CONTINUES naming the single TASK passes');
});

test('advisory mode prints failures but exits 0; a file argument works like stdin', (t) => {
  const bad = without(/^RETURN:/);
  for (const r of [lint(bad, ['--warn-only']), lint(bad, [], { BRIEF_LINT_WARN: '1' })]) {
    assert.equal(r.status, 0, r.out);
    assert.deepEqual(r.fails, ['return-contract']);
    assert.match(r.out, /advisory pass/);
  }
  const dir = makeTmp(t, 'brief-lint');
  put(dir, { 'bad.md': bad, 'ok.md': CLEAN });
  assert.equal(lint('', [join(dir, 'bad.md')]).status, 64);
  assert.equal(lint('', [join(dir, 'ok.md')]).status, 0);
});

test('old WARN rules: no constraints line, brief over 24000 bytes', () => {
  const r = lint(without(/^CONSTRAINTS:/));
  assert.deepEqual([r.status, r.warns], [0, ['constraints']], r.out);
  const big = lint(plus(`NOTES: ${'x'.repeat(24_100)}`));
  assert.deepEqual([big.status, big.warns], [0, ['size']], big.out);
});

test('no-landing: warns without a merged PR, deploy or measured proof, unless the brief is MODE: research', () => {
  const audit = without(/^Deliverable:/);
  const r = lint(audit);
  assert.deepEqual([r.status, r.warns], [0, ['no-landing']], r.out);
  assert.match(r.out, /^WARN no-landing: .*MODE: research/m);
  assert.deepEqual(lint(`MODE: research\n${audit}`).warns, []);
  assert.deepEqual(lint(`${audit}Mark audits with MODE: research.\n`).warns, ['no-landing'], 'the marker must start a line');
  for (const d of ['DELIVERABLE: one merge-ready PR', 'Deploy the worker and check the live URL', 'Return a measured proof']) {
    assert.deepEqual(lint(`${audit}${d}\n`).warns, [], d);
  }
});

test('model-effort: warns on no model, or a model without effort; accepts both spellings', () => {
  const none = lint(without(/^MODEL:/));
  assert.deepEqual([none.status, none.warns], [0, ['model-effort']], none.out);
  assert.match(none.out, /names no model/);
  const noEffort = lint(`${without(/^MODEL:/)}model: claude-opus-5-5\n`);
  assert.deepEqual(noEffort.warns, ['model-effort'], noEffort.out);
  assert.match(noEffort.out, /no effort/);
  assert.deepEqual(lint(`${without(/^MODEL:/)}Worker: Opus 5.5 / high\n`).warns, []);
  assert.deepEqual(lint(`${without(/^MODEL:/)}Effort high.\n`).warns, ['model-effort'], 'effort alone names no model');
});

test('opus-writes: warns when Haiku or Sonnet is assigned to write code; reading and checking are fine', () => {
  for (const line of ['Haiku: implement the parser', 'Sonnet fixes the failing test', 'Then have Sonnet write the migration']) {
    const r = lint(plus(line));
    assert.deepEqual([r.status, r.warns], [0, ['opus-writes']], `${line}: ${r.out}`);
  }
  const declared = lint(CLEAN.replace('claude-opus-5-5', 'claude-sonnet-5-5').replace('add the', 'implement the'));
  assert.deepEqual(declared.warns, ['opus-writes'], declared.out);
  for (const line of [
    'TEAM: only Opus writes code; Haiku and Sonnet read, scout and check',
    'Use Haiku/Sonnet helpers only to read or check.',
    'Haiku never writes code.',
    'For example "Haiku: implement the parser" is flagged.',
  ]) assert.deepEqual(lint(plus(line)).warns, [], line);
});
