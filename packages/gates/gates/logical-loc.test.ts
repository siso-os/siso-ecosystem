// logical-loc.test.ts: unit & planted-bug tests for logical-LOC cap, shrink-only ceilings, and scoped pg_locks scanner.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import {
  checkCeilingRatchet,
  checkGitCeilingRatchet,
  checkLogicalLoc,
  countLogicalLoc,
  HARD_LOGICAL_LOC,
  isLogicalLocSource,
  LOGICAL_LOC_CEILINGS_SCHEMA,
  logicalLocMain,
  parseCeilingsLiteral,
  readCeilingsFile,
  scanPgLocks,
  scanPgLocksText,
  tightenCeilings,
  WARN_LOGICAL_LOC,
  writeCeilingsFile,
} from './logical-loc.ts';
import { main as gatesCliMain } from '../bin/siso-gates.ts';

const GIT_FLAGS = [
  '-c', 'user.name=siso-ecosystem',
  '-c', 'user.email=ecosystem@localhost.invalid',
  '-c', 'gc.auto=0',
  '-c', 'maintenance.auto=false',
  '-c', 'init.templateDir=',
];

const codeLines = (n: number): string => Array.from({ length: n }, (_, i) => `export const v${String(i)} = ${String(i)};`).join('\n');

function writeRel(root: string, rel: string, content: string): void {
  const abs = join(root, rel);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, content);
}

test('countLogicalLoc excludes blanks and comments while keeping strings, template literals, and regex literals', () => {
  const src = [
    '// header comment',
    '',
    '/* block',
    '   comment body */',
    'const a = 1; // trailing comment',
    '   ',
    '/** jsdoc */ const b = 2;',
    'const c = /* inline */ 3;',
    '\t',
  ].join('\n');
  assert.equal(countLogicalLoc(src), 3);
  assert.equal(countLogicalLoc(''), 0);
  assert.equal(countLogicalLoc('/* a\n\n b */\n// c\n'), 0);

  // Comment markers inside strings, templates, and regexes must still count as code.
  assert.equal(countLogicalLoc("const url = 'https://example.invalid/a'; // trailing"), 1);
  assert.equal(countLogicalLoc('const s = "/* not a comment */";\nconst t = 2;'), 2);
  assert.equal(countLogicalLoc('const t = `line1\n// kept inside template\n${x /* expr comment */}\nend`;'), 4);
  assert.equal(countLogicalLoc('const re = /\\/\\/[^/]*/g;\nconst d = a / b / c;'), 2);
  assert.equal(countLogicalLoc('return /\\/\\*/.test(s);'), 1);

  assert.equal(isLogicalLocSource('src/app.ts'), true);
  assert.equal(isLogicalLocSource('src/app.test.ts'), false);
  assert.equal(isLogicalLocSource('src/types.d.ts'), false);
  assert.equal(isLogicalLocSource('tests/helper.ts'), false);
  assert.equal(isLogicalLocSource('fixtures/big.ts'), false);
});

