// Tests for bin/siso-pre-push.ts and .githooks/pre-push: fail-closed private-name scanning before git push.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { makeTmp } from '../test-support/harness.ts';
import { loadDenyList, parseAddedChunks, parsePushUpdates, resolveDenyFile, runPrePush } from './siso-pre-push.ts';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const PRE_PUSH_SCRIPT = join(REPO_ROOT, 'bin/siso-pre-push.ts');
const GIT_ID = ['-c', 'user.name=tester', '-c', 'user.email=tester@example.invalid', '-c', 'commit.gpgsign=false'];

function git(cwd: string, args: readonly string[], env?: NodeJS.ProcessEnv): { readonly status: number; readonly out: string } {
  const r = spawnSync('git', [...GIT_ID, ...args], { cwd, encoding: 'utf8', env: env ?? process.env });
  return { status: r.status ?? 1, out: `${r.stdout ?? ''}${r.stderr ?? ''}` };
}

function revParse(cwd: string, ref = 'HEAD'): string {
  return execFileSync('git', ['-C', cwd, 'rev-parse', ref], { encoding: 'utf8' }).trim();
}

/** Real bare remote + local clone wired with a pre-push hook calling bin/siso-pre-push.ts. */
function makeCloneWithHook(t: TestContext): { readonly remote: string; readonly clone: string; readonly denyFile: string; readonly xdgHome: string } {
  const base = makeTmp(t, 'pre-push-');
  const remote = join(base, 'remote.git');
  const clone = join(base, 'clone');
  const hooksDir = join(base, 'hooks');
  const xdgHome = join(base, 'xdg');
  const denyFile = join(xdgHome, 'siso-oss', 'deny.txt');
  mkdirSync(remote, { recursive: true });
  mkdirSync(hooksDir, { recursive: true });
  mkdirSync(dirname(denyFile), { recursive: true });
  writeFileSync(denyFile, '# private practice terms\nGlobex Corp\nOster Dam\n');
  const hookPath = join(hooksDir, 'pre-push');
  writeFileSync(hookPath, `#!/usr/bin/env sh\nset -eu\nexec "${process.execPath}" "${PRE_PUSH_SCRIPT}" "$@"\n`);
  chmodSync(hookPath, 0o755);
  execFileSync('git', ['init', '--bare', '-q', remote]);
  execFileSync('git', [...GIT_ID, 'clone', '-q', remote, clone]);
  execFileSync('git', ['-C', clone, 'config', 'core.hooksPath', hooksDir]);
  writeFileSync(join(clone, 'README.md'), '# demo\n');
  execFileSync('git', ['-C', clone, ...GIT_ID, 'add', 'README.md']);
  execFileSync('git', ['-C', clone, ...GIT_ID, 'commit', '-qm', 'initial clean commit']);
  return { remote, clone, denyFile, xdgHome };
}

