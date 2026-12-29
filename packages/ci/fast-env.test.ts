import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { makeTmp, must, put } from '../../test-support/support.ts';
import { buildFastEnv, MIN_SHM_BYTES, openFastEnv, readFastEnvFacts, fitsShm, type FastEnvFacts } from './fast-env.ts';
import { detectHostResources } from './schedule.ts';

const GIB = 2 ** 30;
const facts: FastEnvFacts = {
  platform: 'linux', arch: 'x64', host: { cpus: 8, memBytes: 32 * GIB }, shm: { freeBytes: MIN_SHM_BYTES, usable: true },
  lld: true, cargoConfigured: false,
};
const build = (over: Partial<FastEnvFacts> = {}, base: NodeJS.ProcessEnv = { HOME: '/h' }) =>
  buildFastEnv({ base, facts: { ...facts, ...over }, jobDir: '/job', compileCache: '/repo/compile' });
const LINKER = 'CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_RUSTFLAGS';

test('temporary files go to RAM only with 512 MiB free, a usable mount and room in the container', () => {
  assert.equal(fitsShm(facts), true);
  for (const over of [
    { shm: { freeBytes: MIN_SHM_BYTES - 1, usable: true } }, { shm: { freeBytes: GIB, usable: false } }, { shm: null }, { platform: 'darwin' as const },
    { host: { ...facts.host, memHeadroomBytes: MIN_SHM_BYTES - 1 } },
  ]) assert.equal(fitsShm({ ...facts, ...over }), false, JSON.stringify(over));
  assert.equal(fitsShm(facts, { SISO_CI_TMPFS: '0' }), false);
});

test('the job gets its own temporary, cache and config folders, and tools keep their warm stores', () => {
  const { env } = build({}, { HOME: '/h', GOCACHE: '/warm/go' });
  assert.deepEqual([env['TZ'], env['TMPDIR'], env['XDG_CACHE_HOME'], env['XDG_CONFIG_HOME'], env['XDG_STATE_HOME']],
    ['UTC', '/job/tmp', '/job/cache', '/job/config', '/job/state']);
  assert.deepEqual([env['GOCACHE'], env['UV_CACHE_DIR'], env['NODE_COMPILE_CACHE']], ['/warm/go', '/h/.cache/uv', '/repo/compile']);
  assert.equal(build({ platform: 'darwin' }).env['GOCACHE'], undefined, 'macOS keeps the Go store elsewhere');
});

test('job counts fit the container, and a caller can lower but not raise them', () => {
  assert.equal(build().env['CARGO_BUILD_JOBS'], '8');
  const small = { host: { cpus: 8, memBytes: 32 * GIB, memHeadroomBytes: 3 * GIB } };
  assert.deepEqual(['CARGO_BUILD_JOBS', 'SISO_TEST_MAX_CONCURRENCY', 'UV_THREADPOOL_SIZE'].map(key => build(small).env[key]), ['1', '3', '8']);
  assert.equal(build({ host: { cpus: 1, memBytes: GIB / 2 } }).env['SISO_TEST_MAX_CONCURRENCY'], '1');
  const asked = (n: string) => build({}, { SISO_TEST_MAX_CONCURRENCY: n }).env['SISO_TEST_MAX_CONCURRENCY'];
  assert.deepEqual([asked('2'), asked('64'), asked('nope')], ['2', '8', '8']);
});

test('lld links for the host unless it is missing or the repository chose its own flags', () => {
  assert.equal(build().env[LINKER], '-C link-arg=-fuse-ld=lld');
  for (const over of [{ lld: false }, { cargoConfigured: true }, { platform: 'darwin' as const }]) assert.equal(build(over).env[LINKER], undefined);
  const own = build({}, { RUSTFLAGS: '-C debuginfo=0' });
  assert.deepEqual([own.env['RUSTFLAGS'], own.env[LINKER], own.linker], ['-C debuginfo=0', undefined, 'default']);
  const again = build({}, { RUSTFLAGS: '-C link-arg=-fuse-ld=lld' });
  assert.equal(again.linker, 'lld');
});

test('a repository Cargo config is read, the folders exist while the job runs and are gone after', t => {
  const repo = makeTmp(t, 'fast-env'), temp = makeTmp(t, 'fast-temp');
  const base = { HOME: temp, RUNNER_TEMP: temp, PATH: '', SISO_CI_TMPFS: '0' };
  assert.equal(readFastEnvFacts(repo, base).cargoConfigured, false);
  put(repo, { '.cargo/config.toml': '[build]\nrustflags = ["-Dwarnings"]\n' });
  assert.equal(readFastEnvFacts(repo, base).cargoConfigured, true);
  const open = openFastEnv(repo, base, { ...facts, platform: process.platform });
  assert.equal(open.tmpfs, false);
  assert.ok(open.jobDir.startsWith(join(temp, 'siso-ci-')));
  assert.ok(existsSync(must(open.env['TMPDIR'])) && existsSync(must(open.env['XDG_CONFIG_HOME'])) && existsSync(must(open.env['XDG_STATE_HOME'])));
  open.close();
  assert.equal(existsSync(open.jobDir), false);
});

test('cgroup v1 limits count: quota, the tightest memory limit, and a root mount in a container', () => {
  const host = (files: Record<string, string>) => detectHostResources({
    readFile: path => files[path] ?? null, availableParallelism: () => 16, totalmem: () => 64 * GIB,
  });
  const groups = '5:cpu,cpuacct:/docker/abc\n4:memory:/docker/abc\n';
  assert.deepEqual(host({
    '/proc/self/cgroup': groups, '/sys/fs/cgroup/cpu/cpu.cfs_quota_us': '200000\n', '/sys/fs/cgroup/cpu/cpu.cfs_period_us': '100000\n',
    '/sys/fs/cgroup/memory/memory.limit_in_bytes': String(4 * GIB), '/sys/fs/cgroup/memory/memory.usage_in_bytes': String(GIB),
  }), { cpus: 2, memBytes: 4 * GIB, memCurrentBytes: GIB, memHeadroomBytes: 3 * GIB });
  assert.deepEqual(host({
    '/proc/self/cgroup': groups, '/sys/fs/cgroup/cpu/cpu.cfs_quota_us': '-1', '/sys/fs/cgroup/cpu/cpu.cfs_period_us': '100000',
    '/sys/fs/cgroup/memory/memory.limit_in_bytes': '9223372036854771712',
  }), { cpus: 16, memBytes: 64 * GIB });
});
