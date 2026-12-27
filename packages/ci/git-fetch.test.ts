// Concurrency and lock-retry tests for packages/ci/git-fetch.ts, land.ts, and merge-tree.ts.
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { fetchRefSafe, fetchWithLockRetry } from './git-fetch.ts';
import type { GitCommandResult } from './git-fetch.ts';
import { landMain, LOCAL_PROOF_SCHEMA } from './land.ts';
import { mergeTree } from './merge-tree.ts';

const MOVED_ERR = "error: cannot lock ref 'refs/remotes/origin/main': is at abc123 but expected def456";
const LOCKED_ERR = "fatal: Unable to create '/repo/.git/refs/remotes/origin/main.lock': File exists.";
const SPEC = '+refs/heads/main:refs/remotes/origin/main';

function scripted(...failures: string[]) {
  const waits: number[] = [];
  const calls: (readonly string[])[] = [];
  const runner = (_repo: string, args: readonly string[]): GitCommandResult => {
    calls.push(args);
    const stderr = failures.shift();
    return { status: stderr === undefined ? 0 : 128, stdout: '', stderr: stderr ?? LOCKED_ERR };
  };
  const run = (): void => {
    fetchWithLockRetry('/tmp/unused', 'origin', SPEC, { runner, wait: (ms) => { waits.push(ms); } });
  };
  return { run, calls, waits };
}

function makeFixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'siso-git-fetch-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env: NodeJS.ProcessEnv = {
    PATH: process.env['PATH'],
    HOME: root,
    TZ: 'UTC',
    LC_ALL: 'C',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
  };
  const git = (...args: string[]): string =>
    execFileSync('git', args, { cwd: root, env, encoding: 'utf8' }).trim();
  git('init', '-q', '--bare', '-b', 'main', 'origin.git');
  git('init', '-q', '-b', 'main', 'publisher');
  let seq = 0;
  const push = (ref: string, file = `f-${++seq}.txt`, content = `${ref}-${seq}\n`): string => {
    writeFileSync(join(root, 'publisher', file), content);
    git('-C', 'publisher', 'add', file);
    git('-C', 'publisher', '-c', 'user.name=ci-test', '-c', 'user.email=ci@localhost.invalid', 'commit', '-q', '-m', ref);
    git('-C', 'publisher', 'push', '-q', '-f', '../origin.git', `HEAD:${ref}`);
    return git('-C', 'publisher', 'rev-parse', 'HEAD');
  };
  const baseSha = push('refs/heads/main', 'base.txt', 'base\n');
  git('clone', '-q', 'origin.git', 'work');
  const work = join(root, 'work');
  const fetchHead = join(work, '.git', 'FETCH_HEAD');
  writeFileSync(fetchHead, 'sentinel fetch head\n');
  return { root, work, env, git, push, baseSha, fetchHead };
}

function releaseLockAfter(t: TestContext, lockPath: string, delaySec: string): Promise<unknown> {
  mkdirSync(dirname(lockPath), { recursive: true });
  writeFileSync(lockPath, '', { flag: 'wx' });
  const child = spawn('/bin/sh', ['-c', 'sleep "$1" && rm -f "$2"', '_', delaySec, lockPath], { stdio: 'ignore' });
  const done = once(child, 'close');
  t.after(async () => {
    rmSync(lockPath, { force: true });
    await done;
  });
  return done;
}

