// Verifies bin/siso-check.ts shares its HMAC gate-cache key across linked git worktrees via --git-common-dir
// and fails closed when the key is rotated, tampered, or malformed.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { CACHE_KEY_FILE, cacheKey, runOnce, type Step } from './siso-check.ts';

const nodeCmd = (js: string): readonly string[] => [process.execPath, '-e', js];

test('cacheKey shares HMAC key across git worktrees via --git-common-dir and rejects tampered keys', async () => {
  const root = mkdtempSync(join(tmpdir(), 'siso-wt-cache-'));
  try {
    const mainRepo = join(root, 'main');
    const wt2 = join(root, 'wt2');
    const gitEnv = {
      ...process.env,
      TZ: 'UTC',
      GIT_AUTHOR_NAME: 'Test Bot',
      GIT_AUTHOR_EMAIL: 'bot@example.test',
      GIT_COMMITTER_NAME: 'Test Bot',
      GIT_COMMITTER_EMAIL: 'bot@example.test',
    };
    mkdirSync(join(mainRepo, 'src'), { recursive: true });
    writeFileSync(join(mainRepo, 'src', 'a.ts'), 'export const a = 1;\n');
    assert.equal(spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: mainRepo, env: gitEnv, timeout: 15_000 }).status, 0);
    assert.equal(spawnSync('git', ['add', '.'], { cwd: mainRepo, env: gitEnv, timeout: 15_000 }).status, 0);
    assert.equal(spawnSync('git', ['commit', '-q', '-m', 'init'], { cwd: mainRepo, env: gitEnv, timeout: 15_000 }).status, 0);
    assert.equal(
      spawnSync('git', ['worktree', 'add', '-q', '-b', 'wt-branch', wt2, 'HEAD'], { cwd: mainRepo, env: gitEnv, timeout: 15_000 }).status,
      0,
    );

    const kMain = cacheKey(mainRepo);
    const kWt2 = cacheKey(wt2);
    assert.notEqual(kMain, null, 'main repo must create a shared key');
    assert.notEqual(kWt2, null, 'linked worktree must resolve the shared key');
    assert.deepEqual(kMain, kWt2, 'both worktrees must share the exact same HMAC key');
    assert.ok(existsSync(join(mainRepo, '.git', CACHE_KEY_FILE)), 'key lives in shared git common dir');

    // A verified green pass from mainRepo verifies cleanly in wt2 when cache file is shared
    const step: Step[] = [{ name: 'typecheck', cmd: nodeCmd('process.exit(0)') }];
    const first = await runOnce(mainRepo, step, true);
    assert.equal(first.results[0]?.ok, true);
    assert.equal(first.results[0]?.cached, false);
    const mainCache = readFileSync(join(mainRepo, '.out', 'gate-cache.json'), 'utf8');
    mkdirSync(join(wt2, '.out'), { recursive: true });
    writeFileSync(join(wt2, '.out', 'gate-cache.json'), mainCache);
    const shared = await runOnce(wt2, step, true);
    assert.equal(shared.results[0]?.ok, true);
    assert.equal(shared.results[0]?.cached, true, 'worktree 2 must accept verified pass signed with shared key');

    // Tampering the shared key (wrong key or malformed bytes) must reject the cached pass
    const keyFile = join(mainRepo, '.git', CACHE_KEY_FILE);
    writeFileSync(keyFile, `${'0'.repeat(64)}\n`, { mode: 0o600 });
    const afterRotate = await runOnce(wt2, step, true);
    assert.equal(afterRotate.results[0]?.cached, false, 'rotated/tampered key must invalidate cached pass');

    writeFileSync(keyFile, 'not-valid-hex\n', { mode: 0o600 });
    assert.equal(cacheKey(wt2), null, 'malformed key file must fail closed to null');
    const outside = join(root, 'outside');
    mkdirSync(outside);
    assert.equal(cacheKey(outside), null, 'no key outside git');
    assert.equal(existsSync(join(outside, CACHE_KEY_FILE)), false, 'and no key file left behind');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
