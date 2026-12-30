import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { findSandboxBinary, probeSandbox, runSandboxed } from './sandbox-native.ts';

const root = mkdtempSync(join(tmpdir(), 'siso-cage-'));
after(() => rmSync(root, { recursive: true, force: true }));
function testBinary(): string | null {
  const found = findSandboxBinary();
  if (found || process.platform !== 'linux' || process.env['SISO_SANDBOX_BIN'] !== undefined) return found;
  const target = join(root, 'target');
  const manifest = join(import.meta.dirname, '../../crates/siso-sandbox/Cargo.toml');
  const build = spawnSync('cargo', ['build', '--manifest-path', manifest, '--release', '--locked', '--offline', '--target-dir', target],
    { encoding: 'utf8' });
  assert.equal(build.status, 0, build.error?.message ?? build.stderr);
  return join(target, 'release/siso-sandbox');
}
const binary = testBinary();
const outside = join(root, 'outside');
const input = join(root, 'input');
const output = join(root, 'output');
const canary = join(root, 'canary');
mkdirSync(output);
writeFileSync(input, 'allowed');
writeFileSync(canary, 'private');
const ro = ['/usr', '/lib', '/lib64', '/etc/ssl/openssl.cnf', process.execPath, input].filter(p => existsSync(p));
const policy = { ro, rw: [output], denyNet: true, envClear: true, env: { TZ: 'UTC' } };
const child = (script: string, path: string) => runSandboxed([process.execPath, '-e', script, path], policy, binary);

test('missing launcher never executes the requested command', () => {
  const missing = join(root, 'absent');
  assert.equal(probeSandbox(missing).ready, false);
  assert.equal(runSandboxed(['/usr/bin/touch', outside], policy, missing).status, 78);
  assert.equal(existsSync(outside), false);
});

test('the launcher is found in the hydrated cache, after the named, built and installed ones', () => {
  const dir = (name: string): string => { const path = join(root, 'find', name); mkdirSync(path, { recursive: true }); return path; };
  const put = (path: string): string => { writeFileSync(path, '#!/bin/sh\nexit 0\n', { mode: 0o700 }); return path; };
  const cache = dir('cache'), repoRoot = dir('repo'), bin = dir('bin');
  const find = (env: NodeJS.ProcessEnv = {}) => findSandboxBinary({ PATH: bin, SISO_NATIVE_BIN_DIR: cache, ...env }, { repoRoot });
  assert.equal(find(), null);
  const own = put(join(dir('repo/crates/siso-sandbox/target/release'), 'siso-sandbox'));
  assert.equal(find(), own);
  const name = `siso-sandbox-${process.platform}-${process.arch}`, cached = put(join(cache, name));
  assert.equal(find(), cached);
  assert.equal(find({ SISO_NATIVE_OFF: '1' }), null);
  const installed = put(join(bin, 'siso-sandbox'));
  assert.equal(find(), installed);
  const built = put(join(dir('target/release'), 'siso-sandbox'));
  assert.equal(find({ CARGO_TARGET_DIR: join(root, 'find/target') }), built);
  assert.equal(find({ SISO_SANDBOX_BIN: join(root, 'absent') }), null);
  assert.equal(find({ SISO_SANDBOX_BIN: cached }), cached);
  rmSync(installed);
  writeFileSync(join(cache, 'checksums.sha256'), `${'0'.repeat(64)}  ${name}\n`);
  assert.throws(() => find(), /SHA-256 mismatch/);
});

if (process.platform === 'linux') {
  test('kernel accepts Landlock and seccomp', () => {
    assert.ok(binary);
    const probe = probeSandbox(binary);
    assert.ok(probe.ready && probe.landlock_abi >= 1 && probe.seccomp_net_deny);
  });

  test('read-only input and writable output', () => {
    const dest = join(output, 'copy');
    const result = runSandboxed(['/usr/bin/cat', input], policy, binary);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, 'allowed');
    const write = child("require('fs').writeFileSync(process.argv[1], 'done')", dest);
    assert.equal(write.status, 0, write.stderr);
    assert.equal(readFileSync(dest, 'utf8'), 'done');
  });

  test('write outside the granted directory fails before creation', () => {
    const result = child("require('fs').writeFileSync(process.argv[1], 'escaped')", outside);
    assert.equal(existsSync(outside), false);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /EACCES|EPERM/);
  });

  test('ungranted canary cannot be read', () => {
    const result = child("require('fs').readFileSync(process.argv[1])", canary);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /EACCES/);
  });

  test('loopback TCP fails with a permission error', () => {
    const result = child("require('net').connect(1, '127.0.0.1').on('error', e => console.log(e.code))", '');
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout.trim(), /^(EPERM|EACCES)$/);
  });

  test('an outbound exception permits only the selected TCP port on ABI 4+', async t => {
    const server = createServer();
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    t.after(() => { server.close(); });
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const script = "const c = require('net').connect(+process.argv[1], '127.0.0.1', () => c.destroy()); c.on('error', e => console.log(e.code))";
    const connect = (port: number) => runSandboxed([process.execPath, '-e', script, String(address.port)],
      { ...policy, allowTcpPorts: [port], timeoutMs: 10000 }, binary);
    const allowed = connect(address.port);
    if (probeSandbox(binary).landlock_abi < 4) {
      assert.equal(allowed.status, 78);
      return;
    }
    assert.equal(allowed.status, 0, allowed.stderr);
    assert.equal(allowed.stdout, '');
    const blocked = connect(address.port === 1 ? 2 : 1);
    assert.match(blocked.stdout.trim(), /^(EPERM|EACCES)$/);
  });

  test('invalid path fails before child launch', () => {
    const dest = join(output, 'unexpected');
    const result = runSandboxed(['/usr/bin/touch', dest], { ...policy, ro: [...ro, outside] }, binary);
    assert.equal(result.status, 78);
    assert.match(result.stderr, /open-policy-path/);
    assert.equal(existsSync(dest), false);
  });

  test('20 paired spawns', t => {
    const sample = (caged: boolean) => {
      const start = performance.now();
      const result = caged ? runSandboxed(['/usr/bin/true'], policy, binary) : spawnSync('/usr/bin/true');
      const elapsed = performance.now() - start;
      assert.equal(result.status, 0);
      return elapsed;
    };
    let raw = 0;
    let sandboxed = 0;
    for (let i = 0; i < 20; i++) {
      raw += sample(false);
      sandboxed += sample(true);
    }
    t.diagnostic(JSON.stringify({ raw_ms: raw / 20, sandboxed_ms: sandboxed / 20, overhead_ms: (sandboxed - raw) / 20 }));
  });
}
