// siso-doc-gc, proved on throwaway git repos (the run on bedrock itself is siso-doc-gc.repo.test.ts) that carry bedrock's own DOC-GC-POLICY.json: a clean fixture exits 0, and each planted fault (expired,
// fake-distill, ungraded '100x', over-cap AGENTS.md, orphan, growth) exits 1 with exactly its code, `file:line` and a
// `fix:` line. The baseline tolerates today's debt, fails anything new, fails a paid entry left behind, and refuses to grow.
import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  applyBaseline, classifier, globRx, markdownFiles, parseFrontmatter, parsePolicy, readJson, render, runDocGc,
} from '../packages/knowledge/docgc/index.ts';
import type { Finding } from '../packages/knowledge/docgc/index.ts';
import { fastCloneSync } from '../packages/truth/index.ts';

const here = join(import.meta.dirname, '..');
const BEDROCK = here; // this repo: the tests run against the tree they sit in
const CLI = join(here, 'bin', 'siso-doc-gc.ts');
const NUMBERS = join(BEDROCK, 'bin', 'siso-unsourced-numbers.ts');
const POLICY = readFileSync(join(BEDROCK, 'DOC-GC-POLICY.json'), 'utf8');
const NOW = '2026-12-09';
const tmp = mkdtempSync(join(tmpdir(), 'speed-kb-docgc-'));
after(() => rmSync(tmp, { recursive: true, force: true }));

type Files = Readonly<Record<string, string | null>>;
interface Commit { readonly date: string; readonly message: string; readonly files: Files }
const GIT = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null'];

function git(root: string, args: readonly string[], date?: string): void {
  const r = spawnSync('git', [...GIT, ...args], { cwd: root, encoding: 'utf8', env: { ...process.env, ...(date ? { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } : {}) } });
  assert.equal(r.status, 0, r.stderr);
}
function put(root: string, files: Files): void {
  for (const [p, body] of Object.entries(files)) {
    if (body === null) rmSync(join(root, p), { force: true });
    else {
      mkdirSync(dirname(join(root, p)), { recursive: true });
      writeFileSync(join(root, p), body);
    }
  }
}
/** A git repo built from dated commits, then `working` written on top (uncommitted). */
function repo(commits: readonly Commit[], working: Files = {}): string {
  const root = mkdtempSync(join(tmp, 'repo-'));
  git(root, ['init', '-q']);
  for (const c of commits) {
    put(root, c.files);
    git(root, ['add', '-A']);
    git(root, ['commit', '-q', '--allow-empty', '-m', c.message], c.date);
  }
  put(root, working);
  return root;
}

const doc = (fm: Readonly<Record<string, string | readonly string[]>>, body = '# Note\nA plain note.\n'): string =>
  `---\n${Object.entries(fm).map(([k, v]) => (typeof v === 'string' ? `${k}: ${v}` : `${k}:\n${v.map((x) => `  - ${x}`).join('\n')}`)).join('\n')}\n---\n${body}`;
const capped = (n: number): string => `${['# Agents', ...Array.from({ length: n - 1 }, (_, i) => `- rule ${i + 1}`)].join('\n')}\n`;
const open = (created: string, body?: string): string => doc({ created, owner: 'lane:docgc', status: 'open' }, body);
const distilled = (...refs: readonly string[]): string => doc({ created: '2026-12-02', owner: 'lane:docgc', status: 'distilled', distill_to: refs });

const CLEAN: Files = {
  'DOC-GC-POLICY.json': POLICY,
  'AGENTS.md': capped(80),
  'docs/adr/0001-one-door.md': capped(10),
  'ASSUMPTIONS.json': `${JSON.stringify({ rows: [{ id: 'A99', claim: 'cold time is bounded by the slowest file' }, { id: 'A98', claim: 'warm runs serve every green' }] }, null, 2)}\n`,
  'notes/fresh.md': open('2026-12-05'),
  'notes/done.md': distilled('ASSUMPTIONS.json#A99'),
  'research/graded.md': open('2026-12-08', '# Bench\nThe warm run is 65.9x faster than cold [MEASURED: .out/test-cache/memory.json].\n'),
  'skills/x/SKILL.md': '# A skill: out of scope, held by siso-cache-lint\n',
  'fixtures/notes/stray.md': '# fixtures never count\n',
};
const SEED: Commit = { date: '2026-12-02T12:00:00Z', message: 'seed: distill notes/done.md into ASSUMPTIONS.json#A99', files: CLEAN };
let seedBase: string | null = null;
const seeded = (working: Files = {}): string => {
  if (seedBase === null) seedBase = repo([SEED]);
  const root = mkdtempSync(join(tmp, 'repo-'));
  fastCloneSync(seedBase, root);
  put(root, working);
  return root;
};

