import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

function workspace(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'bedrock-security-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function cli(args: string[], status: number) {
  const run = spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 10_000 });
  assert.equal(run.status, status, run.error?.message ?? run.stderr);
  return run;
}

function checkGraph(t: TestContext, from: string, to: string, diagnostic: RegExp) {
  const source = readFileSync('packages/edg/examples/cafe-ops.edg.json', 'utf8');
  const path = join(workspace(t), 'graph.json');
  const args = ['packages/edg/bin/edg-compile.ts', path, '--check'];
  writeFileSync(path, source);
  assert.match(cli(args, 0).stdout, /PROVEN/);
  assert.ok(source.includes(from));
  writeFileSync(path, source.replace(from, to));
  assert.match(cli(args, 1).stderr, diagnostic);
}

test('SQLi boundary refuses punctuation in a SQL schema identifier', t => {
  checkGraph(t, '"schema": "cafe"', '"schema": "cafe;extra"', /EDG_BAD_IDENT: schema/);
});

test('IDOR policy proof rejects reading another customer’s email', t => {
  checkGraph(t, 'list,get * @self', 'list,get id,email @cafe', /not pinned to the data subject/);
});

test('authentication bypass policy proof refuses anonymous writes', t => {
  checkGraph(t, 'allow customer update', 'allow anonymous update', /anonymous tier "anonymous" is granted update/);
});

test('SSRF guard refuses an external origin during request planning', () => {
  const guard = 'packages/ui-verify/dev-fuzz-guard.ts';
  assert.match(cli([guard, 'http://localhost', '--dry-run'], 0).stdout, /bombadil/);
  assert.match(cli([guard, 'https://external.invalid', '--dry-run'], 1).stderr, /REFUSED.*neither loopback nor dev/);
});

test('XSS boundary escapes markup in the generated HTML report title', t => {
  const dir = workspace(t);
  const repo = join(dir, 'example<em>');
  mkdirSync(repo);
  const report = join(dir, 'report.html');
  cli(['bin/siso-grade.ts', '--repo', repo, '--html', report], 0);
  const html = readFileSync(report, 'utf8');
  assert.match(html, /<title>Grade-100 · example&lt;em&gt;<\/title>/);
  assert.ok(!html.includes('example<em>'));
});
