// Layer 6 · Proof quality, mutation & real-I/O rigor (14 signals). A green suite proves only what it can fail on:
// these read mutation receipts, vacuous assertions, real-I/O share and the CI that runs it all.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { boolAt, byCount, byParts, byRatio, focusedTests, isRecord, na, numAt, out, passRatio, receiptsFor, round2, scan,
  skippedTests, verifyReceiptTrust } from '../kit/index.ts';
import type { Facts, Signal, SourceFile } from '../kit/index.ts';
import { def } from './def.ts';

function ciFiles(f: Facts): SourceFile[] {
  return f.files.filter((x) => /^\.github\/workflows\/[^/]+\.ya?ml$|^\.gitlab-ci\.ya?ml$|(?:^|\/)\.?buildkite\/|^\.circleci\//.test(x.rel));
}

/** A workflow's top-level concurrency group in block, flow or string form; null without a concurrency key. */
function concurrencyGroup(text: string): string | null {
  const m = /^concurrency\s*:[ \t]*(.*)$/m.exec(text);
  if (!m) return null;
  const inline = (m[1] ?? '').trim();
  if (inline.startsWith('{')) return /\bgroup\s*:\s*([^,}]+)/.exec(inline)?.[1]?.trim() ?? '';
  if (inline !== '' && !inline.startsWith('#')) return inline;
  const block = /^((?:[ \t]+.*(?:\n|$))*)/.exec(text.slice(m.index + m[0].length + 1))?.[1] ?? '';
  return /^[ \t]+group\s*:\s*(.+?)\s*$/m.exec(block)?.[1] ?? '';
}