interface Ran { readonly code: number | null; readonly out: string; readonly err: string; readonly codes: readonly string[] }
function gc(root: string, ...args: readonly string[]): Ran {
  const needsCli = args.includes('--bogus') || (args.includes('--baseline') && args.includes('--write-baseline'));
  if (needsCli) {
    const r = spawnSync(process.execPath, [CLI, '--repo', root, '--now', NOW, ...args], { encoding: 'utf8' });
    return { code: r.status, out: r.stdout, err: r.stderr, codes: [...r.stderr.matchAll(/^\S+:\d+: \[([\w-]+)\]/gm)].map((m) => m[1] ?? '') };
  }
  const flagOf = (k: string): string | null => { const i = args.lastIndexOf(k); return i >= 0 ? (args[i + 1] ?? null) : null; };
  const r = runDocGc({
    repo: root,
    policy: join(root, 'DOC-GC-POLICY.json'),
    now: flagOf('--now') ?? NOW,
    numbersTool: flagOf('--numbers-tool'),
    baseline: flagOf('--baseline'),
    writeBaseline: flagOf('--write-baseline'),
  });
  const { out, err } = render(r);
  return { code: r.exit, out, err, codes: [...err.matchAll(/^\S+:\d+: \[([\w-]+)\]/gm)].map((m) => m[1] ?? '') };
}
const withTool = (root: string, ...args: readonly string[]): Ran => gc(root, '--numbers-tool', NUMBERS, ...args);
/** One planted fault in an otherwise clean repo: exit 1, exactly that code, at that file:line, with a fix line. */
function bites(r: Ran, code: string, at: string, message: RegExp): void {
  assert.equal(r.code, 1, r.err);
  assert.deepEqual(r.codes, [code], r.err);
  const lines = r.err.split('\n');
  const i = lines.findIndex((l) => l.startsWith(`${at}: [${code}] `));
  assert.ok(i >= 0, `${at}: [${code}] not in:\n${r.err}`);
  assert.match(lines[i] ?? '', message);
  assert.match(lines[i + 1] ?? '', /^ {2}fix: \S/);
}

