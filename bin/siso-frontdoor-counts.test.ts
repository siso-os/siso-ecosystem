import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  checkFrontdoor,
  collectFrontdoorCounts,
  END_MARKER,
  findBrokenRelativeLinks,
  main,
  renderCountsBlock,
  replaceCountsBlock,
  START_MARKER,
  writeFrontdoor,
} from './siso-frontdoor-counts.ts';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = join(REPO_ROOT, 'bin', 'siso-frontdoor-counts.ts');

function makeFixtureRepo(t: { after: (fn: () => void) => void }, readmeBody?: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'siso-frontdoor-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dirs = [
    'packages/alpha',
    'packages/beta',
    'packages/formal/money-core',
    'packages/formal/lease-core',
    'packages/gates/gates',
    'bin',
    'corpus/strata',
    'docs',
  ];
  for (const d of dirs) mkdirSync(join(dir, d), { recursive: true });
  writeFileSync(join(dir, 'package.json'), `${JSON.stringify({ name: 'fixture', version: '1.2.3' }, null, 2)}\n`);
  writeFileSync(join(dir, 'bin', 'tool-a.ts'), 'export {};\n');
  writeFileSync(join(dir, 'bin', 'tool-b.ts'), 'export {};\n');
  writeFileSync(join(dir, 'bin', 'tool-a.test.ts'), 'export {};\n');
  writeFileSync(join(dir, 'packages', 'formal', 'catalog.ts'), 'export {};\n');
  writeFileSync(join(dir, 'packages', 'gates', 'gates', 'g1.ts'), 'export {};\n');
  writeFileSync(join(dir, 'packages', 'gates', 'gates', 'g1.test.ts'), 'export {};\n');
  writeFileSync(join(dir, 'SCARS.json'), JSON.stringify({ scars: [{ id: 'S1' }, { id: 'S2' }] }));
  writeFileSync(join(dir, 'rules.json'), JSON.stringify({ rules: [{ id: 'R1' }] }));
  writeFileSync(join(dir, 'mutants.json'), JSON.stringify({ mutants: [{ id: 'M1' }, { id: 'M2' }, { id: 'M3' }] }));
  writeFileSync(join(dir, 'corpus', 'CANON-PILLARS.json'), JSON.stringify({ pillars: [{ id: 'P1' }, { id: 'P2' }] }));
  writeFileSync(join(dir, 'corpus', 'strata', '01-first.json'), '{}');
  writeFileSync(join(dir, 'corpus', 'strata', '02-second.json'), '{}');
  writeFileSync(join(dir, 'docs', 'guide.md'), '# Guide\n');

  const counts = collectFrontdoorCounts(dir);
  const defaultReadme = [
    '# Fixture Repo',
    '',
    '## Overview',
    '',
    'See [the guide](docs/guide.md) and [Details](#details).',
    '',
    renderCountsBlock(counts),
    '',
    '## Details',
    '',
    'External [link](https://example.com/ok) and inline `[ignored](docs/nope.md)`.',
    '',
  ].join('\n');
  writeFileSync(join(dir, 'README.md'), readmeBody ?? defaultReadme);
  return dir;
}