test('fetchWithLockRetry retries transient lock errors and fails fast on non-lock errors', () => {
  const transient = [
    MOVED_ERR,
    "error: cannot lock ref 'refs/remotes/origin/main': reference already exists",
    LOCKED_ERR,
    'fatal: Lock file /repo/.git/packed-refs.lock already exists',
    'Another git process seems to be running in this repository',
  ];
  for (const reason of transient) {
    const { run, calls, waits } = scripted(reason);
    run();
    assert.equal(calls.length, 2);
    assert.equal(calls[0]?.[0], 'fetch');
    assert.ok(calls[0]?.includes('--no-write-fetch-head'));
    assert.ok(calls[0]?.includes('--refmap='));
    assert.deepEqual(calls[1], calls[0]);
    assert.deepEqual(waits, [50]);
  }

  const permanent = [
    'Could not resolve host',
    "fatal: couldn't find remote ref main",
    'Authentication failed',
    "fatal: 'bogus' does not appear to be a git repository",
    "error: cannot lock ref 'refs/remotes/origin/main': Permission denied",
    '',
  ];
  for (const reason of permanent) {
    const { run, calls, waits } = scripted(reason);
    assert.throws(run, /git fetch failed \(128\)/);
    assert.equal(calls.length, 1);
    assert.deepEqual(waits, []);
  }

  // Fifth transient lock failure throws without a sixth fetch.
  const exhausted = scripted(MOVED_ERR, LOCKED_ERR, MOVED_ERR, MOVED_ERR, LOCKED_ERR);
  assert.throws(exhausted.run, /main\.lock.*File exists/);
  assert.equal(exhausted.calls.length, 5);
  assert.deepEqual(exhausted.waits, [50, 120, 250, 500]);

  // Rejects flag-injecting inputs immediately.
  assert.throws(() => fetchWithLockRetry('/tmp/unused', '--upload-pack=bad', SPEC), /invalid git remote/);
  assert.throws(() => fetchRefSafe('/tmp/unused', 'origin', 'refs/heads/main:refs/heads/evil'), /invalid git source ref/);
});

test('real bare repo with pre-created .lock file clearing after 100ms crashes raw git fetch but succeeds via retry', async (t) => {
  const fx = makeFixture(t);
  const nextTip = fx.push('refs/heads/main', 'next.txt', 'next\n');
  const lockPath = join(fx.work, '.git', 'refs', 'remotes', 'origin', 'main.lock');

  // Prove the planted lock condition genuinely crashes raw `git fetch` (and still pollutes FETCH_HEAD).
  mkdirSync(dirname(lockPath), { recursive: true });
  writeFileSync(lockPath, '', { flag: 'wx' });
  const raw = spawnSync('git', ['-C', fx.work, 'fetch', '--no-tags', '--quiet', 'origin', SPEC], {
    env: fx.env,
    encoding: 'utf8',
  });
  unlinkSync(lockPath);
  assert.notEqual(raw.status, 0, 'raw git fetch must fail when .lock file exists');
  assert.match(raw.stderr, /File exists|cannot lock ref/i);

  // Restore sentinel FETCH_HEAD, then hold the same real .lock file and clear it after 150ms: retry succeeds.
  writeFileSync(fx.fetchHead, 'sentinel fetch head\n');
  const released = releaseLockAfter(t, lockPath, '0.15');
  let retries = 0;
  fetchWithLockRetry(fx.work, 'origin', SPEC, {
    env: fx.env,
    wait: (ms) => {
      retries++;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    },
  });
  await released;

  assert.ok(retries >= 1, 'expected at least one lock-contention retry');
  assert.equal(fx.git('-C', 'work', 'rev-parse', 'refs/remotes/origin/main'), nextTip);
  assert.equal(readFileSync(fx.fetchHead, 'utf8'), 'sentinel fetch head\n');
});

