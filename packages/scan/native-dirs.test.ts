// One machine, every lookup: a hydrated binary in SISO_ECOSYSTEM_NATIVE_DIR must be the one that runs, and no lookup may quietly answer null.
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fakeBin, makeTmp, put } from '../../test-support/harness.ts';
import { nativeTool } from '../ci/ci-fast-stages.ts';
import { nativeTools, resolveNativeBinary } from '../host/native-bin.api.ts';
import { findFactIndexBin } from '../testloop/index.ts';
import { NATIVE_ACCEL_TOOLS, resolveNativeTool, type NativeAccelTool } from './index.ts';
import { nativeBinDirs } from './native-dirs.api.ts';

const HERE = `-${process.platform}-${process.arch}`, FAST = ['siso-fast-gates', 'siso-fast-cas'] as const;
const accel = (tool: string): tool is NativeAccelTool => Object.hasOwn(NATIVE_ACCEL_TOOLS, tool);
const says = (tool: string): string => `echo "${tool} 0.1.0"`;

/** A host as siso-hosts makes it: Bedrock's folder named by its own variable, and SISO_NATIVE_BIN_DIR at the binaries of another program. */
function host(t: TestContext) {
  const dir = makeTmp(t, 'native-dirs'), home = join(dir, 'home'), repoRoot = join(dir, 'repo'), hydrated = join(dir, 'hydrated');
  const other = join(dir, 'other'), path = join(dir, 'path');
  for (const d of [home, hydrated, other, path]) mkdirSync(d, { recursive: true });
  for (const tool of nativeTools) put(join(repoRoot, 'crates', tool), { 'Cargo.toml': `[package]\nname = "${tool}"\nversion = "0.1.0"\n` });
  const env: NodeJS.ProcessEnv = { PATH: `/usr/bin:/bin:${path}`, HOME: home, SISO_NATIVE_BIN_DIR: other };
  const lookups = (tool: (typeof nativeTools)[number], e: NodeJS.ProcessEnv): readonly (string | null)[] => {
    const scan = accel(tool) ? resolveNativeTool(tool, { env: e, home, repoRoot }) : undefined;
    return [
      resolveNativeBinary(tool, { env: e, repoRoot }),
      nativeTool({ repo: repoRoot, kit: repoRoot, env: e }, tool) ?? null,
      ...(scan === undefined ? [] : [scan.found ? scan.path : null]),
      ...(tool === 'siso-fact-index' ? [findFactIndexBin(join(dir, 'none'), { crateDir: join(repoRoot, 'crates', tool), env: e })] : []),
    ];
  };
  return { hydrated, other, path, env, lookups };
}
const all = (got: readonly (string | null)[], want: string | null, what: string): void => {
  assert.ok(got.length >= 2, what);
  assert.deepEqual(got, got.map(() => want), what);
};

test('the folders: our own variable first, the older one in place of the caches, each folder once, an empty name is no name', () => {
  const cache = join(homedir(), '.cache/siso-ecosystem/bin');
  assert.deepEqual(nativeBinDirs({}), [cache]);
  assert.deepEqual(nativeBinDirs({ SISO_ECOSYSTEM_NATIVE_DIR: '', SISO_NATIVE_BIN_DIR: '' }), [cache]);
  assert.deepEqual(nativeBinDirs({ SISO_ECOSYSTEM_NATIVE_DIR: '/a' }), ['/a', cache]);
  assert.deepEqual(nativeBinDirs({ SISO_NATIVE_BIN_DIR: '/b' }), ['/b']);
  assert.deepEqual(nativeBinDirs({ SISO_ECOSYSTEM_NATIVE_DIR: '/a', SISO_NATIVE_BIN_DIR: '/b' }, ['/c']), ['/a', '/b']);
  assert.deepEqual(nativeBinDirs({ SISO_ECOSYSTEM_NATIVE_DIR: cache }), [cache]);
});

test('every lookup finds every tool in SISO_ECOSYSTEM_NATIVE_DIR, also where SISO_NATIVE_BIN_DIR names a folder without it', (t) => {
  for (const tool of nativeTools) {
    const h = host(t), env = { ...h.env, SISO_ECOSYSTEM_NATIVE_DIR: h.hydrated };
    all(h.lookups(tool, env), null, `${tool}: none yet`);
    const kept = fakeBin(h.hydrated, tool + HERE, says(tool));
    all(h.lookups(tool, h.env), null, `${tool}: without the variable it is not seen`);
    all(h.lookups(tool, env), kept, tool);
    all(h.lookups(tool, { ...env, SISO_NATIVE_OFF: '1' }), null, `${tool}: switched off`);
  }
});

test('the two fast tools are found on PATH, after the hydrated folder', (t) => {
  for (const tool of FAST) {
    const h = host(t), onPath = fakeBin(h.path, tool, says(tool));
    all(h.lookups(tool, h.env), onPath, tool);
    const kept = fakeBin(h.hydrated, tool + HERE, says(tool));
    assert.equal(resolveNativeBinary(tool, { env: { ...h.env, SISO_ECOSYSTEM_NATIVE_DIR: h.hydrated } }), kept, tool);
  }
});

test('PLANTED: a hydrated binary with other bytes than its digest is refused, never passed over', (t) => {
  for (const tool of FAST) {
    const h = host(t), env = { ...h.env, SISO_ECOSYSTEM_NATIVE_DIR: h.hydrated };
    const kept = fakeBin(h.hydrated, tool + HERE, says(tool));
    put(h.hydrated, { 'checksums.sha256': `${'0'.repeat(64)}  ${tool}${HERE}\n` });
    fakeBin(h.other, tool + HERE, says(tool));
    appendFileSync(kept, '# one byte more\n');
    assert.throws(() => resolveNativeBinary(tool, { env }), /SHA-256 mismatch/);
    assert.throws(() => resolveNativeTool(tool, { env }), /SHA-256 mismatch/);
  }
});