describe('siso-doc-gc: each check bites on its planted fault', { concurrency: true }, () => {
  it('a clean repo exits 0: graded numbers, a real distillation, an 80-line root AGENTS.md, out-of-scope SKILL.md and fixtures', () => {
    const r = withTool(seeded());
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /ok, 3 inbox doc\(s\), 2 permanent doc\(s\), no finding/);
    assert.match(r.err, /^warn: growth: no commit on or before 2026-11-09, nothing to compare$/m);
  });

  it('expired: open 19 days against the 14-day TTL exits 1 at the created line; 14 days old passes', () => {
    bites(withTool(seeded({ 'notes/old.md': open('2026-11-20') })), 'expired', 'notes/old.md:2', /open for 19 days \(TTL 14\), created 2026-11-20$/);
    assert.equal(withTool(seeded({ 'notes/edge.md': open('2026-11-25') })).code, 0);
  });

  it('expired: rewriting created: cannot reset the clock, the commit that added the file counts', () => {
    const backdated: Commit = { date: '2026-11-20T12:00:00Z', message: 'add notes/late.md', files: { 'notes/late.md': open('2026-11-20') } };
    const root = repo([backdated, { ...SEED, files: { ...CLEAN, 'notes/late.md': open('2026-12-08') } }]);
    bites(withTool(root), 'expired', 'notes/late.md:2', /open for 19 days \(TTL 14\), first committed 2026-11-20 \(frontmatter says 2026-12-08\)$/);
  });

  it('fake-distill: an id that is not in the target exits 1 at the distill_to line', () => {
    bites(withTool(seeded({ 'notes/fake.md': distilled('ASSUMPTIONS.json#A404') })), 'fake-distill', 'notes/fake.md:5', /id "A404" is not in ASSUMPTIONS\.json$/);
  });

  it('fake-distill: a target that does not exist, or is not tracked, exits 1', () => {
    bites(withTool(seeded({ 'notes/fake.md': distilled('corpus/SOURCES.json#S1') })), 'fake-distill', 'notes/fake.md:5', /corpus\/SOURCES\.json does not exist$/);
    const untracked = { 'notes/fake.md': distilled('radar/candidates.json#R1'), 'radar/candidates.json': '{"rows":[{"id":"R1"}]}\n' };
    bites(withTool(seeded(untracked)), 'fake-distill', 'notes/fake.md:5', /radar\/candidates\.json is not tracked, so no commit names this doc$/);
  });

  it('fake-distill: a real id whose commit names another doc exits 1', () => {
    const root = repo([SEED, { date: '2026-12-03T12:00:00Z', message: 'add notes/claims.md', files: { 'notes/claims.md': distilled('ASSUMPTIONS.json#A98') } }]);
    bites(withTool(root), 'fake-distill', 'notes/claims.md:5', /the commit that added it \([0-9a-f]{12}\) does not name notes\/claims\.md$/);
  });

  it('ungraded-number: a plan line claiming 100x with no grade exits 1 at that line', () => {
    const r = withTool(seeded({ 'research/plan.md': open('2026-12-08', '# Plan\nThis makes the test loop 100x faster.\n') }));
    bites(r, 'ungraded-number', 'research/plan.md:7', /100x/);
  });

  it('over-cap: a 101-line AGENTS.md exits 1 at line 101; a nested AGENTS.md is held to 60', () => {
    bites(withTool(seeded({ 'AGENTS.md': capped(101) })), 'over-cap', 'AGENTS.md:101', /101 lines over the 100-line cap \(AGENTS\.md\)$/);
    bites(withTool(seeded({ 'apps/x/AGENTS.md': capped(61) })), 'over-cap', 'apps/x/AGENTS.md:61', /61 lines over the 60-line cap \(\*\*\/AGENTS\.md\)$/);
  });

  it('orphan: an inbox doc with no frontmatter, a bad status or a future created date exits 1', () => {
    bites(withTool(seeded({ 'notes/stray.md': '# A stray note\n' })), 'orphan', 'notes/stray.md:1', /no frontmatter and not in permanentAllowlist$/);
    bites(withTool(seeded({ 'inbox/x.md': doc({ created: '2026-12-08', owner: 'lane:docgc', status: 'draft' }) })), 'orphan', 'inbox/x.md:4', /status "draft" is not open\|distilled\|retired$/);
    bites(withTool(seeded({ 'notes/later.md': open('2099-01-01') })), 'orphan', 'notes/later.md:2', /created 2099-01-01 is after --now 2026-12-09$/);
  });

  it('unread-corpus (P12): a corpus file no non-test source names exits 1; a test-only reader does not count; a named reader clears it', () => {
    const corpus = { 'corpus/NEW-RESEARCH.json': '{"items":[]}\n' };
    bites(withTool(seeded(corpus)), 'unread-corpus', 'corpus/NEW-RESEARCH.json:1', /no non-test \.ts file names corpus\/NEW-RESEARCH\.json in code \(a comment is not a reader\): nothing reads it$/);
    bites(withTool(seeded({ ...corpus, 'src/x.test.ts': "readFileSync('corpus/NEW-RESEARCH.json')\n" })), 'unread-corpus', 'corpus/NEW-RESEARCH.json:1', /nothing reads it$/);
    assert.equal(withTool(seeded({ ...corpus, 'src/reader.ts': "export const FILE = 'corpus/NEW-RESEARCH.json'\n" })).code, 0);
  });

  it('unread-corpus (V14): a comment that names the file is not a reader; a list entry or template text is', () => {
    const corpus = { 'corpus/NEW-RESEARCH.json': '{"items":[]}\n' };
    const comments = '// reads corpus/NEW-RESEARCH.json\n/* NEW-RESEARCH.json */\nexport const n = 1\n';
    bites(withTool(seeded({ ...corpus, 'src/reader.ts': comments })), 'unread-corpus', 'corpus/NEW-RESEARCH.json:1', /a comment is not a reader/);
    const tricky = "const re = /'/ // corpus/NEW-RESEARCH.json\nexport const s = '// not a comment'\n";
    bites(withTool(seeded({ ...corpus, 'src/reader.ts': tricky })), 'unread-corpus', 'corpus/NEW-RESEARCH.json:1', /a comment is not a reader/);
    assert.equal(withTool(seeded({ ...corpus, 'src/reader.ts': "export const FILES = ['A.json', 'NEW-RESEARCH.json'] as const\n" })).code, 0);
    assert.equal(withTool(seeded({ ...corpus, 'src/reader.ts': 'export const at = (d: string) => `${d}/corpus/NEW-RESEARCH.json`\n' })).code, 0);
  });

  it('growth: markdown in scope up 51% in 30 days exits 1 on the file that grew most; 7.7% only warns', () => {
    const then: Commit = { date: '2026-11-01T12:00:00Z', message: 'then', files: { 'DOC-GC-POLICY.json': POLICY, 'AGENTS.md': capped(40) } };
    const grew = (n: number): string => repo([then, { date: '2026-12-05T12:00:00Z', message: 'grow', files: { 'AGENTS.md': capped(n) } }]);
    bites(gc(grew(60)), 'growth', 'AGENTS.md:1', /grew 51\.3% in 30 days \(390 -> 590 bytes since [0-9a-f]{12}\); this file grew most \(\+200 bytes\)$/);
    const warn = gc(grew(43));
    assert.equal(warn.code, 0, warn.err);
    assert.match(warn.err, /^warn: growth: markdown in scope grew 7\.7% in 30 days .* \(warn at 5%\)$/m);
  });
});

