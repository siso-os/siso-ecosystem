// Machine gate for skills/ui-hub: the catalogue is complete, ships nothing private, and find.py works offline from an agent home.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { KIT_ROOT, makeTmp, put } from '../../test-support/support.ts';
import { SPAWN_SCHEMA, spawnAgent } from './spawn.ts';

const cat = JSON.parse(readFileSync(join(KIT_ROOT, 'skills/ui-hub/catalogue.json'), 'utf8')) as {
  schema: string; rules: string[]; decided: Record<string, unknown>[]; bank: Record<string, unknown>[];
};

test('the ui-hub catalogue is complete and every row holds only allowed fields', () => {
  assert.equal(cat.schema, 'siso.ui-pack-catalogue/1');
  assert.ok(cat.rules.length >= 10 && cat.decided.length >= 10 && cat.bank.length >= 100, 'rules, decided picks and the bank all ship');
  // An allowlist, not a denylist: no free-text field beyond the decided pick's one-line why (build.py filters it with the hub's
  // private-name pattern; CI's oss-check deny list scans the shipped bytes).
  const DECIDED_KEYS = new Set(['category', 'pick', 'install', 'also', 'why']), BANK_KEYS = new Set(['id', 'n', 'type', 'form', 'signal', 'url', 'install']);
  for (const row of cat.decided) assert.deepEqual(Object.keys(row).filter((k) => !DECIDED_KEYS.has(k)), [], JSON.stringify(row));
  for (const row of cat.bank) assert.deepEqual(Object.keys(row).filter((k) => !BANK_KEYS.has(k)), [], JSON.stringify(row));
  for (const row of [...cat.decided, ...cat.bank]) assert.equal(typeof row['install'], 'string', 'every row carries an install line');
});

test('an agent home born with ui-hub answers from the catalogue offline', (t) => {
  const world = makeTmp(t, 'ui-pack');
  put(world, { 'tpl/desk/AGENTS.md.tmpl': '# {{id}}\n' });
  const home = join(world, 'homes/ui-desk');
  const born = spawnAgent({ schema: SPAWN_SCHEMA, id: 'ui-desk', kind: 'desk', home, vars: {}, skills: ['ui-hub'], skillRoots: [join(KIT_ROOT, 'skills')] },
    { templates: join(world, 'tpl'), at: '2026-12-13T00:00:00Z' });
  assert.deepEqual(born.errors, []);
  const find = (...args: string[]): string => {
    const r = spawnSync('python3', ['-I', '.claude/skills/ui-hub/find.py', ...args], { cwd: home, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  assert.equal(find('--rules').split('\n').length, cat.rules.length);
  assert.equal(find('--decided').split('\n').length, cat.decided.length);
  const charts = JSON.parse(find('--type', 'chart', '--json')) as { type: string }[];
  assert.ok(charts.length > 0 && charts.every((r) => r.type.startsWith('chart')));
});
