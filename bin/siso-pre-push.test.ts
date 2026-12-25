// Tests for bin/siso-pre-push.ts and .githooks/pre-push: fail-closed private-name scanning before git push.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { makeTmp } from '../test-support/harness.ts';
import {
  commitsToPush, loadDenyList, parseAddedChunks, parsePushUpdates, resolveDenyFile, runPrePush, scanCommit,
} from './siso-pre-push.ts';
import { denyTerms } from './siso-oss-check.ts';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const PRE_PUSH_SCRIPT = join(REPO_ROOT, 'bin/siso-pre-push.ts');
const ZERO_SHA = '0'.repeat(40);
const GIT_ID = ['-c', 'user.name=tester', '-c', 'user.email=tester@example.invalid', '-c', 'commit.gpgsign=false'];

function git(cwd: string, args: readonly string[], env?: NodeJS.ProcessEnv): { readonly status: number; readonly out: string } {
  const r = spawnSync('git', [...GIT_ID, ...args], { cwd, encoding: 'utf8', env: env ?? process.env });
  return { status: r.status ?? 1, out: `${r.stdout ?? ''}${r.stderr ?? ''}` };
}

function revParse(cwd: string, ref = 'HEAD'): string {
  return execFileSync('git', ['-C', cwd, 'rev-parse', ref], { encoding: 'utf8' }).trim();
}

