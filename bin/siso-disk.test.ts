// Real temp-dir tests for the siso-bedrock-disk adapter: run the actual binary against a stand-in canonical `siso-disk`.
// Bedrock plans and deletes nothing itself: doctor / capacity / plan delegate verbatim, apply is retired, and the floor
// defaults to the canonical Disk OS floor (the 15 GiB fallback only when it is absent).
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { isRecord, parseJson } from '../packages/contract/contract.api.ts';

const CLI = resolve(dirname(import.meta.filename), 'siso-disk.ts');
const OLD = (Date.now() - 10 * 86_400_000) / 1000;
const ENV = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', TZ: 'UTC' };

interface Run {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

function disk(args: string[], env: Record<string, string> = {}): Run {
  const r = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env: { ...ENV, ...env }, timeout: 60_000 });
  return { code: r.status ?? -1, stdout: r.stdout, stderr: r.stderr };
}

function json(text: string): Record<string, unknown> {
  const v = parseJson(text);
  assert.ok(isRecord(v), 'expected a JSON object');
  return v;
}

const num = (v: unknown): number => (typeof v === 'number' ? v : Number.NaN);

function base(t: { after: (fn: () => void) => void }): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'siso-disk-test-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Fill a file with n KiB of real (non-sparse) bytes and age it, so it is allocated and older than the min-age window. */
function blob(path: string, kib: number): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, Buffer.alloc(kib * 1024, 7));
  utimesSync(path, OLD, OLD);
}

/** A stand-in canonical siso-disk: logs its argv, answers `capacity --json` with a floor and exits with `code`. */
function standIn(dir: string, floorBytes: number, code = 0): { bin: string; log: string } {
  const bin = join(dir, 'canonical-siso-disk'), log = join(dir, 'argv.log');
  const body = `{"schema":"siso-disk.cli.v1","ok":true,"data":{"decision":"ready","reasons":[],"floor_bytes":${floorBytes}}}`;
  writeFileSync(bin, `#!/bin/sh\necho "$*" >> "${log}"\ncat <<'JSON'\n${body}\nJSON\nexit ${code}\n`);
  chmodSync(bin, 0o755);
  return { bin, log };
}

test('status fails closed with DISK_BELOW_FLOOR above any real free space, and passes at a zero floor with real bytes', (t) => {
  const dir = base(t);
  const low = disk(['status', '--path', dir, '--min-free-gb', '999999', '--json']);
  assert.equal(low.code, 1);
  assert.equal(json(low.stdout)['code'], 'DISK_BELOW_FLOOR');
  const human = disk(['status', '--path', dir, '--min-free-gb', '999999']);
  assert.equal(human.code, 1);
  assert.match(human.stdout, /DISK_BELOW_FLOOR/);
  const ok = disk(['status', '--path', dir, '--min-free-gb', '0', '--json']);
  assert.equal(ok.code, 0, ok.stderr);
  const r = json(ok.stdout);
  assert.equal(r['ok'], true);
  assert.ok(num(r['totalBytes']) > 0 && num(r['freeBytes']) > 0 && num(r['usedBytes']) >= 0);
  assert.ok(num(r['freeBytes']) <= num(r['totalBytes']));
  assert.equal(disk(['status', '--min-free-gb', 'lots']).code, 2);
  assert.equal(disk(['bogus']).code, 2);
});

test('status floor defers to the canonical Disk OS; the 15 GiB fallback applies only when it is absent', (t) => {
  const dir = base(t);
  const canon = standIn(dir, 7 * 1024 ** 3);
  assert.equal(json(disk(['status', '--path', dir, '--json'], { SISO_DISK_BIN: canon.bin }).stdout)['minFreeGb'], 7);
  assert.equal(json(disk(['status', '--path', dir, '--json'], { SISO_DISK_BIN: join(dir, 'absent') }).stdout)['minFreeGb'], 15);
  assert.equal(json(disk(['status', '--path', dir, '--min-free-gb', '3', '--json'], { SISO_DISK_BIN: canon.bin }).stdout)['minFreeGb'], 3);
});

