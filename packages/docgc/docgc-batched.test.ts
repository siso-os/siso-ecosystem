import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { batchAddedOn, lifecycle } from './checks.ts';
import { growth } from './growth.ts';
import { ungradedNumbers } from './numbers.ts';
import { markdownFiles } from './scope.ts';

const SELF_NUMBERS_BIN = join(import.meta.dirname, '..', '..', 'bin', 'siso-unsourced-numbers.ts');
const GIT = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null'];
const tmp = mkdtempSync(join(tmpdir(), 'docgc-unit-'));
after(() => rmSync(tmp, { recursive: true, force: true }));

function put(root: string, files: Readonly<Record<string, string>>): void {
  for (const [p, body] of Object.entries(files)) {
    mkdirSync(dirname(join(root, p)), { recursive: true });
    writeFileSync(join(root, p), body);
  }
}

function git(root: string, args: readonly string[], date?: string): void {
  const r = spawnSync('git', [...GIT, ...args], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, ...(date ? { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } : {}) },
  });
  assert.equal(r.status, 0, r.stderr);
}

describe('ungradedNumbers in-process fast-path', () => {
  it('matches bin/siso-unsourced-numbers.ts subprocess output on links, grades, code spans and retired claims', () => {
    const root = mkdtempSync(join(tmp, 'numbers-'));
    const retired = {
      schema: 'siso.retired-claims.v1',
      claims: [{ id: 'R01-FAKE', pattern: 'magic-slow-claim', reason: 'falsified in unit test' }],
    };
    const body = [
      '# Plan',
      'Ungraded 10x claim here.',
      'Bound <5 ms without grade.',
      'Percent 99% without grade.',
      'Graded 20x claim [MEASURED: bench.json].',
      'Next-line graded 1.5x claim',
      '[PRIMARY: README.md:1]',
      'Empty grade 3x [MEASURED: ].',
      'Link [spec](https://example.invalid/pull/20x) and ![chart](./figures/30x.svg).',
      '[ref]: https://example.invalid/40x "50x title"',
      'Autolink <https://example.invalid/60x> and bare https://example.invalid/70x.',
      'Inline `80x` and <!-- 90x --> comment.',
      '```',
      '100x in fence',
      '```',
      'This repeats magic-slow-claim in prose.',
      '',
    ].join('\n');
    put(root, {
      'corpus/RETIRED-CLAIMS.json': `${JSON.stringify(retired)}\n`,
      'notes/a.md': body,
      'notes/clean.md': '# Clean\nAll good here.\n',
    });
    const files = ['notes/a.md', 'notes/clean.md'];
    const inProc = ungradedNumbers(root, files, SELF_NUMBERS_BIN);
    assert.ok('findings' in inProc, 'expected findings');

    const sub = spawnSync(
      process.execPath,
      [SELF_NUMBERS_BIN, '--check', '--retired', join(root, 'corpus', 'RETIRED-CLAIMS.json'), ...files],
      { cwd: root, encoding: 'utf8' },
    );
    assert.equal(sub.status, 1, sub.stderr);
    const expected = sub.stderr
      .split('\n')
      .map((l) => /^(.+?):(\d+): (.+)$/.exec(l))
      .filter((m): m is RegExpExecArray => m !== null && files.includes(m[1] ?? ''))
      .map((m) => ({ file: m[1] ?? '', line: Number(m[2]), message: m[3] ?? '' }));
    assert.deepEqual(
      inProc.findings.map((f) => ({ file: f.file, line: f.line, message: f.message })),
      expected,
    );
    assert.ok(inProc.findings.every((f) => f.code === 'ungraded-number'));
    assert.ok(!inProc.findings.some((f) => /20x|30x|40x|50x|60x|70x|80x|90x|100x/.test(f.message)));
  });

  it('keeps the subprocess path for external/custom --numbers-tool scripts', () => {
    const root = mkdtempSync(join(tmp, 'custom-tool-'));
    const tool = join(root, 'custom-numbers.mjs');
    put(root, {
      'notes/a.md': '# Clean\nNo numbers.\n',
      'custom-numbers.mjs': "process.stderr.write('notes/a.md:1: custom-tool-hit\\n'); process.exit(1);\n",
    });
    const res = ungradedNumbers(root, ['notes/a.md'], tool);
    assert.ok('findings' in res);
    assert.deepEqual(
      res.findings.map((f) => ({ code: f.code, file: f.file, line: f.line, message: f.message })),
      [{ code: 'ungraded-number', file: 'notes/a.md', line: 1, message: 'custom-tool-hit' }],
    );
  });

  it('reports an error when corpus/RETIRED-CLAIMS.json is malformed', () => {
    const root = mkdtempSync(join(tmp, 'bad-retired-'));
    put(root, {
      'corpus/RETIRED-CLAIMS.json': '{"claims": "not-an-array"}\n',
      'notes/a.md': '# Note\n',
    });
    const res = ungradedNumbers(root, ['notes/a.md'], SELF_NUMBERS_BIN);
    assert.ok('error' in res);
    assert.match(res.error, /numbers tool exited 2/);
  });
});

