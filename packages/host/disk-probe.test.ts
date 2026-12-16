// disk-probe tests: healthy exits 0, degraded/crit/below-floor exit 1, and a missing binary, unreadable output, an
// unknown status or no free-space figure exit 2 (fail closed). Unit runs inject the runner; the CLI runs spawn a real
// stand-in `siso-disk` script and a path that does not exist.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, test } from 'node:test';
import { canonicalDiskFloor, FALLBACK_FLOOR_GIB, probeDisk, type DiskRunner } from './disk-probe.ts';

const GIB = 1024 ** 3;
const envelope = (status: string, freeBytes: number): string => JSON.stringify({ schema: 'siso-disk.cli.v1', ok: true,
  data: { score: 83, status, health: { df_free_bytes: freeBytes }, findings: [{ severity: 'WARN', code: 'tight-free-space' }] } });
const says = (stdout: string, status = 0): DiskRunner => (bin, args) => {
  assert.deepEqual(args, ['doctor', '--json']);
  assert.equal(bin, 'siso-disk');
  return { status, stdout, missing: false };
};

test('healthy: OK or HEALTHY at or above the floor exits 0 (CLI envelope or flat report)', () => {
  const r = probeDisk({ floorGiB: 15, run: says(envelope('OK', 40 * GIB)) });
  assert.deepEqual({ exit: r.exit, status: r.status, score: r.score, freeGiB: r.freeGiB, findings: r.findings.length }, {
    exit: 0, status: 'OK', score: 83, freeGiB: 40, findings: 1 });
  assert.equal(probeDisk({ floorGiB: 15, run: says(JSON.stringify({ score: 97, status: 'healthy', freeGiB: 15, findings: [] })) }).exit, 0);
});

test('degraded, critical or below the floor exits 1', () => {
  assert.equal(probeDisk({ floorGiB: 15, run: says(envelope('DEGRADED', 400 * GIB), 1) }).exit, 1);
  assert.equal(probeDisk({ floorGiB: 15, run: says(envelope('CRITICAL', 400 * GIB)) }).exit, 1);
  assert.equal(probeDisk({ floorGiB: 15, run: says(JSON.stringify({ status: 'CRIT', findings: [] })) }).exit, 1, 'crit needs no free figure');
  const low = probeDisk({ floorGiB: 15, run: says(envelope('OK', 14.99 * GIB)) });
  assert.equal(low.exit, 1);
  assert.match(low.reason, /14\.99 GiB free < 15 GiB floor/);
});

test('missing binary, unreadable output, unknown status or no free figure exits 2 (fail closed)', () => {
  const missing = probeDisk({ floorGiB: 15, run: () => ({ status: null, stdout: '', missing: true }) });
  assert.equal(missing.exit, 2);
  assert.equal(missing.status, 'MISSING');
  assert.equal(probeDisk({ floorGiB: 15, run: says('siso-disk: unknown command: doctor', 2) }).exit, 2);
  assert.equal(probeDisk({ floorGiB: 15, run: says(envelope('MAYBE', 400 * GIB)) }).exit, 2);
  assert.equal(probeDisk({ floorGiB: 15, run: says(JSON.stringify({ status: 'OK', findings: [] })) }).exit, 2);
});

const dir = mkdtempSync(join(tmpdir(), 'siso-disk-probe-'));
after(() => rmSync(dir, { recursive: true, force: true }));
const CLI = resolve(dirname(import.meta.filename), 'bin', 'siso-disk.ts');
const cli = (...args: string[]): { code: number | null; stdout: string } => {
  const r = spawnSync(process.execPath, [CLI, 'probe', ...args], { encoding: 'utf8', env: { ...process.env, TZ: 'UTC' }, timeout: 60_000 });
  return { code: r.status, stdout: r.stdout };
};
const standIn = (name: string, stdout: string): string => {
  const p = join(dir, name);
  writeFileSync(p, `#!/bin/sh\ncat <<'JSON'\n${stdout}\nJSON\n`);
  chmodSync(p, 0o755);
  return p;
};

test('siso-disk probe CLI: spawns the real binary and exits 0 / 1 / 2 by its verdict', () => {
  const ok = cli('--bin', standIn('ok', envelope('OK', 40 * GIB)), '--min-free-gb', '15', '--json');
  assert.equal(ok.code, 0, ok.stdout);
  assert.match(ok.stdout, /"schema": "siso.disk-probe\/1"/);
  assert.equal(cli('--bin', standIn('low', envelope('OK', 40 * GIB)), '--min-free-gb', '50').code, 1);
  const gone = cli('--bin', join(dir, 'no-such-siso-disk'));
  assert.equal(gone.code, 2);
  assert.match(gone.stdout, /PROBE_FAILED: .*not installed/);
});

test('canonicalDiskFloor: the canonical capacity floor wins; the 15 GiB fallback only when siso-disk cannot answer', () => {
  const ask: DiskRunner = (bin, args) => {
    assert.deepEqual([bin, ...args], ['siso-disk', 'capacity', '--json']);
    return { status: 0, stdout: JSON.stringify({ data: { floor_bytes: 40 * GIB } }), missing: false };
  };
  assert.deepEqual(canonicalDiskFloor({ run: ask }), { floorGiB: 40, source: 'siso-disk' });
  assert.equal(FALLBACK_FLOOR_GIB, 15);
  const fallback = { floorGiB: 15, source: 'fallback' };
  assert.deepEqual(canonicalDiskFloor({ run: () => ({ status: null, stdout: '', missing: true }) }), fallback);
  assert.deepEqual(canonicalDiskFloor({ run: () => ({ status: 0, stdout: 'not json', missing: false }) }), fallback);
  assert.deepEqual(canonicalDiskFloor({ run: () => ({ status: 0, stdout: '{"data":{"floor_bytes":0}}', missing: false }) }), fallback);
  assert.deepEqual(canonicalDiskFloor({ run: () => ({ status: 0, stdout: '{"data":{}}', missing: false }) }), fallback);
});