describe('siso-doc-gc: the baseline only shrinks', () => {
  it('tolerates baselined debt, fails a new finding, refuses to grow, fails a stale entry, then shrinks', () => {
    const root = seeded({ 'notes/old.md': open('2026-11-20') });
    const base = join(root, 'doc-gc.baseline.json');
    const wrote = withTool(root, '--write-baseline', base);
    assert.equal(wrote.code, 0, wrote.err);
    assert.deepEqual(readJson(base), { schema: 'siso.doc-gc-baseline.v1', entries: ['expired notes/old.md'] });
    const kept = withTool(root, '--baseline', base);
    assert.equal(kept.code, 0, kept.err);
    assert.match(kept.out, /no finding \(1 baselined\)/);

    put(root, { 'notes/stray.md': '# new debt\n' });
    bites(withTool(root, '--baseline', base), 'orphan', 'notes/stray.md:1', /no frontmatter/);
    const text = readFileSync(base, 'utf8');
    const grow = withTool(root, '--write-baseline', base);
    assert.equal(grow.code, 1, grow.err);
    assert.match(grow.err, /refusing to grow .*doc-gc\.baseline\.json by orphan notes\/stray\.md/);
    assert.equal(readFileSync(base, 'utf8'), text, 'a refused rewrite leaves the baseline as it was');

    put(root, { 'notes/stray.md': null, 'notes/old.md': null });
    bites(withTool(root, '--baseline', base), 'stale-baseline', `${base}:4`, /"expired notes\/old\.md" matches no finding$/);
    assert.equal(withTool(root, '--write-baseline', base).code, 0);
    assert.deepEqual(readJson(base), { schema: 'siso.doc-gc-baseline.v1', entries: [] });
    assert.equal(withTool(root, '--baseline', base).code, 0);
  });

  it('counts each debt: two entries for one key tolerate two findings, not three', () => {
    const f = (file: string): Finding => ({ code: 'orphan', file, line: 1, message: '', fix: '' });
    const r = applyBaseline([f('a.md'), f('a.md'), f('a.md'), f('b.md')], ['orphan a.md', 'orphan a.md', 'expired c.md']);
    assert.deepEqual({ fresh: r.fresh.map((x) => x.file), tolerated: r.tolerated.length, stale: r.stale }, { fresh: ['a.md', 'b.md'], tolerated: 2, stale: ['expired c.md'] });
  });
});

