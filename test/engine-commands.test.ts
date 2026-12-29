import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';

function temp(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'commands-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function cli(exit: number, ...args: string[]) {
  const result = spawnSync(process.execPath, ['bin/siso.ts', ...args], { encoding: 'utf8' });
  assert.equal(result.status, exit, args[0] + ' ' + result.stderr);
  return result.stdout + result.stderr;
}

test('EDG emits checked contracts, test suite and forward migration and refuses a lossy change', t => {
  const dir = temp(t), original = 'test/fixtures/canary/app/graph.edg.json', next = join(dir, 'next.json');
  writeFileSync(next, readFileSync(original, 'utf8').replace('"label":', '"description": "text public nullable", "label":'));
  assert.match(cli(0, 'edg-compile', next, '--all', '--previous', original, '--out', dir), /PROVEN sample-app/);
  const read = (name: string) => readFileSync(join(dir, name), 'utf8');
  assert.match(read('openapi.json'), /"\/items"/);
  assert.match(read('mcp-tools.json'), /description/);
  assert.match(read('chaos.test.ts'), /everyStop/);
  assert.match(read('migration.sql'), /ADD COLUMN description/);
  assert.match(cli(1, 'edg-compile', original, '--all', '--previous', next, '--out', dir), /loses .*description/);
});

test('screen and benchmark commands run on fixture data and radar makes a bounded offline plan', t => {
  assert.match(cli(0, 'screen-matrix', '--json'), /"ok": true/);
  assert.match(cli(0, 'structure-lock', '--json'), /"ok": true/);
  assert.match(cli(0, 'bench-matrix', '--mode', 'scan', '--repo', 'test/fixtures/canary/app', '--out-dir', temp(t), '--json'), /siso.bench-auto-manifest/);
  assert.match(cli(0, 'radar-harvest', '--plan', '--limit', '1'), /"count": 1/);
});

test('workflow check reads the scheduled canary and structural gates reject an orphan migration', t => {
  const dir = temp(t), flow = '.github/workflows/bedrock-canary.yml', config = join(dir, 'gates.json');
  mkdirSync(join(dir, '.github/workflows'), { recursive: true });
  writeFileSync(join(dir, flow), readFileSync(flow));
  assert.match(cli(0, 'workflow-credentials', dir), /1 workflow\(s\), 0 finding/);
  writeFileSync(config, '{"orphanMigrations":{"roots":["db"]}}');
  writeFileSync(join(dir, '0001_add.sql'), 'SELECT 1;');
  assert.match(cli(1, 'structural-gates', '--repo', dir, '--config', config, '--json'), /orphan-migration/);
});

test('tool dispatch forwards AST arguments and preserves clock and isolation refusals', () => {
  assert.match(cli(0, 'ast-grep', '--version'), /ast-grep \d/);
  assert.match(cli(2, 'warp-test', 'unknown.test.ts'), /not there: unknown.test.ts/);
  assert.match(cli(2, 'proved-worlds'), /<store> -- <command/);
});
