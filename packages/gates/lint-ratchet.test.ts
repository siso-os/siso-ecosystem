// lint-ratchet.test.ts: unit & planted-bug tests for whole-repo monotonic lint-debt ratchet (`siso.lint-ratchet/1`).
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  compareLintCounts,
  LINT_RATCHET_SCHEMA,
  lintRatchetMain,
  parseCustomGatesJson,
  parseKnipJson,
  parseLintBaseline,
  parseLintRatchetArgs,
  parseOxlintUnix,
  parseRewriteGatesJson,
  readLintBaseline,
  runLintRatchet,
  scopedLintFiles,
  tallyFindings,
  tightenLintCounts,
  TSCONFIG_ERROR_RULE,
  type CommandResult,
  type CommandRunner,
  type LintRatchetOpts,
} from './lint-ratchet.ts';
import { main as gatesCliMain } from './bin/siso-gates.ts';

const OX_SAMPLE = [
  'src/a.ts:3:7: \'x\' is already declared in the upper scope. [Error/eslint(no-shadow)]',
  'src/a.ts:9:1: \'y\' is already declared in the upper scope. [Error/eslint(no-shadow)]',
  'src/b.ts:85:28: \'(await query(`INSERT INTO events',
  '      VALUES ($1)`)).rows[0]\' will use default stringification. [Error/typescript(no-base-to-string)]',
  'src/c.ts:1:1: Unexpected control character [Warning/eslint(no-control-regex)]',
  '',
  '4 problems',
].join('\n');

const fakeRunner = (res: CommandResult): CommandRunner => () => res;

function makeCapture() {
  let buf = '';
  return {
    out: (s: string) => { buf += s; },
    text: () => buf,
  };
}

function makeOpts(dir: string, overrides: Partial<LintRatchetOpts> = {}): LintRatchetOpts {
  return {
    tool: 'oxlint',
    name: 'oxlint',
    baseline: join(dir, 'lint-baseline.json'),
    keep: null,
    mode: 'check',
    json: false,
    cmd: ['oxlint'],
    ...overrides,
  };
}

test('parseOxlintUnix parses multi-line findings and fails closed on parser-total mismatch or truncation', () => {
  const parsed = parseOxlintUnix(OX_SAMPLE);
  assert.ok(!('problem' in parsed));
  assert.deepEqual(
    parsed.findings.map((f) => `${f.file}:${String(f.line)} ${f.key}`),
    [
      'src/a.ts:3 eslint(no-shadow)',
      'src/a.ts:9 eslint(no-shadow)',
      'src/b.ts:85 typescript(no-base-to-string)',
      'src/c.ts:1 eslint(no-control-regex)',
    ],
  );
  assert.deepEqual(parseOxlintUnix(''), { findings: [] });
  assert.deepEqual(parseOxlintUnix('0 problems\n'), { findings: [] });

  // Planted bug: reported total disagrees with parsed count.
  const mismatch = parseOxlintUnix(OX_SAMPLE.replace('4 problems', '5 problems'));
  assert.ok('problem' in mismatch);
  assert.match(mismatch.problem, /reported 5 problem\(s\) but 4 parsed/);

  // Planted bug: findings present without summary total.
  const noTotal = parseOxlintUnix(OX_SAMPLE.replace('4 problems', ''));
  assert.ok('problem' in noTotal);
  assert.match(noTotal.problem, /no "N problems" total/);

  // Planted bug: truncated finding at EOF.
  const truncated = parseOxlintUnix('src/a.ts:1:1: unclosed message without bracket');
  assert.ok('problem' in truncated);
  assert.match(truncated.problem, /ends inside a finding/);
});