describe('siso-frontdoor-counts', () => {
  test('real repository README.md passes live counts and relative-link check', () => {
    const res = checkFrontdoor(REPO_ROOT);
    assert.equal(res.countsStale, false, `expected fresh counts block:\n${res.expectedBlock}`);
    assert.deepEqual(res.brokenLinks, []);
    assert.equal(res.ok, true);
    assert.equal(res.counts.packages, readdirSync(new URL('../packages/', import.meta.url), { withFileTypes: true }).filter((e) => e.isDirectory()).length);
    assert.ok(res.counts.cliCommands >= 60);
    assert.ok(res.counts.provedCores >= 15);
    assert.ok(res.counts.gates >= 10);
    assert.ok(res.counts.canonPillars >= 12);
    assert.ok(res.counts.corpusStrata >= 21);
  });

  test('planted stale counts fail --check and --write recovers to green', (t) => {
    const dir = makeFixtureRepo(t);
    const readmePath = join(dir, 'README.md');
    const original = readFileSync(readmePath, 'utf8');
    const stale = original.replace('| [Packages](packages) | 4 |', '| [Packages](packages) | 999 |');
    assert.notEqual(stale, original);
    writeFileSync(readmePath, stale);

    const before = checkFrontdoor(dir);
    assert.equal(before.ok, false);
    assert.equal(before.countsStale, true);
    assert.deepEqual(before.brokenLinks, []);
    assert.equal(main(['--check', '--repo', dir]), 1);

    const written = writeFrontdoor(dir);
    assert.equal(written.changed, true);
    assert.equal(written.counts.version, '1.2.3');
    assert.equal(written.counts.packages, 4);
    assert.equal(written.counts.cliCommands, 2);
    assert.equal(written.counts.provedCores, 2);
    assert.equal(written.counts.gates, 1);

    const after = checkFrontdoor(dir);
    assert.equal(after.ok, true);
    assert.equal(after.countsStale, false);
    assert.equal(main(['--check', '--repo', dir]), 0);

    const secondWrite = writeFrontdoor(dir);
    assert.equal(secondWrite.changed, false);
  });

  test('bumping package.json version does not stale README while structural count drift still fails closed', (t) => {
    const dir = makeFixtureRepo(t);
    const readmeBefore = readFileSync(join(dir, 'README.md'), 'utf8');
    assert.doesNotMatch(readmeBefore, /\bv?1\.2\.3\b/);
    assert.match(readmeBefore, /version in \[package\.json\]\(package\.json\)/);

    // Release version bump must leave frontdoor-counts green without rewriting README.md.
    writeFileSync(join(dir, 'package.json'), `${JSON.stringify({ name: 'fixture', version: '1.2.4' }, null, 2)}\n`);
    const afterBump = checkFrontdoor(dir);
    assert.equal(afterBump.ok, true);
    assert.equal(afterBump.countsStale, false);
    assert.equal(afterBump.counts.version, '1.2.4');
    assert.deepEqual(afterBump.brokenLinks, []);
    assert.equal(main(['--check', '--repo', dir]), 0);
    assert.equal(writeFrontdoor(dir).changed, false);

    // Mutating structural counts on disk must still fail closed with exit 1.
    const mutations: readonly (readonly [string, () => void])[] = [
      ['packages', () => mkdirSync(join(dir, 'packages', 'gamma'), { recursive: true })],
      ['scars', () => writeFileSync(join(dir, 'SCARS.json'), JSON.stringify({ scars: [{ id: 'S1' }, { id: 'S2' }, { id: 'S3' }] }))],
      ['rules', () => writeFileSync(join(dir, 'rules.json'), JSON.stringify({ rules: [{ id: 'R1' }, { id: 'R2' }] }))],
      ['mutants', () => writeFileSync(join(dir, 'mutants.json'), JSON.stringify({ mutants: [{ id: 'M1' }, { id: 'M2' }, { id: 'M3' }, { id: 'M4' }] }))],
    ];
    for (const [label, mutate] of mutations) {
      mutate();
      const stale = checkFrontdoor(dir);
      assert.equal(stale.ok, false, `expected ${label} mutation to fail check`);
      assert.equal(stale.countsStale, true, `expected ${label} mutation to mark countsStale`);
      assert.equal(main(['--check', '--repo', dir]), 1, `expected ${label} mutation to exit 1`);

      const written = writeFrontdoor(dir);
      assert.equal(written.changed, true, `expected --write to refresh ${label} count`);
      assert.equal(main(['--check', '--repo', dir]), 0, `expected --check to pass after refreshing ${label}`);
    }
  });

  test('planted broken relative links, escaping links, and missing anchors fail --check', (t) => {
    const dir = makeFixtureRepo(t);
    const readmePath = join(dir, 'README.md');
    const brokenMd = [
      readFileSync(readmePath, 'utf8'),
      'Broken [missing file](docs/missing.md).',
      'Broken ![missing image](docs/nope.png).',
      'Broken [escape](../outside.md).',
      'Broken [bad anchor](#no-such-heading).',
      '```md',
      'Ignored inside fence: [fake](docs/fenced-missing.md)',
      '```',
      '<!-- Ignored inside comment: [hidden](docs/comment-missing.md) -->',
      '',
    ].join('\n');
    writeFileSync(readmePath, brokenMd);

    const res = checkFrontdoor(dir);
    assert.equal(res.ok, false);
    assert.equal(res.countsStale, false);
    assert.deepEqual(
      res.brokenLinks.map((b) => [b.target, b.reason]),
      [
        ['docs/missing.md', 'target does not exist'],
        ['docs/nope.png', 'target does not exist'],
        ['../outside.md', 'link escapes repository root'],
        ['#no-such-heading', 'missing heading anchor'],
      ],
    );
    assert.equal(main(['--check', '--repo', dir]), 1);
  });

  test('missing or reversed markers fail with exit code 2', (t) => {
    const dir = makeFixtureRepo(t, '# No markers here\n');
    assert.throws(() => checkFrontdoor(dir), /missing/);
    assert.equal(main(['--check', '--repo', dir]), 2);
    assert.equal(main(['--write', '--repo', dir]), 2);

    const reversed = `# Reversed\n${END_MARKER}\n${START_MARKER}\n`;
    assert.throws(() => replaceCountsBlock(reversed, collectFrontdoorCounts(dir)), /appears before/);
  });

  test('relative link scanner handles reference links, HTML attrs, and query/fragment suffixes', (t) => {
    const dir = makeFixtureRepo(t);
    const md = [
      '# Title',
      '[ok-query](docs/guide.md?raw=1#section)',
      '[ref-ok]: docs/guide.md',
      '[ref-bad]: docs/gone.md',
      '<a href="docs/guide.md">ok</a>',
      '<img src="docs/missing.svg" alt="bad">',
      '<a href="https://example.com/ok">ext</a>',
    ].join('\n');
    const broken = findBrokenRelativeLinks(dir, 'README.md', md);
    assert.deepEqual(
      broken.map((b) => [b.line, b.target]),
      [
        [4, 'docs/gone.md'],
        [6, 'docs/missing.svg'],
      ],
    );
  });

  test('symlink invocation runs CLI cleanly for both --check and --write', (t) => {
    const dir = makeFixtureRepo(t);
    const linkDir = mkdtempSync(join(tmpdir(), 'siso-frontdoor-link-'));
    t.after(() => rmSync(linkDir, { recursive: true, force: true }));
    const linkPath = join(linkDir, 'frontdoor-link.ts');
    symlinkSync(SCRIPT, linkPath);

    const okRun = spawnSync(process.execPath, [linkPath, '--check', '--repo', dir, '--json'], {
      encoding: 'utf8',
      timeout: 15_000,
    });
    assert.equal(okRun.status, 0, okRun.stderr);
    assert.match(okRun.stdout, /"ok": true/);

    const readmePath = join(dir, 'README.md');
    const originalReadme = readFileSync(readmePath, 'utf8');
    const staleReadme = originalReadme.replace('| [Mutants](mutants.json) | 3 |', '| [Mutants](mutants.json) | 999 |');
    assert.notEqual(staleReadme, originalReadme);
    writeFileSync(readmePath, staleReadme);
    const staleRun = spawnSync(process.execPath, [linkPath, '--check', '--repo', dir], {
      encoding: 'utf8',
      timeout: 15_000,
    });
    assert.equal(staleRun.status, 1);

    const writeRun = spawnSync(process.execPath, [linkPath, '--write', '--repo', dir], {
      encoding: 'utf8',
      timeout: 15_000,
    });
    assert.equal(writeRun.status, 0, writeRun.stderr);
    assert.match(writeRun.stdout, /updated README\.md/);

    const finalRun = spawnSync(process.execPath, [linkPath, '--check', '--repo', dir], {
      encoding: 'utf8',
      timeout: 15_000,
    });
    assert.equal(finalRun.status, 0, finalRun.stderr);
  });

  test('wired through bin/siso.ts frontdoor-counts verb', () => {
    const r = spawnSync(process.execPath, [join(REPO_ROOT, 'bin', 'siso.ts'), 'frontdoor-counts', '--check'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      timeout: 15_000,
    });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /siso-frontdoor-counts: ok/);
  });
});
