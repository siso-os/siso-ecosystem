// The CLI end to end on the clean fixture: byte-identical JSON across runs, --out equals --json, --min-score exit
// codes, the HTML report, the scorecard, and argument errors.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, describe, test } from 'node:test';
import { cleanFiles, removeRepo, writeRepo } from '../fixtures/repo.ts';
import { parseArgs } from './siso-grade.ts';

const BIN = fileURLToPath(new URL('./siso-grade.ts', import.meta.url));
const repo = writeRepo(cleanFiles());
const out = mkdtempSync(join(tmpdir(), 'grade100-out-'));
after(() => {
  removeRepo(repo);
  rmSync(out, { recursive: true, force: true });
});

function run(...args: readonly string[]): { readonly status: number | null; readonly stdout: string; readonly stderr: string } {
  const r = spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8', timeout: 60_000 });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

describe('siso-grade CLI', () => {
  test('--json is byte-identical across runs, keys sorted, and --out writes the same bytes', () => {
    const file = join(out, 'GRADE-100-REPORT.json');
    const a = run('--repo', repo, '--json', '--out', file);
    const b = run('--repo', repo, '--json');
    assert.equal(a.status, 0, a.stderr);
    assert.equal(a.stdout, b.stdout);
    assert.equal(readFileSync(file, 'utf8'), a.stdout);
    const parsed: unknown = JSON.parse(a.stdout);
    assert.ok(typeof parsed === 'object' && parsed !== null);
    assert.deepEqual(Object.keys(parsed), Object.keys(parsed).toSorted());
    assert.match(a.stdout, /"schema": "siso\.grade-100\/1"/);
    assert.match(a.stdout, /"overall": 100,/);
    assert.equal((a.stdout.match(/"id": "L\d\.\d{2}"/g) ?? []).length, 100);
  });

  test('--min-score passes at or under the score and exits 1 above it', () => {
    assert.equal(run('--repo', repo, '--min-score', '95').status, 0);
    const r = run('--repo', repo, '--min-score', '100.5');
    assert.equal(r.status, 1);
    assert.match(r.stderr, /below --min-score 100\.5/);
  });

  test('the scorecard shows the score, all 7 layers and the fixes section; --verbose lists all 100 signals', () => {
    const r = run('--repo', repo, '--verbose');
    assert.match(r.stdout, /overall 100\.00 \/ 100 {3}grade A\+/);
    for (let l = 1; l <= 7; l += 1) assert.match(r.stdout, new RegExp(`\\n {4}L${l} `));
    assert.match(r.stdout, /TOP 10 FIXES/);
    assert.equal((r.stdout.match(/ L\d\.\d{2} /g) ?? []).length, 100);
  });

  test('--html writes one self-contained dark report with a radar and a bar per signal', () => {
    const file = join(out, 'grade.html');
    assert.equal(run('--repo', repo, '--html', file).status, 0);
    const html = readFileSync(file, 'utf8');
    assert.match(html, /^<!doctype html>/);
    assert.match(html, /<svg [^>]*aria-label="layer radar"/);
    assert.match(html, /background:#0d1117/);
    assert.equal((html.match(/<div class="sig/g) ?? []).length, 100);
    assert.doesNotMatch(html, /<script|https?:\/\//);
  });

  test('bad arguments exit 2 with usage', () => {
    const r = run('--bogus');
    assert.equal(r.status, 2);
    assert.match(r.stderr, /unknown option --bogus\nusage:/);
    assert.equal(parseArgs(['--min-score', 'ten']), '--min-score needs a number');
    assert.equal(parseArgs(['--repo']), '--repo needs a value');
    assert.equal(parseArgs(['/some/bare/path']), 'unexpected positional argument /some/bare/path (pass --repo DIR)');
    const bare = run(repo);
    assert.equal(bare.status, 2);
    assert.match(bare.stderr, /unexpected positional argument/);
    assert.deepEqual(parseArgs(['--repo', 'x', '--json']), {
      repo: 'x', json: true, out: null, html: null, minScore: null, verbose: false, agent: false, only: null, top: 5,
    });
  });
});
