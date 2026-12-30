import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { buildReaper, markerName, PG_MARKERS_C, reapPgMarkers, rememberPgMarker } from './pg-markers.ts';
import { TemplatePool } from './index.ts';

const temp = (t: TestContext): string => {
  const dir = mkdtempSync(join(tmpdir(), 'pg-marker-'));
  t.after(() => { rmSync(dir, { recursive: true, force: true }); });
  return dir;
};
const PID_FILE = '4321\n/data\n1767000000\n5432\n/tmp\n\n  5432001    65536\nready   \n';

test('a marker names the segment, the server and the folder, and only a full pid file gives one', () => {
  const folder = { dev: 16777233n, ino: 9007199254740993n };
  assert.equal(markerName(PID_FILE, folder), '65536-4321-16777233-9007199254740993');
  for (const bad of ['', '4321\n', PID_FILE.replace('4321', 'x'), PID_FILE.replace('65536', ''), PID_FILE.replace('65536', '-1')]) {
    assert.equal(markerName(bad, folder), null);
  }
});

test('the reaper is built once, and touches nothing in a folder it cannot vouch for', (t) => {
  const dir = temp(t);
  const tool = buildReaper(dir);
  const built = readFileSync(tool);
  assert.equal(buildReaper(dir), tool);
  assert.deepEqual(readFileSync(tool), built);
  assert.deepEqual(readdirSync(dir), [tool.slice(dir.length + 1)], 'no half-built program is left');
  // A process that is gone, and a segment id that no kernel hands out.
  const name = `2147483647-${spawnSync('true').pid}-1-1`;
  writeFileSync(join(dir, name), '');
  chmodSync(dir, 0o755);
  assert.equal(spawnSync(tool, [], { cwd: dir }).status, 1, 'a folder others can read is refused');
  assert.ok(existsSync(join(dir, name)));
});

test('the reaper removes only segments it read from a record: it never lists those of the machine', () => {
  const source = readFileSync(PG_MARKERS_C, 'utf8');
  assert.equal(source.match(/IPC_RMID/g)?.length, 1);
  assert.doesNotMatch(source, /shmget|SHM_INFO|SHM_STAT|sysctl|popen|system\s*\(/);
});

if (process.platform !== 'darwin') {
  test('elsewhere than on a Mac nothing is written or run', (t) => {
    const base = temp(t);
    rememberPgMarker(join(base, 'absent'), base);
    assert.equal(reapPgMarkers(base), false);
    assert.deepEqual(readdirSync(base), []);
  });
} else {
  const attached = (id: string): number | null => {
    const list = spawnSync('/usr/bin/ipcs', ['-ma'], { encoding: 'utf8' });
    assert.equal(list.status, 0, list.stderr);
    const row = list.stdout.split('\n').map((s) => s.trim().split(/\s+/)).find((f) => f[0] === 'm' && f[1] === id);
    return row ? Number(row[8]) : null;
  };
  test('a killed server loses its segment only once its data folder is gone, and a live neighbour keeps its own', async (t) => {
    const base = temp(t);
    const start = (): { pool: TemplatePool; data: string; id: string; pid: number } => {
      const pool = TemplatePool.start({ template_main: 'SELECT 1' }, { baseDir: base });
      t.after(() => { spawnSync('/bin/kill', ['-9', String(pid)]); });
      const data = join(pool.root, 'data');
      const [id = '', pid = ''] = (markerName(readFileSync(join(data, 'postmaster.pid'), 'utf8'), { dev: 0n, ino: 0n }) ?? '').split('-');
      rememberPgMarker(data, base);
      return { pool, data, id, pid: Number(pid) };
    };
    const live = start(), dead = start();
    process.kill(dead.pid, 'SIGKILL');
    for (let i = 0; i < 100 && attached(dead.id) !== 0; i++) await pause(20);
    const moved = join(base, 'moved');
    renameSync(dead.data, moved);
    assert.equal(reapPgMarkers(base), true);
    assert.equal(attached(dead.id), 0, 'a renamed folder is still there');
    rmSync(moved, { recursive: true });
    assert.equal(reapPgMarkers(base), true);
    assert.equal(attached(dead.id), null, 'the unused segment is gone');
    assert.ok(Number(attached(live.id)) > 0);
    assert.equal(live.pool.sql('postgres', 'SELECT 1').trim(), '1');
    live.pool.close();
  });
}