describe('siso-pre-push', () => {
  test('resolveDenyFile & loadDenyList match siso ship default and fail closed on missing or empty list', (t) => {
    const dir = makeTmp(t, 'deny-load-');
    const custom = join(dir, 'custom.txt');
    assert.equal(resolveDenyFile({ SISO_OSS_DENY_FILE: custom }), custom);
    assert.equal(resolveDenyFile({ XDG_STATE_HOME: dir }), join(dir, 'siso-oss', 'deny.txt'));

    const missing = loadDenyList({ XDG_STATE_HOME: join(dir, 'nope') });
    assert.ok('error' in missing);
    assert.match(missing.error, /SISO_OSS_DENY_FILE/);
    assert.match(missing.error, /deny\.txt/);

    const empty = join(dir, 'empty.txt');
    writeFileSync(empty, '# comments only\n\n');
    const emptyRes = loadDenyList({ SISO_OSS_DENY_FILE: empty });
    assert.ok('error' in emptyRes);
    assert.match(emptyRes.error, /0 terms/);

    writeFileSync(custom, 'Globex Corp\n');
    const ok = loadDenyList({ SISO_OSS_DENY_FILE: custom });
    assert.ok('terms' in ok && ok.terms.length === 1);
  });

  test('parsePushUpdates skips branch deletions and parseAddedChunks keeps contiguous added lines with line numbers', () => {
    const zero = '0'.repeat(40), sha = 'a'.repeat(40);
    const updates = parsePushUpdates(`refs/heads/main ${sha} refs/heads/main ${zero}\n(delete) ${zero} refs/heads/old ${sha}\n`);
    assert.equal(updates.length, 1);
    assert.equal(updates[0]?.localSha, sha);

    const diff = [
      'diff --git a/src/a.ts b/src/a.ts',
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -1,0 +10,2 @@',
      '+const one = 1;',
      '+const two = 2;',
      '@@ -20,1 +22,0 @@',
      '-removed line',
    ].join('\n');
    assert.deepEqual(parseAddedChunks(diff), [{ file: 'src/a.ts', line: 10, text: 'const one = 1;\nconst two = 2;' }]);
  });

  test('REAL git push hook: clean commit pushes; planted private term refuses and never advances remote or echoes term', (t) => {
    const { clone, remote, xdgHome } = makeCloneWithHook(t);
    const env = { ...process.env, XDG_STATE_HOME: xdgHome, SISO_OSS_DENY_FILE: '' };

    // 1. Clean initial push succeeds via XDG_STATE_HOME default deny list
    const okPush = git(clone, ['push', '-u', 'origin', 'HEAD'], env);
    assert.equal(okPush.status, 0, okPush.out);
    const beforeHead = revParse(remote);

    // 2. Planted private term in added file line is refused by the real pre-push hook
    writeFileSync(join(clone, 'leak.txt'), 'hello Globex Corp world\n');
    assert.equal(git(clone, ['add', 'leak.txt']).status, 0);
    assert.equal(git(clone, ['commit', '-qm', 'innocent message']).status, 0);
    const redFile = git(clone, ['push'], env);
    assert.notEqual(redFile.status, 0);
    assert.match(redFile.out, /term#1/);
    assert.equal(/globex/i.test(redFile.out), false, `hook leaked raw term: ${redFile.out}`);
    assert.equal(revParse(remote), beforeHead, 'remote must not advance on refused push');

    // 3. In-process runPrePush verifies commit message (accented), split lines, filename masking, missing list, and branch deletion
    const checkInProcess = (localSha: string, checkEnv: NodeJS.ProcessEnv = env): { readonly code: number; readonly out: string } => {
      const lines: string[] = [];
      const code = runPrePush({
        repo: clone,
        remoteName: 'origin',
        stdin: `refs/heads/main ${localSha} refs/heads/main ${beforeHead}\n`,
        env: checkEnv,
        err: (l) => { lines.push(l); },
      });
      return { code, out: lines.join('\n') };
    };

    // Accented term in commit message -> term#2, raw term never echoed
    assert.equal(git(clone, ['reset', '--hard', beforeHead]).status, 0);
    writeFileSync(join(clone, 'ok2.txt'), 'safe content\n');
    assert.equal(git(clone, ['add', 'ok2.txt']).status, 0);
    assert.equal(git(clone, ['commit', '-qm', 'sync Øster Đam notes']).status, 0);
    const redMsg = checkInProcess(revParse(clone));
    assert.equal(redMsg.code, 1);
    assert.match(redMsg.out, /term#2/);
    assert.equal(/oster|øster|dam|đam/i.test(redMsg.out), false, `leaked raw term: ${redMsg.out}`);

    // Split across adjacent added lines -> term#1
    assert.equal(git(clone, ['reset', '--hard', beforeHead]).status, 0);
    writeFileSync(join(clone, 'split.txt'), 'Globex\nCorp\n');
    assert.equal(git(clone, ['add', 'split.txt']).status, 0);
    assert.equal(git(clone, ['commit', '-qm', 'add split lines']).status, 0);
    const redSplit = checkInProcess(revParse(clone));
    assert.equal(redSplit.code, 1);
    assert.match(redSplit.out, /term#1/);
    assert.equal(/globex/i.test(redSplit.out), false);

    // Private term inside added filename -> masked in output
    assert.equal(git(clone, ['reset', '--hard', beforeHead]).status, 0);
    writeFileSync(join(clone, 'globex-corp.txt'), 'clean body\n');
    assert.equal(git(clone, ['add', 'globex-corp.txt']).status, 0);
    assert.equal(git(clone, ['commit', '-qm', 'add file']).status, 0);
    const redPath = checkInProcess(revParse(clone));
    assert.equal(redPath.code, 1);
    assert.match(redPath.out, /term#1/);
    assert.equal(/globex/i.test(redPath.out), false, `leaked filename term: ${redPath.out}`);

    // Missing deny list fails closed and explains how to add it
    assert.equal(git(clone, ['reset', '--hard', beforeHead]).status, 0);
    writeFileSync(join(clone, 'more.txt'), 'clean\n');
    assert.equal(git(clone, ['add', 'more.txt']).status, 0);
    assert.equal(git(clone, ['commit', '-qm', 'clean commit']).status, 0);
    const missingEnv = { ...process.env, XDG_STATE_HOME: join(makeTmp(t, 'no-xdg-'), 'missing'), SISO_OSS_DENY_FILE: '' };
    const refused = checkInProcess(revParse(clone), missingEnv);
    assert.equal(refused.code, 1);
    assert.match(refused.out, /SISO_OSS_DENY_FILE/);
    assert.match(refused.out, /deny\.txt/);

    // Branch deletion (all-zero local SHA) is allowed when deny list exists
    const delLines: string[] = [];
    const delCode = runPrePush({
      repo: clone,
      stdin: `(delete) ${'0'.repeat(40)} refs/heads/old ${'a'.repeat(40)}\n`,
      env,
      err: (l) => { delLines.push(l); },
    });
    assert.equal(delCode, 0, delLines.join('\n'));
  });
});
