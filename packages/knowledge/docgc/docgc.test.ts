import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, test } from 'node:test';
import { unreadCorpus } from './corpus.ts';

const GIT = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null'];

function put(root: string, files: Readonly<Record<string, string>>): void {
  for (const [rel, body] of Object.entries(files)) {
    const full = join(root, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, body);
  }
}

function makeGitRepo(t: { after: (fn: () => void) => void }, files: Readonly<Record<string, string>>): string {
  const root = mkdtempSync(join(tmpdir(), 'docgc-corpus-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  put(root, files);
  assert.equal(spawnSync('git', [...GIT, 'init', '-q'], { cwd: root, encoding: 'utf8' }).status, 0);
  assert.equal(spawnSync('git', [...GIT, 'add', '-A'], { cwd: root, encoding: 'utf8' }).status, 0);
  assert.equal(spawnSync('git', [...GIT, 'commit', '-q', '-m', 'seed'], { cwd: root, encoding: 'utf8' }).status, 0);
  return root;
}

describe('unreadCorpus fast-path and literal checks', () => {
  test('returns empty when no corpus directory or no corpus json files exist', (t) => {
    const noCorpus = makeGitRepo(t, { 'src/a.ts': 'export const a = 1;\n' });
    assert.deepEqual(unreadCorpus(noCorpus), []);
    const emptyCorpus = makeGitRepo(t, { 'corpus/README.txt': 'not json\n' });
    assert.deepEqual(unreadCorpus(emptyCorpus), []);
  });

  test('resolves multiple corpus files listed in packages/kb/hot.ts in one pass', (t) => {
    const root = makeGitRepo(t, {
      'corpus/ALPHA.json': '{}',
      'corpus/BETA.json': '{}',
      'corpus/GAMMA.json': '{}',
      'apps/a/noise.ts': 'export const n = 1;\n',
      'packages/kb/hot.ts': [
        "const FILES = ['ALPHA.json', 'corpus/BETA.json'] as const;",
        'export const gamma = (d: string) => `${d}/corpus/GAMMA.json`;',
        'export { FILES };',
      ].join('\n'),
    });
    assert.deepEqual(unreadCorpus(root), []);
  });

  test('falls back to scanning non-kb files when a corpus file is only read outside kb', (t) => {
    const root = makeGitRepo(t, {
      'corpus/ALPHA.json': '{}',
      'corpus/OUTSIDER.json': '{}',
      'packages/kb/hot.ts': "export const A = 'corpus/ALPHA.json';\n",
      'apps/worker/loader.ts': "export const B = 'corpus/OUTSIDER.json';\n",
    });
    assert.deepEqual(unreadCorpus(root), []);
  });

  test('flags a corpus file named only in comments or test files under priority paths', (t) => {
    const root = makeGitRepo(t, {
      'corpus/COMMENTED.json': '{}',
      'packages/kb/hot.ts': [
        '// reads corpus/COMMENTED.json',
        '/* COMMENTED.json */',
        "const rx = /'/; // 'corpus/COMMENTED.json'",
        'export const ok = 1;',
      ].join('\n'),
      'packages/kb/hot.test.ts': "export const T = 'corpus/COMMENTED.json';\n",
    });
    const findings = unreadCorpus(root);
    assert.deepEqual(findings.map((f) => [f.code, f.file]), [['unread-corpus', 'corpus/COMMENTED.json']]);
  });

  test('skips git-tracked source files deleted from disk without throwing', (t) => {
    const root = makeGitRepo(t, {
      'corpus/MISSING_READER.json': '{}',
      'packages/kb/deleted.ts': "export const F = 'corpus/MISSING_READER.json';\n",
      'apps/other.ts': 'export const ok = 2;\n',
    });
    rmSync(join(root, 'packages/kb/deleted.ts'));
    const findings = unreadCorpus(root);
    assert.deepEqual(findings.map((f) => [f.code, f.file]), [['unread-corpus', 'corpus/MISSING_READER.json']]);
  });
});