/** A YAML/CI file with its `#` comments removed (a `#` at line start or after whitespace). */
function yamlNoComments(text: string): string {
  return text.replace(/(^|[ \t])#.*$/gm, '$1');
}

/** CI config with comments stripped; scripts with comments stripped (their flags live in strings). */
function ciText(x: SourceFile): string {
  return /\.ya?ml$/.test(x.rel) ? yamlNoComments(x.text) : x.noComments;
}

function readRel(f: Facts): (rel: string) => string | null {
  return (rel) => {
    const hit = f.byRel.get(rel);
    if (hit !== undefined) return hit.text;
    try { return readFileSync(join(f.root, rel), 'utf8'); } catch { return null; }
  };
}

/** Kill scores from signed, input-bound mutation receipts only, plus how many receipts were refused. */
function mutationScore(f: Facts): { score: number | null; refused: number } {
  const all = receiptsFor(f.receipts(), /mutat|mutant|stryker/);
  const trusted = all.filter((r) => verifyReceiptTrust(r, f.root, readRel(f)).verified);
  const scores = trusted.map((r) => {
    const s = numAt(r.data, /^(?:mutationScore|killScore|killRate|score)$/i);
    const killed = numAt(r.data, /^(?:killed)$/i);
    const total = numAt(r.data, /^(?:total|mutants)$/i);
    if (s !== null) return s > 1 ? s / 100 : s;
    return killed !== null && total !== null && total > 0 ? killed / total : null;
  }).filter((s): s is number => s !== null);
  return { score: scores.length === 0 ? null : Math.min(...scores), refused: all.length - trusted.length };
}

/** Real I/O is a call (a server, a pool, a browser, a process, a temp dir) or an import of a real driver, not a word in a string. */
const REAL_IO_CALL = /\bcreateServer\s*\(|\.listen\s*\(|\bnew\s+(?:\w+\.)?(?:Pool|Client)\s*\(/;
const REAL_IO_PROCESS = /\b(?:chromium|firefox|webkit|puppeteer)\s*\.\s*launch\s*\(|\bspawn(?:Sync)?\s*\(|\bexecFile(?:Sync)?\s*\(|\bmkdtemp(?:Sync)?\s*\(/;
const REAL_IO_IMPORT = /^\s*import\b[^\n;]*\bfrom\s+['"](?:pg|postgres|playwright|@playwright\/test|puppeteer)['"]/m;
/** A loopback HTTP call: a real `fetch(` in code plus an http(s) URL to 127.0.0.1 / localhost / [::1]. */
const LOOPBACK_URL = /\bhttps?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])\b/;

function realIo(x: SourceFile): boolean {
  return REAL_IO_CALL.test(x.code) || REAL_IO_PROCESS.test(x.code) ||
    REAL_IO_IMPORT.test(x.noComments) || (/\bfetch\s*\(/.test(x.code) && LOOPBACK_URL.test(x.noComments));
}

function parityTests(f: Facts): SourceFile[] {
  return f.tests.filter((x) => /parity|differential|shadow/i.test(`${x.rel}\n${x.noComments}`));
}

function scarIds(f: Facts): Set<string> {
  const ids = new Set<string>();
  const ledgers = f.files.filter((y) => y.kind !== 'fixture' && /scar|immortal-ideas/i.test(y.base) && (y.ext === 'md' || y.ext === 'json'));
  for (const x of ledgers) {
    for (const m of x.text.matchAll(/\b(SCAR-\d+)\b/gi)) ids.add((m[1] ?? '').toUpperCase());
  }
  return ids;
}

export const LAYER6: readonly Signal[] = [
  def(6, 1, 'mutation-score', 'Mutation-testing kill score', '>= 90% (from a mutation receipt)',
    'Run a mutation pass and commit its receipt; add the tests that kill the survivors.', (f) => {
      const { score: s, refused } = mutationScore(f);
      if (s !== null) return out(s / 0.9, `kill score ${round2(s * 100)}%`, [], s >= 0.9 ? 0 : 1);
      if (refused > 0) return out(0, `${refused} mutation receipt(s) unsigned or stale: no credit`, [], 1);
      const mutantTests = f.tests.filter((x) => /mutant|mutation/i.test(x.rel)).length;
      return out(mutantTests > 0 ? 0.3 : 0, `no mutation receipt (${mutantTests} mutant test files)`, [], 1);
    }),
  def(6, 2, 'no-skip-only', 'Skipped, todo or focused tests', '0',
    'Fix or delete skipped/todo tests; remove .only (it silently skips every other test).', (f) =>
      byCount([...skippedTests(f), ...focusedTests(f)], 5, 'skip/todo/only')),
  def(6, 3, 'tautologies', 'Tautological assertions (`expect(true).toBe(true)`, `equal(x, x)`)', '0',
    'Assert on the value under test.', (f) =>
      byCount(scan(f.tests,
        new RegExp([
          /expect\s*\(\s*(?<lit>true|false|1|null)\s*\)\s*\.\s*to(?:Be|Equal)\s*\(\s*\k<lit>\s*\)/.source,
          /\bassert(?:\.ok)?\s*\(\s*true\s*\)/.source,
          /\bassert\.(?:equal|strictEqual|deepEqual|deepStrictEqual)\s*\(\s*(?<a>[\w$.]+)\s*,\s*\k<a>\s*\)/.source,
          /expect\s*\(\s*(?<e>[\w$.]+)\s*\)\s*\.\s*to(?:Be|Equal|StrictEqual)\s*\(\s*\k<e>\s*\)/.source,
        ].join('|'), 'g')), 3, 'tautologies')),
  def(6, 4, 'real-io-tests', 'Tests that exercise real I/O (loopback HTTP, real DB, browser, processes)', '>= 30% of test files',
    'Back mocks with contract tests against a real Postgres / loopback server / headless browser.', (f) => {
      if (f.tests.length === 0) return na('no tests');
      const real = f.tests.filter(realIo);
      const share = real.length / f.tests.length;
      return out(share / 0.3, `${real.length}/${f.tests.length} test files use real I/O (${round2(share * 100)}%)`, [], share >= 0.3 ? 0 : 1);
    }),
  def(6, 5, 'runner-hygiene', 'Strict test runner (a test script, no force-exit, handle/rejection guard)', 'all 3',
    'Run tests with a strict wrapper that fails on leaked handles and unhandled rejections; never --forceExit.', (f) => {
      if (f.tests.length === 0) return na('no tests');
      const pkg = f.json('package.json');
      const scripts = isRecord(pkg) && isRecord(pkg['scripts']) ? Object.values(pkg['scripts']).filter((s): s is string => typeof s === 'string') : [];
      const test = scripts.filter((s) => /--test\b|\bvitest\b|\bjest\b|\bmocha\b|\btest\b/.test(s));
      const strict = test.some((s) => /strict|--test-concurrency|--test-isolation/.test(s)) || f.code.some((x) =>
        /unhandledRejection|uncaughtException/.test(x.code) && /test/i.test(x.rel));
      return byParts([test.length > 0, !scripts.some((s) => /--test-force-exit|--forceExit/.test(s)), strict], 'runner checks');
    }),
  def(6, 6, 'test-prod-ratio', 'Test-to-production LOC ratio', '>= 0.5',
    'Grow tests alongside code; under half a line of test per line of product is thin.', (f) => {
      if (f.prodLoc === 0) return na('no production code');
      const r = f.testLoc / f.prodLoc;
      return out(r / 0.5, `${round2(r)} test LOC per prod LOC`, [], r >= 0.5 ? 0 : 1);
    }),
  def(6, 7, 'scar-regressions', 'Recorded scars with a failing-first regression test', '100% of SCAR ids referenced by a test',
    'Write the failing test that reproduces each scar (name the SCAR id in it) before the fix.', (f) => {
      const ids = scarIds(f);
      if (ids.size === 0) return out(Math.min(1, f.tests.filter((x) => /regress|scar/i.test(x.rel)).length / 3) * 0.5, 'no SCAR ledger ids', [], 1);
      const tested = new Set(f.tests.flatMap((x) => [...x.text.matchAll(/\bSCAR-\d+\b/gi)].map((m) => m[0].toUpperCase())));
      const missing = [...ids].filter((id) => !tested.has(id)).toSorted();
      return byRatio(ids.size - missing.length, ids.size, 'scars with regression tests', missing.map((id) => ({ file: id, line: 0 })));
    }),
  def(6, 8, 'non-vacuous-parity', 'Differential/parity tests that also assert a real success', '100%',
    'In every parity test assert status 200 and a non-empty body on both sides; twin 401s or [] == [] prove nothing.', (f) => {
      const parity = parityTests(f);
      const bad = parity.filter((x) => !/status\w*\s*,\s*200\b|\.ok\s*,\s*true|toBe\(\s*200\s*\)|\.status\s*===\s*200\b/.test(x.noComments));
      return byRatio(parity.length - bad.length, parity.length, 'parity tests non-vacuous', bad.map((x) => ({ file: x.rel, line: 1 })));
    }),
  def(6, 9, 'distinct-pid', 'Shadow/parity tests prove two distinct processes (no self-shadow)', '100%',
    'Assert the two sides report different PIDs, so a test never compares a server with itself.', (f) => {
      const shadow = parityTests(f);
      const bad = shadow.filter((x) => !/notEqual\w*\s*\([^)]*\bpid\b|\bpid\s*!==|\bpid\s*\)\s*\.not\.toBe/.test(x.code));
      return byRatio(shadow.length - bad.length, shadow.length, 'shadow tests check distinct PIDs', bad.map((x) => ({ file: x.rel, line: 1 })));
    }),
  def(6, 10, 'repeatability-3x', 'Flake-free repeat receipt (>= 3 consecutive green runs)', 'receipt with runs >= 3, 0 failures',
    'Run the suite 3x in a row and commit the receipt (runs, failed: 0).', (f) => {
      const ok = receiptsFor(f.receipts(), /repeat|flake|stab|runs|test/).some((r) => (numAt(r.data, /^(?:runs|repeats|repeat|iterations)$/i) ?? 0) >= 3 &&
        (passRatio(r.data) ?? 0) >= 1);
      return byParts([ok], 'repeat receipts');
    }),
  def(6, 11, 'ci-no-cancel', 'CI never cancels or skips trunk runs (a group per trunk commit, no cancel-in-progress: true)', '100% of workflows',
    'Key the group by commit (`group: ci-${{ github.event.pull_request.number || github.sha }}`), cancel-in-progress: false.', (f) => {
      const ci = ciFiles(f);
      if (ci.length === 0) return out(0, 'no CI config', [], 1);
      // GitHub keeps one pending run per group, so a group shared by trunk pushes drops the queued commit even without cancel.
      const bad = ci.filter((x) => {
        const group = concurrencyGroup(x.text);
        if (group === null || /cancel-in-progress\s*:\s*true\b/.test(x.text)) return true;
        return /^on\s*:.*\bpush\b|^[ \t]+push\s*:/m.test(x.text) && !/\bgithub\.(?:sha|run_id)\b/.test(group);
      });
      return byRatio(ci.length - bad.length, ci.length, 'workflows zero-cancel, a group per trunk commit', bad.map((x) => ({ file: x.rel, line: 1 })));
    }),
  def(6, 12, 'ci-affected-graph', 'CI runs an affected-module graph', 'present',
    'Compute affected modules from the import graph and run only their tests on PRs (the full suite on trunk).', (f) =>
      byParts([[...ciFiles(f), ...f.code.filter((x) => /(?:^|\/)(?:ci|ops|scripts)\//.test(x.rel))].some((x) =>
        /affected|changed[-_ ]?(?:files|modules)|paths-filter|module[-_ ]graph|--changed\b|nx affected|turbo run/i.test(ciText(x)))], 'affected-graph checks')),
  def(6, 13, 'ci-migration-guard', 'CI guards migration collisions (duplicate/renumbered/edited migrations)', 'present',
    'Add a CI step that fails on duplicate numbers or edits to a shipped migration.', (f) => {
      if (f.sql.length === 0) return na('no SQL');
      const where = [...ciFiles(f), ...f.code.filter((x) => /(?:^|\/)(?:ci|ops|scripts|bin)\//.test(x.rel))];
      return byParts([where.some((x) => {
        const t = ciText(x);
        return /migration/i.test(t) && /collision|duplicate|forward[-_ ]only|kept|renumber|already shipped/i.test(t);
      })],
        'migration guards');
    }),
  def(6, 14, 'pitr-drill', 'Backup/PITR restore-drill receipt with RPO < 60s', 'passed drill, rpoSeconds < 60',
    'Restore the latest backup to a scratch DB on a schedule and commit the receipt (passed, rpoSeconds).', (f) => {
      if (f.sql.length === 0) return na('no SQL');
      const drills = receiptsFor(f.receipts(), /backup|pitr|restore|drill/);
      const best = drills.map((r) => {
        const rpo = numAt(r.data, /^(?:rpoSeconds|rpo_s|rpoSec|rpo)$/i);
        const pass = (passRatio(r.data) ?? (boolAt(r.data, /restored/i) === true ? 1 : 0)) >= 1;
        return pass && rpo !== null && rpo < 60 ? 1 : pass ? 0.5 : 0.25;
      });
      const top = Math.max(0, ...best);
      return out(top, drills.length === 0 ? 'no restore-drill receipt' : `${drills.length} drill receipts, best ${top === 1 ? 'passed with RPO < 60s' :
        top === 0.5 ? 'passed, RPO missing or >= 60s' : 'not passed'}`, drills.map((r) => ({ file: r.rel, line: 0 })), top >= 1 ? 0 : 1);
    }),
];
