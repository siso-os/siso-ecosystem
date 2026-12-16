// In-process tests for the siso-bedrock-disk adapter (packages/host/bin/siso-disk.ts): which siso-disk it resolves (never
// itself), that doctor / capacity / plan delegate verbatim, that apply is retired, and that the floor and probe come from the
// canonical Disk OS. The subprocess twin lives in bin/siso-disk.test.ts.
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import { isRecord, parseJson } from '../contract/contract.api.ts';
import { main } from './bin/siso-disk.ts';

const GIB = 1024 ** 3;
const HOST_CLI = resolve(dirname(import.meta.filename), 'bin', 'siso-disk.ts');

/** Stand-in canonical siso-disk: logs argv, answers `doctor --json` / `capacity --json`, exits with $STANDIN_EXIT. */
function standIn(dir: string, floorGiB: number, freeGiB: number): { bin: string; log: string } {
  mkdirSync(dir, { recursive: true });
  const bin = join(dir, 'siso-disk'), log = join(dir, 'argv.log');
  const doctor = JSON.stringify({ data: { status: 'OK', score: 90, health: { df_free_bytes: freeGiB * GIB } } });
  const capacity = JSON.stringify({ data: { floor_bytes: floorGiB * GIB } });
  const cases = `"doctor --json") echo '${doctor}';;\n"capacity --json") echo '${capacity}';;\n`;
  writeFileSync(bin, `#!/bin/sh\necho "$*" >> "${log}"\ncase "$1 $2" in\n${cases}esac\nexit \${STANDIN_EXIT:-0}\n`);
  chmodSync(bin, 0o755);
  return { bin, log };
}

function sandbox(t: TestContext): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'siso-disk-cli-')));
  const saved = { ...process.env };
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  });
  delete process.env['SISO_DISK_BIN'];
  delete process.env['SISO_DISK_DELEGATED'];
  delete process.env['STANDIN_EXIT'];
  return dir;
}

function run(t: TestContext, args: string[]): { code: number; out: string; err: string } {
  const out: string[] = [], err: string[] = [];
  t.mock.method(console, 'log', (...a: unknown[]) => { out.push(a.join(' ')); });
  t.mock.method(console, 'error', (...a: unknown[]) => { err.push(a.join(' ')); });
  const code = main(args);
  t.mock.restoreAll();
  return { code, out: out.join('\n'), err: err.join('\n') };
}

const json = (text: string): Record<string, unknown> => {
  const v = parseJson(text);
  assert.ok(isRecord(v), 'expected a JSON object');
  return v;
};
const logOf = (log: string): string => (existsSync(log) ? readFileSync(log, 'utf8') : '');

test('doctor / capacity / plan run the canonical siso-disk verbatim and pass its exit code through', (t) => {
  const dir = sandbox(t);
  const canon = standIn(join(dir, 'c'), 7, 100);
  process.env['SISO_DISK_BIN'] = canon.bin;
  process.env['STANDIN_EXIT'] = '3';
  for (const args of [['doctor'], ['capacity', '--jobs', '2'], ['plan', '--policy', 'p.json', 'x']]) assert.equal(run(t, args).code, 3);
  assert.equal(logOf(canon.log), 'doctor\ncapacity --jobs 2\nplan --policy p.json x\n');
  process.env['STANDIN_EXIT'] = '0';
  assert.equal(run(t, ['doctor']).code, 0);
});

test('apply is retired, unknown or missing commands are usage errors, and the usage names every command', (t) => {
  const dir = sandbox(t);
  const canon = standIn(join(dir, 'c'), 7, 100);
  process.env['SISO_DISK_BIN'] = canon.bin;
  const apply = run(t, ['apply', '--receipt', 'r.json']);
  assert.equal(apply.code, 2);
  assert.match(apply.err, /apply is retired/);
  assert.equal(logOf(canon.log), '', 'apply never reaches the canonical CLI');
  const bogus = run(t, ['bogus']);
  assert.equal(bogus.code, 2);
  assert.match(bogus.err, /unknown command: bogus/);
  assert.match(run(t, []).err, /missing command/);
  assert.match(bogus.err, /status .*\| blame .*\n.*doctor\|capacity\|plan .*apply is retired.*\n.*probe \[--bin PATH\]/);
});