test('concurrent parallel fetches of distinct branches and PRs return exact SHAs with zero leftover temp refs', async (t) => {
  const fx = makeFixture(t);
  const shaA = fx.push('refs/heads/branch-a', 'a.txt', 'branch-a\n');
  const shaB = fx.push('refs/heads/branch-b', 'b.txt', 'branch-b\n');
  const shaPr1 = fx.push('refs/pull/101/head', 'pr1.txt', 'pr-101\n');
  const shaPr2 = fx.push('refs/pull/202/head', 'pr2.txt', 'pr-202\n');
  assert.equal(new Set([shaA, shaB, shaPr1, shaPr2]).size, 4);

  const modUrl = new URL('./git-fetch.ts', import.meta.url).href;
  const workerCode = `
    import { readSync } from 'node:fs';
    import { fetchRefSafe, fetchWithLockRetry } from ${JSON.stringify(modUrl)};
    const [work, mode, ref, roundsRaw] = process.argv.slice(1);
    const rounds = Number(roundsRaw);
    function pause(msg) {
      console.log(msg);
      if (readSync(0, Buffer.alloc(1)) !== 1) throw new Error('parent closed');
    }
    for (let i = 0; i < rounds; i++) {
      pause('ready');
      if (mode === 'safe') {
        const sha = fetchRefSafe(work, 'origin', ref, {
          withRef: (tmpRef, resolved) => {
            pause('pinned ' + tmpRef);
            return resolved;
          },
        });
        console.log(sha);
      } else {
        fetchWithLockRetry(work, 'origin', '+refs/heads/main:refs/remotes/origin/main');
        pause('fetched');
      }
    }
  `;

  const refs = [
    ['refs/heads/branch-a', shaA],
    ['refs/heads/branch-b', shaB],
    ['refs/pull/101/head', shaPr1],
    ['refs/pull/202/head', shaPr2],
    ['refs/heads/branch-a', shaA],
    ['refs/heads/branch-b', shaB],
    ['refs/pull/101/head', shaPr1],
    ['refs/pull/202/head', shaPr2],
  ] as const;

  const jobs = refs.map(([ref]) => {
    const child = spawn(
      process.execPath,
      ['--input-type=module', '-e', workerCode, fx.work, 'safe', ref, '2'],
      { env: fx.env, stdio: ['pipe', 'pipe', 'inherit'], timeout: 20_000 },
    );
    const done = once(child, 'close');
    t.after(async () => {
      child.stdin.end();
      await done;
    });
    return { child, done, lines: createInterface({ input: child.stdout })[Symbol.asyncIterator]() };
  });

  const readAll = async (): Promise<string[]> => {
    const out: string[] = [];
    for (const { lines } of jobs) out.push(String((await lines.next()).value));
    return out;
  };
  const goAll = () => { for (const { child } of jobs) child.stdin.write('x'); };

  for (let round = 0; round < 2; round++) {
    assert.deepEqual(await readAll(), Array(refs.length).fill('ready'));
    goAll();
    const pinned = await readAll();
    // Every concurrent caller holds its own unique refs/tmp-fetch/* ref simultaneously.
    assert.equal(new Set(pinned).size, refs.length);
    for (const line of pinned) assert.match(line, /^pinned refs\/tmp-fetch\//);
    goAll();
    assert.deepEqual(await readAll(), refs.map(([, sha]) => sha));
    assert.equal(fx.git('-C', 'work', 'for-each-ref', 'refs/tmp-fetch'), '');
  }
  for (const { done } of jobs) assert.deepEqual(await done, [0, null]);
  assert.equal(readFileSync(fx.fetchHead, 'utf8'), 'sentinel fetch head\n');
});

test('fetchRefSafe cleans up temp ref on failure and mergeTree fetchRemote computes clean tree without FETCH_HEAD drift', (t) => {
  const fx = makeFixture(t);
  const headSha = fx.push('refs/pull/7/head', 'feature.txt', 'feature\n');
  // Base stayed at fx.baseSha; reset publisher main back to baseSha so origin main != pr head.
  fx.git('-C', 'origin.git', 'update-ref', 'refs/heads/main', fx.baseSha);

  // If withRef throws, temp ref is still cleaned up and original error surfaces.
  assert.throws(
    () => fetchRefSafe(fx.work, 'origin', 'refs/pull/7/head', {
      env: fx.env,
      withRef: () => { throw new Error('boom inside callback'); },
    }),
    /boom inside callback/,
  );
  assert.equal(fx.git('-C', 'work', 'for-each-ref', 'refs/tmp-fetch'), '');

  // mergeTree with fetchRemote: true fetches both refs into isolated temp refs and leaves zero leftovers.
  const mt = mergeTree({
    repo: fx.work,
    baseSha: fx.baseSha,
    headSha,
    fetchRemote: true,
    expectedBaseRef: 'refs/heads/main',
    expectedHeadRef: 'refs/pull/7/head',
  });
  assert.equal(mt.clean, true);
  assert.deepEqual(mt.conflicts, []);
  assert.ok(mt.files.includes('feature.txt'));
  assert.equal(fx.git('-C', 'work', 'for-each-ref', 'refs/tmp-fetch'), '');
  assert.equal(readFileSync(fx.fetchHead, 'utf8'), 'sentinel fetch head\n');

  // Moving remote tip invalidates stale SHA cleanly and leaves zero temp refs.
  fx.push('refs/pull/7/head', 'feature2.txt', 'feature2\n');
  assert.throws(
    () => mergeTree({
      repo: fx.work,
      baseSha: fx.baseSha,
      headSha,
      fetchRemote: true,
      expectedBaseRef: 'refs/heads/main',
      expectedHeadRef: 'refs/pull/7/head',
    }),
    /stale head SHA/,
  );
  assert.equal(fx.git('-C', 'work', 'for-each-ref', 'refs/tmp-fetch'), '');
});

test('landMain --local-proof survives transient PR ref lock clearing after 100ms without mutating FETCH_HEAD', async (t) => {
  const fx = makeFixture(t);
  const headSha = fx.push('refs/pull/7/head', 'land-pr.txt', 'from-pr\n');
  fx.git('-C', 'origin.git', 'update-ref', 'refs/heads/main', fx.baseSha);

  // Compute expected tree independently on publisher so this test exercises landMain directly.
  const pubDir = join(fx.root, 'publisher');
  fx.git('-C', 'publisher', 'update-ref', 'refs/heads/base-pin', fx.baseSha);
  const expected = mergeTree({
    repo: pubDir,
    baseSha: fx.baseSha,
    headSha,
    baseRef: 'refs/heads/base-pin',
    headRef: 'HEAD',
  });
  assert.equal(expected.clean, true);

  const binDir = mkdtempSync(join(tmpdir(), 'siso-git-fetch-bin-'));
  t.after(() => rmSync(binDir, { recursive: true, force: true }));
  const proofPath = join(binDir, 'proof.json');
  writeFileSync(proofPath, JSON.stringify({
    schema: LOCAL_PROOF_SCHEMA,
    ok: true,
    baseSha: fx.baseSha,
    headSha,
    mergeTree: expected.tree,
    doctorOk: true,
    envHash: '4'.repeat(64),
    checks: [{ name: 'ci-gate', ok: true }],
  }));
  const prJson = JSON.stringify({
    state: 'open',
    head: { sha: headSha },
    base: { ref: 'main', sha: fx.baseSha },
    stack: null,
  });
  const prLock = join(fx.work, '.git', 'refs', 'remotes', 'origin', 'pr', '7.lock');
  t.after(() => rmSync(prLock, { force: true }));
  const ghPath = join(binDir, 'gh');
  writeFileSync(ghPath, [
    '#!/bin/sh',
    'case "$1 $2" in',
    `  "api repos/org/repo/pulls/7") printf '%s' '${prJson}' ;;`,
    `  "api repos/org/repo/commits/${headSha}/check-runs"*) printf '{"check_runs":[]}' ;;`,
    `  "api repos/org/repo/commits/${headSha}/status"*)`,
    `    mkdir -p '${dirname(prLock)}' && : > '${prLock}'`,
    `    (sleep 0.2 && rm -f '${prLock}') </dev/null >/dev/null 2>&1 &`,
    '    printf \'{"statuses":[]}\' ;;',
    '  *) exit 1 ;;',
    'esac',
  ].join('\n'));
  chmodSync(ghPath, 0o755);

  const prevPath = process.env['PATH'] ?? '';
  process.env['PATH'] = `${binDir}${delimiter}${prevPath}`;
  t.after(() => { process.env['PATH'] = prevPath; });

  let out = '', err = '';
  const code = landMain(
    ['--pr', '7', '--repo', 'org/repo', '--require', 'ci-gate', '--local-proof', proofPath, '--dry-run', '--cwd', fx.work],
    fx.work,
    (s) => { out += s; },
    (s) => { err += s; },
  );

  assert.equal(code, 0, err);
  assert.equal(JSON.parse(out).mode, 'local-proof');
  assert.equal(fx.git('-C', 'work', 'rev-parse', 'refs/remotes/origin/pr/7'), headSha);
  assert.equal(fx.git('-C', 'work', 'for-each-ref', 'refs/tmp-fetch'), '');
  assert.equal(readFileSync(fx.fetchHead, 'utf8'), 'sentinel fetch head\n');
});