test('planted bug: 501-logical-LOC file fails, 351 warns, and comments-only growth does NOT false-positive', () => {
  const dir = mkdtempSync(join(tmpdir(), 'siso-logical-loc-'));
  try {
    writeRel(dir, 'src/clean.ts', codeLines(WARN_LOGICAL_LOC));
    writeRel(dir, 'src/warn.ts', codeLines(WARN_LOGICAL_LOC + 1));
    // 490 logical lines + 250 comment/blank lines = 740 physical lines -> must NOT fail hard cap (500)!
    const commentsOnly = [
      codeLines(490),
      ...Array.from({ length: 150 }, (_, i) => `// documentation line ${String(i)}`),
      '/*',
      ...Array.from({ length: 60 }, (_, i) => ` * block doc ${String(i)}`),
      ' */',
      ...Array.from({ length: 40 }, () => ''),
    ].join('\n');
    writeRel(dir, 'src/commented.ts', commentsOnly);

    const okReport = checkLogicalLoc(dir);
    assert.equal(okReport.ok, true);
    assert.equal(okReport.failures.length, 0);
    assert.deepEqual(okReport.warnings.map((w) => w.file), ['src/commented.ts', 'src/warn.ts']);

    // Planted bug: 501 logical lines must fail!
    writeRel(dir, 'src/over.ts', codeLines(HARD_LOGICAL_LOC + 1));
    const failReport = checkLogicalLoc(dir);
    assert.equal(failReport.ok, false);
    assert.deepEqual(failReport.failures, [{ file: 'src/over.ts', logical: 501, limit: 500 }]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('planted bug: grandfathered file growing by 1 line fails; shrinking tightens ceiling and disappears once <= hard cap', () => {
  const dir = mkdtempSync(join(tmpdir(), 'siso-logical-loc-gf-'));
  try {
    const ceilingsPath = join(dir, 'loc-ceilings.json');
    writeCeilingsFile(ceilingsPath, { 'src/legacy.ts': 560, 'src/other.ts': 540 });
    writeRel(dir, 'src/legacy.ts', codeLines(560));
    writeRel(dir, 'src/other.ts', codeLines(540));

    // At ceiling passes.
    assert.equal(checkLogicalLoc(dir, { ceilings: readCeilingsFile(ceilingsPath) }).ok, true);

    // Planted bug: growing grandfathered file by 1 logical line (560 -> 561) fails!
    writeRel(dir, 'src/legacy.ts', codeLines(561));
    const grown = checkLogicalLoc(dir, { ceilings: readCeilingsFile(ceilingsPath) });
    assert.equal(grown.ok, false);
    assert.deepEqual(grown.failures, [{ file: 'src/legacy.ts', logical: 561, limit: 560 }]);
    assert.equal(logicalLocMain(['--repo', dir, '--ceilings', 'loc-ceilings.json', '--update'], () => {}, () => {}), 1);

    // Shrinking grandfathered file (560 -> 525) tightens its ceiling while keeping src/other.ts locked at 540.
    writeRel(dir, 'src/legacy.ts', codeLines(525));
    assert.equal(logicalLocMain(['--repo', dir, '--ceilings', 'loc-ceilings.json', '--update'], () => {}, () => {}), 0);
    assert.deepEqual(readCeilingsFile(ceilingsPath), { 'src/legacy.ts': 525, 'src/other.ts': 540 });

    // Shrinking legacy.ts to <= 500 removes it from the ceilings file completely!
    writeRel(dir, 'src/legacy.ts', codeLines(490));
    assert.equal(logicalLocMain(['--repo', dir, '--ceilings', 'loc-ceilings.json', '--update'], () => {}, () => {}), 0);
    assert.deepEqual(readCeilingsFile(ceilingsPath), { 'src/other.ts': 540 });

    // Direct tightenCeilings check: refuses new >500 file.
    const refused = tightenCeilings({ 'src/other.ts': 540 }, { 'src/other.ts': 540, 'src/brand-new.ts': 501 });
    assert.equal(refused.ok, false);
    assert.match(refused.refused[0] ?? '', /cannot grandfather new file/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('shrink-only ceiling ratchet fails closed on raises, additions, and non-literal TS maps', () => {
  // Literal parser rejects spreads and computed keys.
  assert.deepEqual(parseCeilingsLiteral("export const GRANDFATHERED_CEILINGS = { 'a.ts': 600, };"), { 'a.ts': 600 });
  assert.equal(parseCeilingsLiteral('export const GRANDFATHERED_CEILINGS = { ...OTHER };'), undefined);
  assert.equal(parseCeilingsLiteral('export const GRANDFATHERED_CEILINGS = { [k]: 600 };'), undefined);

  assert.deepEqual(checkCeilingRatchet({ 'a.ts': 580 }, { 'a.ts': 600 }), []);
  assert.match(checkCeilingRatchet({ 'a.ts': 601 }, { 'a.ts': 600 }).join('\n'), /ceiling 601 > 600/);
  assert.match(checkCeilingRatchet({ 'a.ts': 600, 'b.ts': 510 }, { 'a.ts': 600 }).join('\n'), /not grandfathered in baseline/);

  // Git-backed ratchet check against committed base ref.
  const repo = mkdtempSync(join(tmpdir(), 'siso-loc-git-'));
  try {
    const git = (...args: string[]) => {
      const r = spawnSync('git', [...GIT_FLAGS, ...args], { cwd: repo, encoding: 'utf8', timeout: 30_000 });
      assert.equal(r.status, 0, r.stderr);
    };
    git('init', '-b', 'main');
    writeRel(repo, 'ceilings.json', JSON.stringify({ schema: LOGICAL_LOC_CEILINGS_SCHEMA, ceilings: { 'src/a.ts': 600 } }));
    git('add', 'ceilings.json');
    git('commit', '-m', 'seed ceilings');

    assert.deepEqual(checkGitCeilingRatchet(repo, 'ceilings.json', { 'src/a.ts': 590 }, { ref: 'main' }), []);
    assert.match(
      checkGitCeilingRatchet(repo, 'ceilings.json', { 'src/a.ts': 605 }, { ref: 'main' }).join('\n'),
      /ceiling 605 > 600/,
    );
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('planted bug: unscoped pg_locks queries fail while database-scoped and PID-scoped queries pass', () => {
  // Unscoped SQL query fails.
  const badSql = scanPgLocksText('db/locks.sql', 'SELECT pid, mode FROM pg_locks WHERE granted = false;');
  assert.equal(badSql.length, 1);
  assert.equal(badSql[0]?.rule, 'pg-locks-scoped');
  assert.equal(badSql[0]?.line, 1);

  // Unscoped TS template query fails, even with a comment trying to spoof current_database().
  const badTs = scanPgLocksText(
    'src/db.ts',
    [
      '// database = current_database()',
      'export const q = `/* current_database() */ SELECT * FROM pg_catalog.pg_locks`;',
    ].join('\n'),
  );
  assert.equal(badTs.length, 1);
  assert.equal(badTs[0]?.line, 2);

  // Selecting datname without filtering current_database() still fails.
  const noFilter = scanPgLocksText(
    'db/view.sql',
    'SELECT l.pid, d.datname FROM pg_locks l JOIN pg_database d ON d.oid = l.database;',
  );
  assert.equal(noFilter.length, 1);

  // Database-scoped queries pass cleanly!
  assert.deepEqual(
    scanPgLocksText('db/good1.sql', 'SELECT * FROM pg_locks WHERE database = current_database();'),
    [],
  );
  assert.deepEqual(
    scanPgLocksText(
      'src/good2.ts',
      'export const sql = `SELECT l.pid FROM pg_locks l JOIN pg_database d ON d.oid = l.database WHERE d.datname = current_database()`;',
    ),
    [],
  );
  assert.deepEqual(
    scanPgLocksText(
      'db/good3.sql',
      'SELECT * FROM pg_locks WHERE database = (SELECT oid FROM pg_database WHERE datname = current_database());',
    ),
    [],
  );
  // Session-PID and blocking-PID scoped queries also pass cleanly!
  assert.deepEqual(
    scanPgLocksText('db/good4.sql', 'SELECT * FROM pg_locks WHERE pid = pg_backend_pid();'),
    [],
  );
  assert.deepEqual(
    scanPgLocksText('db/good5.sql', 'SELECT * FROM pg_locks WHERE pid = ANY(pg_blocking_pids($1));'),
    [],
  );
  // Comment-only mention never false-positives.
  assert.deepEqual(
    scanPgLocksText('src/notes.ts', '// Example: SELECT * FROM pg_locks\nexport const x = 1;\n'),
    [],
  );

  // Directory scan + CLI integration via siso-gates --logical-loc --pg-locks.
  const dir = mkdtempSync(join(tmpdir(), 'siso-pg-locks-'));
  try {
    writeRel(dir, 'src/clean.ts', 'export const x = 1;\n');
    writeRel(dir, 'sql/bad.sql', 'SELECT * FROM pg_locks;\n');
    const report = scanPgLocks(dir);
    assert.equal(report.ok, false);
    assert.equal(report.findings.length, 1);
    assert.equal(report.findings[0]?.file, 'sql/bad.sql');
    assert.equal(logicalLocMain(['--repo', dir, '--pg-locks'], () => {}, () => {}), 1);

    writeRel(dir, 'sql/bad.sql', 'SELECT * FROM pg_locks WHERE database = current_database();\n');
    assert.equal(logicalLocMain(['--repo', dir, '--pg-locks'], () => {}, () => {}), 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('siso-gates --logical-loc CLI wiring runs cleanly', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'siso-loc-cli-'));
  try {
    writeRel(dir, 'src/ok.ts', 'export const answer = 42;\n');
    assert.equal(await gatesCliMain(['--logical-loc', '--repo', dir, '--pg-locks']), 0);
    writeRel(dir, 'src/too-big.ts', codeLines(HARD_LOGICAL_LOC + 1));
    assert.equal(await gatesCliMain(['--logical-loc', '--repo', dir]), 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