test('blame ranks the larger dir above the smaller one, never follows a symlink and says it is clone-unaware', (t) => {
  const dir = base(t);
  blob(join(dir, 'big', 'a.bin'), 2048);
  blob(join(dir, 'big', 'nested', 'b.bin'), 1024);
  blob(join(dir, 'small', 'c.bin'), 64);
  const elsewhere = join(base(t), 'huge');
  blob(join(elsewhere, 'd.bin'), 8192);
  symlinkSync(elsewhere, join(dir, 'link-to-huge'));
  const r = disk(['blame', dir, '--json']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(json(r.stdout)['cloneAware'], false);
  const consumers = json(r.stdout)['consumers'];
  assert.ok(Array.isArray(consumers));
  const rows = consumers.filter(isRecord);
  assert.deepEqual(rows.map((c) => c['name']), ['big', 'small', 'link-to-huge']);
  const bytes = rows.map((c) => num(c['allocatedBytes']));
  assert.ok((bytes[0] ?? 0) >= 3 * 1024 * 1024, `big holds >= 3 MiB, got ${bytes[0]}`);
  assert.ok((bytes[1] ?? 0) >= 64 * 1024 && (bytes[1] ?? 0) < 1024 * 1024);
  assert.ok((bytes[2] ?? Infinity) < 64 * 1024, 'the symlink counts only itself, not the 8 MiB it points at');
  assert.equal(rows[2]?.['kind'], 'symlink');
  const limited = json(disk(['blame', dir, '--limit', '1', '--json']).stdout)['consumers'];
  assert.ok(Array.isArray(limited) && limited.length === 1);
  assert.match(disk(['blame', dir]).stdout, /clone-unaware/);
  assert.equal(disk(['blame']).code, 2);
});

test('doctor / capacity / plan delegate verbatim to the canonical siso-disk; apply is retired and deletes nothing', (t) => {
  const b = base(t);
  const keep = join(b, 'stale-tmp', 'cache.bin');
  blob(keep, 64);
  const canon = standIn(b, 1024 ** 3, 3);
  for (const args of [['doctor', '--json'], ['capacity', '--json', '--jobs', '2'], ['plan', '--json', join(b, 'stale-tmp')]]) {
    const r = disk(args, { SISO_DISK_BIN: canon.bin });
    assert.equal(r.code, 3, 'the canonical exit code is passed through');
    assert.equal(json(r.stdout)['schema'], 'siso-disk.cli.v1');
  }
  assert.equal(readFileSync(canon.log, 'utf8'), `doctor --json\ncapacity --json --jobs 2\nplan --json ${join(b, 'stale-tmp')}\n`);
  const retired = disk(['apply', '--receipt', join(b, 'r.json'), '--policy', join(b, 'p.json')], { SISO_DISK_BIN: canon.bin });
  assert.equal(retired.code, 2);
  assert.match(retired.stderr, /apply is retired/);
  assert.ok(existsSync(keep), 'nothing was deleted');
  assert.equal(readFileSync(canon.log, 'utf8').includes('apply'), false, 'apply never reaches the canonical CLI');
  const loop = disk(['doctor'], { SISO_DISK_BIN: canon.bin, SISO_DISK_DELEGATED: '1' });
  assert.equal(loop.code, 2);
  assert.match(loop.stderr, /delegation loop/);
  const missing = disk(['capacity', '--json'], { SISO_DISK_BIN: join(b, 'nope') });
  assert.equal(missing.code, 2);
  assert.match(missing.stderr, /not runnable/);
});

test('installed under the name siso-disk, the adapter never shadows or calls itself: it finds the canonical one later on PATH', (t) => {
  const b = base(t);
  const shadow = join(b, 'shadow'), real = join(b, 'real');
  mkdirSync(shadow);
  mkdirSync(real);
  symlinkSync(CLI, join(shadow, 'siso-disk'));
  const canon = standIn(real, 9 * 1024 ** 3);
  renameSync(canon.bin, join(real, 'siso-disk'));
  const env = { PATH: [shadow, real, process.env['PATH'] ?? ''].join(':'), SISO_DISK_BIN: '' };
  const r = disk(['capacity', '--json'], env);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(readFileSync(canon.log, 'utf8'), 'capacity --json\n');
  assert.equal(json(disk(['status', '--path', b, '--json'], env).stdout)['minFreeGb'], 9);
});