/** Real bare remote + local clone wired with a pre-push hook calling bin/siso-pre-push.ts. */
function makeCloneWithHook(t: TestContext): {
  readonly remote: string; readonly clone: string; readonly denyFile: string; readonly xdgHome: string;
} {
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
  test('resolveDenyFile & loadDenyList match siso ship default and fail closed on missing, unreadable, or empty list', (t) => {
    const dir = makeTmp(t, 'deny-load-');
    const custom = join(dir, 'custom.txt');
    assert.equal(resolveDenyFile({ SISO_OSS_DENY_FILE: custom }), custom);
    assert.equal(resolveDenyFile({ XDG_STATE_HOME: dir }), join(dir, 'siso-oss', 'deny.txt'));
    assert.equal(resolveDenyFile({}), join(homedir(), '.local', 'state', 'siso-oss', 'deny.txt'));

    const missing = loadDenyList({ XDG_STATE_HOME: join(dir, 'nope') });
    assert.ok('error' in missing);
    assert.match(missing.error, /private deny list not found/);
    assert.match(missing.error, /SISO_OSS_DENY_FILE/);
    assert.match(missing.error, /deny\.txt/);

    // Passing a directory triggers readFileSync error -> fail closed with unreadable message
    const unreadable = loadDenyList({ SISO_OSS_DENY_FILE: dir });
    assert.ok('error' in unreadable);
    assert.match(unreadable.error, /cannot read private deny list/);

    const empty = join(dir, 'empty.txt');
    writeFileSync(empty, '# comments only\n\n');
    const emptyRes = loadDenyList({ SISO_OSS_DENY_FILE: empty });
    assert.ok('error' in emptyRes);
    assert.match(emptyRes.error, /0 terms/);

    writeFileSync(custom, 'Globex Corp\n');
    const ok = loadDenyList({ SISO_OSS_DENY_FILE: custom });
    assert.ok('terms' in ok && ok.terms.length === 1);
  });

  test('parsePushUpdates filters deletions/malformed rows; parseAddedChunks tracks multi-file hunks, /dev/null, and line numbers', () => {
    const sha = 'a'.repeat(40), sha2 = 'b'.repeat(40);
    const updates = parsePushUpdates([
      `refs/heads/main ${sha} refs/heads/main ${ZERO_SHA}`,
      `(delete) ${ZERO_SHA} refs/heads/old ${sha}`,
      'short line',
      `refs/heads/bad not-a-sha refs/heads/bad ${ZERO_SHA}`,
      `refs/heads/feat ${sha2} refs/heads/feat ${sha}`,
    ].join('\n'));
    assert.deepEqual(updates, [
      { localRef: 'refs/heads/main', localSha: sha, remoteRef: 'refs/heads/main', remoteSha: ZERO_SHA },
      { localRef: 'refs/heads/feat', localSha: sha2, remoteRef: 'refs/heads/feat', remoteSha: sha },
    ]);

    const diff = [
      'diff --git a/src/a.ts b/src/a.ts',
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -1,0 +10,2 @@',
      '+const one = 1;',
      '+const two = 2;',
      '@@ -20,1 +25,1 @@',
      '-removed line',
      '+const three = 3;',
      'diff --git a/src/gone.ts b/src/gone.ts',
      '--- a/src/gone.ts',
      '+++ /dev/null',
      '@@ -1,1 +0,0 @@',
      '-old',
      '+stray after dev-null must be ignored',
      'diff --git a/src/headerless.ts b/src/headerless.ts',
      '+stray before +++ must be ignored',
      'diff --git a/src/b.ts b/src/b.ts',
      '--- /dev/null',
      '+++ b/src/b.ts',
      '@@ -0,0 +5,2 @@',
      '+line five',
      '+line six',
      '@@ bad-header @@',
      '+fallback line one',
    ].join('\n');
    assert.deepEqual(parseAddedChunks(diff), [
      { file: 'src/a.ts', line: 10, text: 'const one = 1;\nconst two = 2;' },
      { file: 'src/a.ts', line: 25, text: 'const three = 3;' },
      { file: 'src/b.ts', line: 5, text: 'line five\nline six' },
      { file: 'src/b.ts', line: 1, text: 'fallback line one' },
    ]);
  });

  test('scanCommit reports exact 12-char SHA, exact line numbers, multi-occurrence path masking, multi-file isolation, and dedup', (t) => {
    const dir = makeTmp(t, 'scan-commit-');
    execFileSync('git', ['init', '-q', dir]);
    const deny = denyTerms(['Globex Corp', 'Oster Dam']);

    // Initial commit with files to edit and delete
    writeFileSync(join(dir, 'old.txt'), 'will be deleted\n');
    writeFileSync(join(dir, 'clean.txt'), 'line 1\nline 2\n');
    writeFileSync(join(dir, 'globex-corp-and-globex-corp.txt'), '1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n');
    assert.equal(git(dir, ['add', '-A']).status, 0);
    assert.equal(git(dir, ['commit', '-qm', 'base']).status, 0);

    // Commit touching 3 files: delete old.txt, edit clean.txt (with non-private email), and add 2 hunks in double-denied filename
    assert.equal(git(dir, ['rm', '-q', 'old.txt']).status, 0);
    const nonPrivateEmail = ['alice', 'company.io'].join(String.fromCharCode(64));
    writeFileSync(join(dir, 'clean.txt'), `line 1\ncontact ${nonPrivateEmail}\n`);
    writeFileSync(
      join(dir, 'globex-corp-and-globex-corp.txt'),
      'Globex Corp and Globex Corp\n2\n3\n4\n5\n6\n7\n8\n9\nOster Dam here\n',
    );
    assert.equal(git(dir, ['add', '-A']).status, 0);
    assert.equal(git(dir, ['commit', '-qm', 'multi-hunk edit']).status, 0);
    const sha = revParse(dir);
    const short = sha.slice(0, 12);

    const findings = scanCommit(dir, sha, deny);
    // Exact 3 findings: 1 deduped path hit (both occurrences masked), line 1 deduped hit, line 10 hit; zero for old.txt or email
    assert.deepEqual(findings, [
      { rule: 'private-term', where: `commit ${short} term#1-and-term#1.txt (path)`, line: 0, hint: 'term#1' },
      { rule: 'private-term', where: `commit ${short} term#1-and-term#1.txt`, line: 1, hint: 'term#1' },
      { rule: 'private-term', where: `commit ${short} term#1-and-term#1.txt`, line: 10, hint: 'term#2' },
    ]);
    for (const f of findings) {
      assert.equal(f.where.includes(sha), false, 'where must use 12-char short SHA, not 40-char');
      assert.equal(/globex|oster/i.test(f.where), false, `unmasked path: ${f.where}`);
    }
  });

  test('scanCommit reads the author and committer names, and passes clean ones', (t) => {
    const dir = makeTmp(t, 'scan-names-');
    execFileSync('git', ['init', '-q', dir]);
    const deny = denyTerms(['Globex Corp', 'Oster Dam']);
    const scan = (author: string, committer: string, message: string): string[] => {
      assert.equal(git(dir, ['-c', `author.name=${author}`, '-c', `committer.name=${committer}`, 'commit', '-q', '--allow-empty', '-m', message]).status, 0);
      return scanCommit(dir, revParse(dir), deny).map((f) => `${f.rule} ${f.where.replace(/[0-9a-f]{12}/, 'C')}:${String(f.line)} ${f.hint}`);
    };
    assert.deepEqual(scan('Dev', 'Builder', 'a step'), []);
    assert.deepEqual(scan('GLOBEX-CORP', 'Builder', 'a step'), ['private-term commit C author:0 term#1']);
    assert.deepEqual(scan('Dev', 'Oster Dam', 'Seen at Globex Corp'), ['private-term commit C committer:0 term#2', 'private-term commit C message:1 term#1']);
  });

  test('commitsToPush scopes by remoteName vs --remotes and remoteSha object; CLI forwards argv[2] remoteName', (t) => {
    const base = makeTmp(t, 'remotes-');
    const originBare = join(base, 'origin.git');
    const upstreamBare = join(base, 'upstream.git');
    const repo = join(base, 'repo');
    const denyFile = join(base, 'deny.txt');
    writeFileSync(denyFile, 'Globex Corp\n');
    mkdirSync(originBare, { recursive: true });
    mkdirSync(upstreamBare, { recursive: true });
    execFileSync('git', ['init', '--bare', '-q', originBare]);
    execFileSync('git', ['init', '--bare', '-q', upstreamBare]);
    execFileSync('git', [...GIT_ID, 'clone', '-q', originBare, repo]);
    execFileSync('git', ['-C', repo, 'remote', 'add', 'upstream', upstreamBare]);

    // C1 pushed to origin
    writeFileSync(join(repo, 'a.txt'), 'clean\n');
    assert.equal(git(repo, ['add', 'a.txt']).status, 0);
    assert.equal(git(repo, ['commit', '-qm', 'c1 clean']).status, 0);
    const c1 = revParse(repo);
    assert.equal(git(repo, ['push', '-u', 'origin', 'HEAD']).status, 0);

    // C2 (with private term) pushed ONLY to upstream, NOT to origin
    writeFileSync(join(repo, 'b.txt'), 'leaks Globex Corp\n');
    assert.equal(git(repo, ['add', 'b.txt']).status, 0);
    assert.equal(git(repo, ['commit', '-qm', 'c2 leak']).status, 0);
    const c2 = revParse(repo);
    assert.equal(git(repo, ['push', 'upstream', 'HEAD']).status, 0);

    const newBranch = { localRef: 'refs/heads/feat', localSha: c2, remoteRef: 'refs/heads/feat', remoteSha: ZERO_SHA };
    // With remoteName='origin': C2 is NOT on origin, so C2 is returned (and NOT C1!)
    assert.deepEqual(commitsToPush(repo, [newBranch], 'origin'), [c2]);
    // With no or empty remoteName: --remotes includes upstream which already has C2 -> []
    assert.deepEqual(commitsToPush(repo, [newBranch]), []);
    assert.deepEqual(commitsToPush(repo, [newBranch], ''), []);
    // With remoteSha=c1 (existing commit object, no remoteName): rev-list c1..c2 -> [c2] (fallback --remotes would return [])
    assert.deepEqual(commitsToPush(repo, [{ ...newBranch, remoteSha: c1 }]), [c2]);
    // With non-zero remoteSha missing locally: cat-file fails -> falls back to --remotes=origin -> [c2]
    assert.deepEqual(commitsToPush(repo, [{ ...newBranch, remoteSha: 'f'.repeat(40) }], 'origin'), [c2]);
    // Deduplicates across multiple ref updates pointing to same commit
    assert.deepEqual(commitsToPush(repo, [newBranch, { ...newBranch, localRef: 'refs/heads/feat2' }], 'origin'), [c2]);
    // runPrePush forwards remoteName to commitsToPush
    const rpLines: string[] = [];
    const rpOrigin = runPrePush({
      repo, remoteName: 'origin', stdin: `refs/heads/feat ${c2} refs/heads/feat ${ZERO_SHA}\n`,
      env: { SISO_OSS_DENY_FILE: denyFile }, err: (l) => { rpLines.push(l); },
    });
    assert.equal(rpOrigin, 1);
    assert.match(rpLines.join('\n'), /pre-push: refused push — 1 private-term finding\(s\) in 1 commit\(s\):/);
    assert.equal(runPrePush({
      repo, stdin: `refs/heads/feat ${c2} refs/heads/feat ${ZERO_SHA}\n`,
      env: { SISO_OSS_DENY_FILE: denyFile }, err: () => {},
    }), 0);

    // CLI directly forwards argv[2] ('origin') to runPrePush and writes summary header + finding to stderr
    const cli = spawnSync(process.execPath, [PRE_PUSH_SCRIPT, 'origin'], {
      cwd: repo,
      encoding: 'utf8',
      input: `refs/heads/feat ${c2} refs/heads/feat ${ZERO_SHA}\n`,
      env: { ...process.env, SISO_OSS_DENY_FILE: denyFile },
    });
    assert.equal(cli.status, 1, cli.stderr);
    assert.match(cli.stderr, /pre-push: refused push — 1 private-term finding\(s\) in 1 commit\(s\):/);
    assert.match(cli.stderr, new RegExp(`commit ${c2.slice(0, 12)} b\\.txt:1\\s+term#1`));
    assert.equal(/globex/i.test(cli.stderr), false);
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
    assert.match(redFile.out, /pre-push: refused push — 1 private-term finding\(s\) in 1 commit\(s\):/);
    assert.match(redFile.out, /term#1/);
    assert.equal(/globex/i.test(redFile.out), false, `hook leaked raw term: ${redFile.out}`);
    assert.equal(revParse(remote), beforeHead, 'remote must not advance on refused push');

    // 3. In-process runPrePush verifies commit message (accented), split lines, missing list, and branch deletion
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
    assert.match(redMsg.out, /pre-push: refused push — 1 private-term finding\(s\) in 1 commit\(s\):/);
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

    // Missing deny list fails closed and explains how to add it
    assert.equal(git(clone, ['reset', '--hard', beforeHead]).status, 0);
    writeFileSync(join(clone, 'more.txt'), 'clean\n');
    assert.equal(git(clone, ['add', 'more.txt']).status, 0);
    assert.equal(git(clone, ['commit', '-qm', 'clean commit']).status, 0);
    const missingEnv = { ...process.env, XDG_STATE_HOME: join(makeTmp(t, 'no-xdg-'), 'missing'), SISO_OSS_DENY_FILE: '' };
    const refused = checkInProcess(revParse(clone), missingEnv);
    assert.equal(refused.code, 1);
    assert.match(refused.out, /private deny list not found/);
    assert.match(refused.out, /SISO_OSS_DENY_FILE/);
    assert.match(refused.out, /deny\.txt/);

    // Branch deletion (all-zero local SHA) is allowed when deny list exists
    const delLines: string[] = [];
    const delCode = runPrePush({
      repo: clone,
      stdin: `(delete) ${ZERO_SHA} refs/heads/old ${'a'.repeat(40)}\n`,
      env,
      err: (l) => { delLines.push(l); },
    });
    assert.equal(delCode, 0, delLines.join('\n'));
  });
});