test('delegation: a loop is refused, a missing canonical binary fails closed with 2', (t) => {
  const dir = sandbox(t);
  const canon = standIn(join(dir, 'c'), 7, 100);
  process.env['SISO_DISK_BIN'] = canon.bin;
  process.env['SISO_DISK_DELEGATED'] = '1';
  const loop = run(t, ['doctor']);
  assert.equal(loop.code, 2);
  assert.match(loop.err, /delegation loop/);
  assert.equal(logOf(canon.log), '');
  delete process.env['SISO_DISK_DELEGATED'];
  process.env['SISO_DISK_BIN'] = join(dir, 'absent');
  const gone = run(t, ['capacity']);
  assert.equal(gone.code, 2);
  assert.match(gone.err, /not runnable \(.*absent\)/);
});

test('resolution: SISO_DISK_BIN wins; else the first siso-disk on PATH that is not this adapter; else the bare name', (t) => {
  const dir = sandbox(t);
  const shadow = join(dir, 'shadow'), canon = standIn(join(dir, 'real'), 7, 100), other = standIn(join(dir, 'other'), 7, 100);
  mkdirSync(shadow);
  symlinkSync(HOST_CLI, join(shadow, 'siso-disk'));
  process.env['PATH'] = [shadow, join(dir, 'empty'), join(dir, 'real'), join(dir, 'other')].join(':');
  assert.equal(run(t, ['doctor']).code, 0);
  assert.equal(logOf(canon.log), 'doctor\n', 'the symlink to this adapter is skipped, the real one runs');
  assert.equal(logOf(other.log), '');
  process.env['SISO_DISK_BIN'] = other.bin;
  run(t, ['plan']);
  assert.equal(logOf(other.log), 'plan\n', 'SISO_DISK_BIN beats PATH');
  process.env['SISO_DISK_BIN'] = '';
  process.env['PATH'] = join(dir, 'real');
  run(t, ['plan']);
  assert.equal(logOf(canon.log), 'doctor\nplan\n', 'an empty SISO_DISK_BIN is unset');
  process.env['PATH'] = join(dir, 'none');
  const bare = run(t, ['doctor']);
  assert.equal(bare.code, 2);
  assert.match(bare.err, /not runnable \(siso-disk\)/);
});

test('status and probe take their floor from the canonical Disk OS; --min-free-gb and --bin override', (t) => {
  const dir = sandbox(t);
  const canon = standIn(join(dir, 'c'), 7, 100);
  process.env['SISO_DISK_BIN'] = canon.bin;
  assert.equal(json(run(t, ['status', '--path', dir, '--json']).out)['minFreeGb'], 7);
  assert.equal(json(run(t, ['status', '--path', dir, '--min-free-gb', '2', '--json']).out)['minFreeGb'], 2);
  const probe = run(t, ['probe', '--json']);
  assert.deepEqual([probe.code, json(probe.out)['floorGiB'], json(probe.out)['status']], [0, 7, 'OK']);
  delete process.env['SISO_DISK_BIN'];
  const viaFlag = run(t, ['probe', '--bin', canon.bin, '--json']);
  assert.deepEqual([viaFlag.code, json(viaFlag.out)['floorGiB']], [0, 7]);
  assert.equal(json(run(t, ['probe', '--bin', canon.bin, '--min-free-gb', '500', '--json']).out)['exit'], 1, 'below the floor');
  assert.match(run(t, ['probe', '--bin', canon.bin]).out, /^HEALTHY: /);
  assert.equal(run(t, ['probe', '--bin', join(dir, 'absent')]).code, 2);
});

test('blame ranks by allocated bytes and says it is clone-unaware', (t) => {
  const dir = sandbox(t);
  mkdirSync(join(dir, 'big'));
  writeFileSync(join(dir, 'big', 'a.bin'), Buffer.alloc(256 * 1024, 7));
  writeFileSync(join(dir, 'small.bin'), Buffer.alloc(8 * 1024, 7));
  const j = json(run(t, ['blame', dir, '--json']).out);
  assert.equal(j['cloneAware'], false);
  assert.ok(Array.isArray(j['consumers']) && j['consumers'].length === 2);
  const text = run(t, ['blame', dir]).out;
  assert.match(text, /clone-unaware/);
  assert.match(text, /big/);
  assert.equal(run(t, ['blame']).code, 2);
});