test('parseKnipJson, parseRewriteGatesJson, and parseCustomGatesJson parse findings and fail closed on malformed output', () => {
  const knipOut = JSON.stringify({
    issues: [
      {
        file: 'src/unused.ts',
        exports: [{ name: 'oldHelper', line: 12 }],
        duplicates: [[{ name: 'dupA', line: 4 }, { name: 'dupB', line: 4 }]],
      },
    ],
  });
  const knip = parseKnipJson(knipOut);
  assert.ok(!('problem' in knip));
  assert.deepEqual(
    knip.findings.map((f) => `${f.file}:${String(f.line)} ${f.key}`),
    ['src/unused.ts:12 exports:oldHelper', 'src/unused.ts:4 duplicates:dupA|dupB'],
  );
  assert.ok('problem' in parseKnipJson('not-json'));
  assert.ok('problem' in parseKnipJson('{}'));

  const rgOut = JSON.stringify([
    {
      gate: 'schema-align',
      findings: [
        { code: 'UNKNOWN_COL', severity: 'hard', subject: 'src/repo.ts:42', message: 'missing col x but found y' },
        { code: 'SOFT_NOTE', severity: 'warn', subject: 'src/repo.ts:10', message: 'advisory' },
      ],
    },
  ]);
  const rg = parseRewriteGatesJson(rgOut);
  assert.ok(!('problem' in rg));
  assert.deepEqual(rg.findings, [
    {
      file: 'src/repo.ts',
      line: 42,
      key: 'schema-align/UNKNOWN_COL: missing col x',
      message: 'missing col x but found y',
    },
  ]);

  const customOut = JSON.stringify({
    total: 2,
    findings: [
      { file: 'src/x.ts', rule: 'custom/no-foo', line: 8, message: 'avoid foo' },
      { file: 'src/x.ts', rule: 'custom/no-foo', line: 19, message: 'avoid foo' },
    ],
  });
  const custom = parseCustomGatesJson(customOut);
  assert.ok(!('problem' in custom));
  assert.equal(custom.findings.length, 2);

  // Planted bug: custom gate total disagrees with parsed list length.
  const badTotal = parseCustomGatesJson(JSON.stringify({
    total: 3,
    findings: [{ file: 'src/x.ts', rule: 'custom/no-foo' }],
  }));
  assert.ok('problem' in badTotal);
  assert.match(badTotal.problem, /reported 3 problem\(s\) but 1 parsed/);
});

