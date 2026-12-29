import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { parseJson } from '../packages/contract/contract.api.ts';

const root = resolve(import.meta.dirname, '..');
function run(cwd: string, args: string[], manifest?: string) {
  const env = { ...process.env };
  delete env['SISO_CANARY_MANIFEST'];
  if (manifest) env['SISO_CANARY_MANIFEST'] = manifest;
  const result = spawnSync(process.execPath, [join(root, 'bin/siso-canary-trial.ts'), ...args], { cwd, env, encoding: 'utf8' });
  return { status: result.status, report: parseJson(result.stdout) };
}

test('default app runs a real graph proof using the candidate, from outside the checkout', () => {
  const { status, report } = run(tmpdir(), []);
  assert.equal(status, 0);
  assert.match(JSON.stringify(report), /edg-compile PROVEN sample-app/);
});

test('a planted regression refuses the trial and identifies the consumer, check and output', t => {
  const dir = mkdtempSync(join(tmpdir(), 'trial-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const manifest = join(dir, 'consumers.json');
  const command = ['node', 'check.cjs', '{bedrock}'];
  writeFileSync(manifest, JSON.stringify({ consumers: [
    { name: 'catalog', cwd: '.', checks: [{ name: 'contract', command }] },
    { name: 'second', cwd: '.', checks: [{ name: 'green', command: ['node', '-e', 'console.log("ok")'] }] },
  ] }));
  const check = join(dir, 'check.cjs');
  writeFileSync(check, 'require("node:assert/strict").equal(process.argv[2], process.env.BEDROCK_ROOT)');
  assert.equal(run(root, [], manifest).status, 0);
  writeFileSync(check, 'console.log("wrong status"); process.exitCode = 7');
  assert.deepEqual(run(root, ['--manifest', manifest], 'absent.json'), { status: 1, report: {
    verdict: 'refused', results: [
      { consumer: 'catalog', check: 'contract', verdict: 'refused', stdoutTail: 'wrong status\n', exit: 7, error: 'exit 7' },
      { consumer: 'second', check: 'green', verdict: 'pass', stdoutTail: 'ok\n', exit: 0 },
    ],
  } });
  writeFileSync(manifest, '{"consumers":[]}');
  assert.equal(run(root, [], manifest).status, 2);
});

test('the candidate rejects an incompatible change to a previously green app', t => {
  const dir = mkdtempSync(join(tmpdir(), 'consumer-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  cpSync(join(root, 'test/fixtures/canary'), dir, { recursive: true });
  const manifest = join(dir, 'consumer.json'), graph = join(dir, 'app/graph.edg.json');
  assert.equal(run(dir, [], manifest).status, 0);
  writeFileSync(graph, readFileSync(graph, 'utf8').replace('text public required', 'invalid public required'));
  const { status, report } = run(dir, [], manifest);
  assert.equal(status, 1);
  assert.match(JSON.stringify(report), /"verdict":"refused".*"consumer":"sample-app","check":"graph-contract".*EDG_BAD_VALUE/);
});
