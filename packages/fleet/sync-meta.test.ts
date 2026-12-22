import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkStatusFreshness, runSyncMeta, STATUS_FILE, STATUS_MAX_BYTES, statusText } from './sync-meta.ts';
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
    const said = `${field} drift: committed=${JSON.stringify(value)} expected=${JSON.stringify(good[field])}`;
    assert.deepEqual(stale.reasons, [said]);
  }
  assert.deepEqual(checkStatusFreshness(dir, JSON.stringify(good)).reasons, ['non-canonical JSON formatting']);
  assert.equal(checkStatusFreshness(dir, '').ok, false);
  assert.equal(checkStatusFreshness(dir, '[]').ok, false);
  assert.equal(checkStatusFreshness(dir, '{').ok, false);
});

test('sync-meta writes the status its own --check accepts, and --check names the file a hand edit left stale', (t) => {
  const dir = makeMiniRepo(t), file = join(dir, STATUS_FILE);
  mkdirSync(join(dir, 'corpus'));
  writeFileSync(join(dir, 'corpus/corpus-index.json'), JSON.stringify({ entries: [] }));
  assert.equal(runSyncMeta(['--repo', dir, '--check']), 1, 'nothing written yet');
  assert.equal(runSyncMeta(['--repo', dir]), 0);
  assert.equal(readFileSync(file, 'utf8'), statusText(dir));
  assert.equal(runSyncMeta(['--repo', dir, '--check']), 0);
  writeFileSync(file, statusText(dir).replace('2.7.0', '2.7.1'));
  assert.equal(runSyncMeta(['--repo', dir, '--check']), 1);
});

test('sync-meta: a status one byte over its cap is refused, one at the cap is not', (t) => {
  const dir = makeMiniRepo(t), version = (v: string): void => writeFileSync(join(dir, 'package.json'), JSON.stringify({ version: v }));
  version('');
  const room = STATUS_MAX_BYTES - Buffer.byteLength(statusText(dir));
  version('v'.repeat(room));
  assert.equal(Buffer.byteLength(statusText(dir)), STATUS_MAX_BYTES);
  version('v'.repeat(room + 1));
  assert.throws(() => statusText(dir), /BEDROCK-STATUS\.json is 401 bytes, cap 400/);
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