test('planted bug: adding 1 violation in a new or existing file fails closed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'siso-lint-ratchet-'));
  try {
    // Initialize baseline from OX_SAMPLE (src/a.ts: 2, src/b.ts: 1, src/c.ts: 1).
    const initCap = makeCapture();
    const initCode = runLintRatchet(
      makeOpts(dir, { mode: 'init' }),
      fakeRunner({ status: 1, stdout: OX_SAMPLE, stderr: '' }),
      initCap.out,
    );
    assert.equal(initCode, 0, initCap.text());

    // Exact baseline passes.
    const okCap = makeCapture();
    assert.equal(
      runLintRatchet(makeOpts(dir), fakeRunner({ status: 1, stdout: OX_SAMPLE, stderr: '' }), okCap.out),
      0,
    );
    assert.match(okCap.text(), /GREEN \(4 finding\(s\) now, 4 baselined\)/);

    // Planted bug #1: +1 violation in an existing file (src/a.ts: 2 -> 3).
    const plusExisting = OX_SAMPLE.replace(
      '4 problems',
      "src/a.ts:20:1: 'z' shadowed. [Error/eslint(no-shadow)]\n5 problems",
    );
    const existCap = makeCapture();
    assert.equal(
      runLintRatchet(makeOpts(dir), fakeRunner({ status: 1, stdout: plusExisting, stderr: '' }), existCap.out),
      1,
    );
    assert.match(existCap.text(), /src\/a\.ts: eslint\(no-shadow\) now 3, baseline 2/);

    // Planted bug #2: +1 violation in a brand-new file (src/new.ts: 0 -> 1).
    const plusNew = OX_SAMPLE.replace(
      '4 problems',
      "src/new.ts:5:2: 'w' shadowed. [Error/eslint(no-shadow)]\n5 problems",
    );
    const newCap = makeCapture();
    assert.equal(
      runLintRatchet(makeOpts(dir), fakeRunner({ status: 1, stdout: plusNew, stderr: '' }), newCap.out),
      1,
    );
    assert.match(newCap.text(), /src\/new\.ts: eslint\(no-shadow\) now 1, baseline 0/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('planted bug: fixing 2 violations shrinks ceiling on --update while leaving untouched files locked; --update refuses any raise', () => {
  const dir = mkdtempSync(join(tmpdir(), 'siso-lint-ratchet-upd-'));
  try {
    const baselineFile = join(dir, 'lint-baseline.json');
    const initial = [
      'src/a.ts:1:1: m1 [Error/eslint(no-shadow)]',
      'src/a.ts:2:1: m2 [Error/eslint(no-shadow)]',
      'src/a.ts:3:1: m3 [Error/eslint(no-shadow)]',
      'src/untouched.ts:10:1: u1 [Error/eslint(no-var)]',
      'src/untouched.ts:11:1: u2 [Error/eslint(no-var)]',
      '5 problems',
    ].join('\n');

    assert.equal(
      runLintRatchet(makeOpts(dir, { mode: 'init', baseline: baselineFile }), fakeRunner({ status: 1, stdout: initial, stderr: '' }), () => {}),
      0,
    );

    // Planted bug: attempting --update when a ceiling would rise must fail and leave baseline untouched!
    const beforeText = readFileSync(baselineFile, 'utf8');
    const grown = [
      'src/a.ts:1:1: m1 [Error/eslint(no-shadow)]',
      'src/a.ts:2:1: m2 [Error/eslint(no-shadow)]',
      'src/a.ts:3:1: m3 [Error/eslint(no-shadow)]',
      'src/a.ts:4:1: m4 [Error/eslint(no-shadow)]',
      'src/untouched.ts:10:1: u1 [Error/eslint(no-var)]',
      'src/untouched.ts:11:1: u2 [Error/eslint(no-var)]',
      '6 problems',
    ].join('\n');
    const refCap = makeCapture();
    assert.equal(
      runLintRatchet(makeOpts(dir, { mode: 'update', baseline: baselineFile }), fakeRunner({ status: 1, stdout: grown, stderr: '' }), refCap.out),
      1,
    );
    assert.match(refCap.text(), /REFUSED src\/a\.ts: eslint\(no-shadow\) would rise 3 -> 4/);
    assert.equal(readFileSync(baselineFile, 'utf8'), beforeText, 'refused --update must not modify baseline');

    // Fix 2 violations in src/a.ts (3 -> 1) while leaving src/untouched.ts at 2.
    const fixedTwo = [
      'src/a.ts:1:1: m1 [Error/eslint(no-shadow)]',
      'src/untouched.ts:10:1: u1 [Error/eslint(no-var)]',
      'src/untouched.ts:11:1: u2 [Error/eslint(no-var)]',
      '3 problems',
    ].join('\n');
    const updCap = makeCapture();
    assert.equal(
      runLintRatchet(makeOpts(dir, { mode: 'update', baseline: baselineFile }), fakeRunner({ status: 1, stdout: fixedTwo, stderr: '' }), updCap.out),
      0,
    );
    assert.match(updCap.text(), /tightened baseline \(2 paid down, 3 remaining\)/);

    const updated = readLintBaseline(baselineFile);
    assert.ok(!('problem' in updated));
    assert.equal(updated.schema, LINT_RATCHET_SCHEMA);
    assert.deepEqual(updated.checks['oxlint'], {
      'src/a.ts': { 'eslint(no-shadow)': 1 },
      'src/untouched.ts': { 'eslint(no-var)': 2 },
    });

    // Now re-introducing even 1 violation in src/a.ts (1 -> 2) fails because the ceiling tightened!
    const regressed = [
      'src/a.ts:1:1: m1 [Error/eslint(no-shadow)]',
      'src/a.ts:2:1: m2 [Error/eslint(no-shadow)]',
      'src/untouched.ts:10:1: u1 [Error/eslint(no-var)]',
      'src/untouched.ts:11:1: u2 [Error/eslint(no-var)]',
      '4 problems',
    ].join('\n');
    assert.equal(
      runLintRatchet(makeOpts(dir, { baseline: baselineFile }), fakeRunner({ status: 1, stdout: regressed, stderr: '' }), () => {}),
      1,
    );

    // Pure tightenLintCounts direct check.
    const t = tightenLintCounts({ 'a.ts': { r: 2 } }, { 'a.ts': { r: 0 } });
    assert.equal(t.ok, true);
    assert.deepEqual(t.counts, {});
    assert.equal(t.tightened, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('planted bug: tsconfig-error, tool crash, parser-total mismatch, and diff-scoped write all fail closed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'siso-lint-ratchet-fc-'));
  try {
    // tsconfig-error fails closed even on --init.
    const tsconfigOut = `tsconfig.json:1:1: failed to load tsconfig [Error/${TSCONFIG_ERROR_RULE}]\n1 problem\n`;
    const tsCap = makeCapture();
    assert.equal(
      runLintRatchet(makeOpts(dir, { mode: 'init' }), fakeRunner({ status: 1, stdout: tsconfigOut, stderr: '' }), tsCap.out),
      1,
    );
    assert.match(tsCap.text(), /tsconfig\(s\) failed to load/);

    // Linter crash (exit 2) fails closed.
    const crashCap = makeCapture();
    assert.equal(
      runLintRatchet(makeOpts(dir), fakeRunner({ status: 2, stdout: '', stderr: 'segfault' }), crashCap.out),
      1,
    );
    assert.match(crashCap.text(), /did not run cleanly/);

    // Exit 1 with 0 parsed findings fails closed.
    const silentCap = makeCapture();
    assert.equal(
      runLintRatchet(makeOpts(dir), fakeRunner({ status: 1, stdout: '', stderr: 'fatal config error' }), silentCap.out),
      1,
    );
    assert.match(silentCap.text(), /exited 1 with 0 parsed findings/);

    // Parser-total mismatch fails closed in runLintRatchet.
    const mismatchCap = makeCapture();
    assert.equal(
      runLintRatchet(
        makeOpts(dir),
        fakeRunner({ status: 1, stdout: OX_SAMPLE.replace('4 problems', '9 problems'), stderr: '' }),
        mismatchCap.out,
      ),
      1,
    );
    assert.match(mismatchCap.text(), /reported 9 problem\(s\) but 4 parsed/);

    // Diff-scoped runs cannot write or update a baseline.
    const scopedCap = makeCapture();
    assert.equal(
      runLintRatchet(
        makeOpts(dir, { mode: 'update' }),
        fakeRunner({ status: 0, stdout: '0 problems\n', stderr: 'lint-scope-files: ["src/a.ts"]\n' }),
        scopedCap.out,
      ),
      1,
    );
    assert.match(scopedCap.text(), /diff-scoped run cannot write/);
    assert.deepEqual(scopedLintFiles('lint-scope-files: ["a.ts","b.ts"]\n'), ['a.ts', 'b.ts']);
    assert.equal(scopedLintFiles('lint-scope-files: [1]\n'), null);

    // Baseline schema validation fails closed on bad shape or zero/negative counts.
    assert.ok('problem' in parseLintBaseline({ schema: 'wrong/1', checks: {} }));
    assert.ok('problem' in parseLintBaseline({ schema: LINT_RATCHET_SCHEMA, checks: { ox: { 'a.ts': { r: 0 } } } }));
    assert.deepEqual(tallyFindings([]), {});
    assert.equal(compareLintCounts({}, {}).paidDown, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI arg parsing and siso-gates --lint-ratchet wiring work end-to-end', async () => {
  assert.ok('problem' in parseLintRatchetArgs(['--tool', 'bogus', '--', 'cmd']));
  assert.ok('problem' in parseLintRatchetArgs(['--tool', 'oxlint']));
  assert.ok('problem' in parseLintRatchetArgs(['--tool', 'oxlint', '--update', '--init', '--', 'cmd']));

  const cap = makeCapture();
  assert.equal(lintRatchetMain(['--help'], cap.out), 0);
  assert.match(cap.text(), /usage: lint-ratchet/);
  assert.equal(lintRatchetMain(['--bad-flag'], cap.out), 2);

  // Wired through packages/gates/bin/siso-gates.ts --lint-ratchet.
  const exit = await gatesCliMain(['--lint-ratchet', '--help']);
  assert.equal(exit, 0);
});
