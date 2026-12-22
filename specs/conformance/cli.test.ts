import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';

function temporary(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'bedrock-wire-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function wire(args: string[], expected = 0) {
  const result = spawnSync(process.execPath, args, { encoding: 'utf8' });
  assert.equal(result.status, expected, result.stderr);
  return result.stdout;
}

test('kit stamps a consumer that sync accepts', t => {
  const dir = temporary(t);
  wire(['bin/siso-kit.ts', 'init', dir, '--name', 'wire-consumer', '--no-git']);
  const lock = readFileSync(join(dir, 'kit.lock'), 'utf8');
  wire(['bin/siso-kit.ts', 'sync', dir]);
  assert.equal(readFileSync(join(dir, 'kit.lock'), 'utf8'), lock);
});

test('grade returns its score and explains the missing vault lock', t => {
  const output = wire(['bin/siso-grade.ts', '--repo', temporary(t), '--json']);
  assert.match(output, /"overall":\s*\d+/);
  assert.match(output, /"id":\s*"lock-integrity"/);
});

test('locks rejects a consumer missing the enforcement files', t => {
  const output = wire(['packages/teeth/bin/siso-locks.ts', '--repo', temporary(t), '--json'], 1);
  assert.match(output, /"ok":\s*false/);
  assert.match(output, /"rule":\s*"[^"]+"/);
});

test('format check refuses a missing budget', t => {
  const result = spawnSync(process.execPath, ['bin/siso-format-check.ts', '--repo', temporary(t)], { encoding: 'utf8' });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /shape-budget\.json/);
});

test('matrix scan emits the same manifest on disk and on the wire', t => {
  const dir = temporary(t);
  const output = wire(['packages/bench/bin/siso-bench-matrix.ts', '--repo', dir, '--out-dir', dir, '--mode', 'scan', '--json']);
  assert.match(output, /siso\.bench-auto-manifest\/2/);
  assert.match(output, /crater-consumers/);
  assert.equal(readFileSync(join(dir, 'BENCH-AUTO-MANIFEST.json'), 'utf8'), output);
});

test('SCAR-2 adopt upgrade reports an edit or a conflict and preserves consumer bytes', t => {
  const dir = temporary(t);
  wire(['bin/siso.ts', 'adopt', '--add', 'vaccines', dir]);
  const path = join(dir, 'ops/graft/vaccines/vaccine.ts');
  const clean = wire(['bin/siso.ts', 'adopt', '--upgrade', dir]);
  assert.ok(clean.includes(readFileSync('specs/scars/adopt-edit/good.txt', 'utf8').trim()));
  const edited = readFileSync('specs/scars/adopt-edit/bad.txt', 'utf8');
  writeFileSync(path, edited);
  assert.match(wire(['bin/siso.ts', 'adopt', '--upgrade', dir]), /"kept":\s*\[\s*"ops\/graft\/vaccines\/vaccine\.ts"/);
  assert.equal(readFileSync(path, 'utf8'), edited);
  // A copy taken from a version nobody can find: there is nothing to merge with, so a person decides.
  const lock = join(dir, '.upstream-graft.json');
  writeFileSync(lock, readFileSync(lock, 'utf8').replace(/("ops\/graft\/vaccines\/vaccine\.ts": )"[0-9a-f]+"/, `$1"${'0'.repeat(64)}"`));
  const output = wire(['bin/siso.ts', 'adopt', '--upgrade', dir], 1);
  assert.match(output, /"conflicts":\s*\[\s*\{[^}]*"path":\s*"ops\/graft\/vaccines\/vaccine\.ts"/);
  assert.equal(readFileSync(path, 'utf8'), edited);
});

test('SCAR-3 lint owners resolve installed tools for a consumer without local binaries', t => {
  const dir = temporary(t);
  const args = ['packages/gates/bin/siso-gates.ts', '--repo', dir, '--config', join(process.cwd(), 'gates.config.json'),
    '--only', 'v2', '--json', '--', 'check.ts'];
  const path = join(dir, 'check.ts');
  writeFileSync(path, readFileSync('specs/scars/lint-owner/bad.txt'));
  assert.match(wire(args, 1), /"rule":\s*"async\/fetch-no-timeout"/);
  writeFileSync(path, readFileSync('specs/scars/lint-owner/good.txt'));
  assert.match(wire(args), /"v2":\s*\[\s*\]/);
});

test('SCAR-1 kit doctor reports scanner exit 6 and accepts a clean scan', t => {
  const root = temporary(t);
  const kit = join(root, 'candidate');
  const consumer = join(root, 'consumer');
  mkdirSync(kit);
  for (const name of ['bin', 'packages', '.agents', '.claude', 'node_modules', 'package.json', 'gates.config.json', 'tsconfig.json']) {
    symlinkSync(join(process.cwd(), name), join(kit, name));
  }
  wire(['bin/siso-kit.ts', 'init', consumer, '--name', 'scar-consumer']);
  const doctor = ['--preserve-symlinks-main', '--preserve-symlinks', join(kit, 'bin/siso-kit.ts'), 'doctor', consumer, '--json'];
  const config = join(kit, 'sgconfig.yml');
  writeFileSync(config, readFileSync('specs/scars/ast-exit/bad.yml'));
  const red = wire(doctor, 1);
  assert.match(red, /"rule":\s*"tool\/failed"/);
  assert.match(red, /ast-grep exited 6/);
  writeFileSync(config, readFileSync('specs/scars/ast-exit/good.yml'));
  assert.match(wire(doctor), /"ok":\s*true/);
});