describe('siso-doc-gc never reports what it cannot judge as 0', { concurrency: true }, () => {
  it('exit 2: no policy, a malformed policy, not a git work tree, a bad --now, a missing baseline, no numbers tool, bad usage', () => {
    const plain = mkdtempSync(join(tmp, 'plain-'));
    writeFileSync(join(plain, 'DOC-GC-POLICY.json'), POLICY);
    const cases: readonly [string, Ran, RegExp][] = [
      ['no policy', gc(repo([{ ...SEED, files: { ...CLEAN, 'DOC-GC-POLICY.json': null } }])), /policy .* is missing/],
      ['malformed policy', gc(seeded({ 'DOC-GC-POLICY.json': '{"scope":{}}' })), /policy .* is missing or lacks/],
      ['not a git work tree', gc(plain), /is not a git work tree/],
      ['bad --now', gc(seeded(), '--now', '2026-13-45'), /--now 2026-13-45 is not YYYY-MM-DD/],
      ['missing baseline', withTool(seeded(), '--baseline', join(tmp, 'nope.json')), /baseline .*nope\.json does not exist/],
      ['no numbers tool', gc(seeded(), '--numbers-tool', join(tmp, 'nope.ts')), /numbers tool .*nope\.ts does not/],
      ['both baselines', gc(seeded(), '--baseline', 'a', '--write-baseline', 'b'), /exclusive/],
      ['unknown flag', gc(seeded(), '--bogus'), /Unknown option '--bogus'/],
    ];
    for (const [name, r, why] of cases) {
      assert.equal(r.code, 2, `${name}: ${r.err}`);
      assert.match(r.err, why, name);
    }
  });
});

describe('siso-doc-gc scope and frontmatter', () => {
  it('reads scalar, inline-list and block-list fields with their lines', () => {
    const fm = parseFrontmatter('---\ncreated: "2026-12-01"\ntags: [a, b]\ndistill_to:\n  - X.json#1\n  - Y.md\nowner: lane\n---\nbody\n');
    assert.deepEqual([...(fm ?? new Map())].map(([k, v]) => [k, v.value, v.line]), [['created', '2026-12-01', 2], ['tags', ['a', 'b'], 3], ['distill_to', ['X.json#1', 'Y.md'], 4], ['owner', 'lane', 7]]);
    assert.equal(parseFrontmatter('# no frontmatter\n'), null);
    assert.equal(parseFrontmatter('---\nnever: closed\n'), null);
  });

  it('globs: ** spans directories or none, * stays in a segment; the first allowlist match decides the cap', () => {
    assert.ok(globRx('**/AGENTS.md').test('AGENTS.md') && globRx('**/AGENTS.md').test('a/b/AGENTS.md'));
    assert.ok(!globRx('docs/adr/*.md').test('docs/adr/old/x.md') && globRx('notes/**/*.md').test('notes/x.md'));
    const policy = parsePolicy(readJson(join(BEDROCK, 'DOC-GC-POLICY.json')));
    assert.ok(policy);
    const kindOf = classifier(policy);
    assert.deepEqual(kindOf('AGENTS.md'), { kind: 'permanent', allow: { glob: 'AGENTS.md', maxLines: 100 } });
    assert.deepEqual(kindOf('notes/sub/AGENTS.md'), { kind: 'permanent', allow: { glob: '**/AGENTS.md', maxLines: 60 } });
    assert.deepEqual(kindOf('research/x.md'), { kind: 'inbox' });
    assert.equal(kindOf('packages/x/fixtures/notes/y.md'), null);
    assert.equal(kindOf('notes/x.json'), null);
    assert.equal(kindOf('scratch/run/AGENTS.md'), null);
    assert.deepEqual(kindOf('_data/scratch/note.md'), { kind: 'inbox' });
  });

  it('the walk never enters the root scratch/ (temp repos come and go there mid-walk); a nested _data/scratch is walked', () => {
    const root = mkdtempSync(join(tmp, 'walk-'));
    put(root, { 'scratch/flywheel-x/AGENTS.md': '# a test temp repo\n', '_data/scratch/note.md': '# kept\n', 'docs/adr/0001-a.md': '# kept\n' });
    assert.deepEqual(markdownFiles(root), ['_data/scratch/note.md', 'docs/adr/0001-a.md']);
  });
});