describe('batchAddedOn and lifecycle parity', () => {
  it('matches unbatched lifecycle across re-adds, merges, timezone rollovers, special names and untracked files', () => {
    const root = mkdtempSync(join(tmp, 'batch-log-'));
    const open = (created: string): string => `---\ncreated: ${created}\nowner: lane:test\nstatus: open\n---\n# Note\n`;
    git(root, ['init', '-q']);
    put(root, {
      'notes/readded.md': open('2026-01-01'),
      'notes/space name.md': open('2026-01-01'),
      'notes/with"quote.md': open('2026-01-01'),
      'notes/tz.md': open('2026-01-01'),
    });
    git(root, ['add', '-A']);
    git(root, ['commit', '-q', '-m', 'c1'], '2026-01-01T23:30:00-05:00');

    git(root, ['checkout', '-q', '-b', 'side']);
    put(root, { 'notes/branch.md': open('2026-01-05') });
    git(root, ['add', '-A']);
    git(root, ['commit', '-q', '-m', 'c2'], '2026-01-05T12:00:00Z');

    git(root, ['checkout', '-q', 'HEAD~1']);
    put(root, { 'notes/main.md': open('2026-01-06') });
    git(root, ['add', '-A']);
    git(root, ['commit', '-q', '-m', 'c3'], '2026-01-06T12:00:00Z');
    git(root, ['merge', '-q', '--no-ff', '-m', 'merge', 'side'], '2026-01-10T12:00:00Z');

    rmSync(join(root, 'notes/readded.md'));
    git(root, ['add', '-A']);
    git(root, ['commit', '-q', '-m', 'rm'], '2026-01-15T12:00:00Z');
    put(root, { 'notes/readded.md': open('2026-02-01'), 'notes/untracked.md': open('2026-02-01') });
    git(root, ['add', 'notes/readded.md']);
    git(root, ['commit', '-q', '-m', 'readd'], '2026-01-20T12:00:00Z');

    const files = ['notes/readded.md', 'notes/space name.md', 'notes/with"quote.md', 'notes/tz.md', 'notes/branch.md', 'notes/main.md', 'notes/untracked.md'];
    const map = batchAddedOn(root, files);
    assert.equal(map.get('notes/readded.md'), '2026-01-02');
    assert.equal(map.get('notes/tz.md'), '2026-01-02');
    assert.equal(map.get('notes/space name.md'), '2026-01-02');
    assert.equal(map.get('notes/with"quote.md'), '2026-01-02');
    assert.equal(map.get('notes/branch.md'), '2026-01-05');
    assert.equal(map.get('notes/main.md'), '2026-01-06');
    assert.equal(map.get('notes/untracked.md'), null);
    assert.equal(batchAddedOn(root, []).size, 0);

    for (const f of files) {
      assert.deepEqual(
        lifecycle(root, f, '2026-02-05', 14, map),
        lifecycle(root, f, '2026-02-05', 14),
        `mismatch for ${f}`,
      );
    }

    // Explicit null in addedDates must not trigger a fallback git lookup.
    const forcedNull = new Map<string, string | null>([['notes/readded.md', null]]);
    assert.deepEqual(lifecycle(root, 'notes/readded.md', '2026-02-05', 14, forcedNull), []);
  });
});

describe('growth markdown-only tree sizing', () => {
  it('measures root and nested markdown blobs, deduplicates OIDs, ignores non-markdown and dir.md/', () => {
    const root = mkdtempSync(join(tmp, 'growth-'));
    git(root, ['init', '-q']);
    put(root, {
      'README.md': '1234567890',
      'docs/a/b/deep.md': '1234567890',
      'notes/space name.md': '12345',
      'dir.md/ignored.txt': 'xxxxxxxxxxxxxxxxxxxx',
      'src/app.ts': 'export const n = 1;\n',
    });
    git(root, ['add', '-A']);
    git(root, ['commit', '-q', '-m', 'then'], '2026-01-01T12:00:00Z');

    put(root, { 'README.md': '12345678901234567890' });
    git(root, ['add', '-A']);
    git(root, ['commit', '-q', '-m', 'now'], '2026-02-15T12:00:00Z');

    const res = growth(root, '2026-02-15', ['README.md', 'docs/a/b/deep.md', 'notes/space name.md'], (f) => f.endsWith('.md'));
    assert.ok(!('error' in res), 'error' in res ? res.error : '');
    assert.equal(res.bytesThen, 25);
    assert.equal(res.bytesNow, 35);
    assert.equal(res.finding?.code, 'growth');
    assert.equal(res.finding?.file, 'README.md');

    const empty = growth(root, '2026-02-15', ['README.md'], () => false);
    assert.ok(!('error' in empty));
    assert.equal(empty.bytesThen, 0);
    assert.match(empty.warning ?? '', /no markdown in scope/);
  });
});

describe('markdownFiles single-accumulator walk', () => {
  it('returns sorted paths, skips ignored directories, keeps _data/scratch and respects dir argument', () => {
    const root = mkdtempSync(join(tmp, 'scope-'));
    put(root, {
      'z.md': '# z\n',
      'a.md': '# a\n',
      'docs/sub/b.md': '# b\n',
      'docs/a.md': '# a\n',
      'docs/skip.txt': 'no\n',
      '_data/scratch/keep.md': '# keep\n',
      'scratch/drop.md': '# drop\n',
      'fixtures/drop.md': '# drop\n',
      'node_modules/drop.md': '# drop\n',
      '.out/drop.md': '# drop\n',
    });
    assert.deepEqual(markdownFiles(root), ['_data/scratch/keep.md', 'a.md', 'docs/a.md', 'docs/sub/b.md', 'z.md']);
    assert.deepEqual(markdownFiles(root, 'docs'), ['docs/a.md', 'docs/sub/b.md']);
  });
});
