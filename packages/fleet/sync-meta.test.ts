import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkStatusFreshness } from './sync-meta.ts';
import {
  formatTaskRoute,
  HOW_TO_UPDATE_CMD,
  runTaskRouteCli,
  statusOf,
  TASK_ROUTES,
} from './index.ts';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

function makeMiniRepo(t: test.TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'siso-sync-meta-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'skills/demo'), { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'mini', version: '2.7.0' }));
  writeFileSync(join(dir, 'shape-budget.json'), JSON.stringify({ sourceLines: 100, lineLength: 160 }));
  writeFileSync(join(dir, 'skills/demo/SKILL.md'), '---\nname: demo\n---\n# demo\n');
  return dir;
}

test('sync-meta --check: names each field that drifted, refuses a field nobody asked for, and never times the machine', (t) => {
  const dir = makeMiniRepo(t);
  const good = statusOf(dir);
  assert.equal(good['howToUpdate'], HOW_TO_UPDATE_CMD);
  assert.equal(good['howToUpdate'], 'node bin/siso.ts route <task>');
  const check = (status: Record<string, unknown>) => checkStatusFreshness(dir, `${JSON.stringify(status, null, 2)}\n`);
  assert.deepEqual(check(good), { ok: true, reasons: [] });

  for (const [field, value] of [
    ['version', '2.6.9'], ['grade100', 101], ['skillsCount', 0], ['howToUpdate', 'node bin/siso.ts ctx <task>'],
    ['lintBudget', { sourceLines: 1, lineLength: 160 }], ['benchP50Ms', { 'oxlint-1f': 42 }],
  ] as const) {
    const stale = check({ ...good, [field]: value });
    assert.equal(stale.ok, false, field);
    assert.deepEqual(stale.reasons.map((r) => r.split(' ')[0]), [field]);
  }
  assert.deepEqual(checkStatusFreshness(dir, JSON.stringify(good)).reasons, ['non-canonical JSON formatting']);
  assert.equal(checkStatusFreshness(dir, '').ok, false);
  assert.equal(checkStatusFreshness(dir, '[]').ok, false);
  assert.equal(checkStatusFreshness(dir, '{').ok, false);
});

test('task-router: covers all 10 required tasks, each <100 tokens with existing on-disk golden example', () => {
  const expected = [
    'add-gate', 'add-ast-rule', 'add-skill', 'add-bench', 'add-package',
    'speed-up-suite', 'upgrade-consumer', 'add-security-rule', 'add-adr', 'cut-release',
  ];
  assert.deepEqual(TASK_ROUTES.map((r) => r.task), expected);

  const list = runTaskRouteCli(['--list']);
  assert.equal(list.exit, 0);
  for (const slug of expected) {
    assert.ok(list.out.includes(slug), `--list includes ${slug}`);
    const res = runTaskRouteCli([slug]);
    assert.equal(res.exit, 0, res.err);
    const tokens = Math.ceil(Buffer.byteLength(res.out, 'utf8') / 4);
    assert.ok(tokens < 100, `route ${slug} is ${tokens} tokens, expected < 100`);
    const route = TASK_ROUTES.find((r) => r.task === slug);
    assert.ok(route !== undefined);
    assert.equal(res.out, formatTaskRoute(route));
    assert.equal(existsSync(join(REPO_ROOT, route.example)), true, `golden example exists: ${route.example}`);
  }
  assert.equal(runTaskRouteCli(['unknown-task']).exit, 2);
});
