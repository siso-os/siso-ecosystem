// Killing tests for v1.4.0 battle-train guards: BL-001 --changed, BL-002 topology role scoping,
// BL-005 SCARS.json machineGuard T3 gate, BL-010 template URL/hex-alpha email scan, and siso-kb --corpus.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { scanText } from '../../bin/siso-oss-check.ts';
import { runV2 } from '../gates/index.ts';
import { query } from '../kb/index.ts';
import { gitRun } from './worktree-spawn.ts';

test('SCAR-003 BL-002: capability-not-role ignores non-auth topology enums while catching real auth role checks', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'siso-bl002-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'packages/app'), { recursive: true });
  const words = 'worker node replica cluster host pod relay aria slot html dom element button input server broker peer'.split(' ');
  const each = words.map((w) => `export const ${w} = (${w}Role: string): boolean => ${w}Role === 'leaf';\n`).join('');
  const topoCode = "export const ok = (workerRole: string, node: { role: string }): boolean => "
    + "workerRole === 'leaf' && node.role === 'primary';\n";
  writeFileSync(join(dir, 'packages/app/topo.ts'), topoCode + each);
  writeFileSync(join(dir, 'packages/app/auth.ts'), "export const bad = (user: { role: string }): boolean => user.role === 'admin';\n");
  const r = await runV2({ repo: dir, today: '2026-12-10' });
  const hits = r.findings.filter((f) => f.rule === 'role-check');
  assert.equal(hits.some((f) => f.file.endsWith('topo.ts')), false);
  assert.equal(hits.some((f) => f.file.endsWith('auth.ts')), true);
});

test('BL-005: SCARS.json T3 gate fails on missing machineGuard or missing safeToDeleteWhen, passes when valid', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'siso-bl005-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'packages/app'), { recursive: true });
  writeFileSync(join(dir, 'packages/app/guard.ts'), 'export const guarded = true;\n');
  writeFileSync(join(dir, 'SCARS.json'), JSON.stringify({
    schema: 'siso.scars/1',
    scars: [{ id: 'S1', machineGuard: 'packages/app/does-not-exist.ts', safeToDeleteWhen: '' }],
  }));
  const bad = await runV2({ repo: dir, today: '2026-12-10', v1: false });
  assert.equal(bad.findings.some((f) => f.rule === 'scars/missing-guard'), true);
  assert.equal(bad.findings.some((f) => f.rule === 'scars/missing-retire-rule'), true);

  writeFileSync(join(dir, 'SCARS.json'), JSON.stringify({
    schema: 'siso.scars/1',
    scars: [{ id: 'S1', machineGuard: 'packages/app/guard.ts', safeToDeleteWhen: 'compiler catches it' }],
  }));
  const good = await runV2({ repo: dir, today: '2026-12-10', v1: false });
  assert.equal(good.findings.some((f) => f.gate === 'v2/scars'), false);
});

test('BL-010: oss-check ignores template rtmp:// userinfo and ffmpeg 0xfff@0.8 while still catching real emails', () => {
  const clean = scanText('const u = `rtmp://user:${pw}@ingest.acme.com/live`;\nconst c = "boxcolor=0xfff@0.8";\n', 'x.ts', []);
  assert.equal(clean.filter((f) => f.rule === 'email').length, 0);
  const sampleAddr = ['alice', 'acme.com'].join('@');
  const bad = scanText(`const contact = "${sampleAddr}";\n`, 'x.ts', []);
  assert.equal(bad.filter((f) => f.rule === 'email').length, 1);
});

test('siso-kb --corpus: queries external corpus-index.json entries cleanly', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'siso-kb-corpus-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = join(dir, 'repo');
  const corpus = join(dir, 'corpus');
  mkdirSync(repo, { recursive: true });
  mkdirSync(join(corpus, 'strata'), { recursive: true });
  writeFileSync(join(corpus, 'strata/01-test.json'), JSON.stringify({
    atoms: [{ id: 'EX-1', title: 'Exponential Physics', thesis: 'Compounding machine guards beat prose.' }],
  }));
  writeFileSync(join(corpus, 'corpus-index.json'), JSON.stringify({
    schema: 'siso.corpus-index/1',
    entries: [{ path: 'strata/01-test.json' }],
  }));
  const res = query(repo, null, 'compounding', corpus);
  assert.equal(res.sections.corpus.some((r) => r.ref === 'corpus:strata/01-test.json#EX-1'), true);
});

test('BL-001: siso-gates --changed filters findings strictly to modified files', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'siso-bl001-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  gitRun(['init', '-b', 'main'], dir);
  gitRun(['config', 'user.name', 'siso-test'], dir);
  gitRun(['config', 'user.email', 'test@localhost.invalid'], dir);
  mkdirSync(join(dir, 'packages/a'), { recursive: true });
  writeFileSync(join(dir, 'packages/a/old.ts'), 'export const legacy = (x: unknown): string => (x as any);\n');
  gitRun(['add', '-A'], dir);
  gitRun(['commit', '-m', 'init'], dir);
  writeFileSync(join(dir, 'packages/a/index.ts'), 'export const ok = 1;\n');
  const cli = join(import.meta.dirname, '..', 'gates', 'bin', 'siso-gates.ts');
  const res = spawnSync(process.execPath, [cli, '--repo', dir, '--changed', '--fail-below', 'T3'], { encoding: 'utf8' });
  assert.equal(res.status, 0, res.stdout + res.stderr);
});
