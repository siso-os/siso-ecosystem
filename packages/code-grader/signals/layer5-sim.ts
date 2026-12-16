// Layer 5 · Property, concurrency & deterministic simulation (14 signals). Seeded simulation finds the bugs
// example tests never reach; these read the simulator, its receipts and what the test suite actually exercises.
import { atLeast, byCount, byDensity, byParts, byRatio, filesWith, firstHit, na, numAt, out, passRatio, receiptsFor, round2, scan } from '../kit/index.ts';
import type { Facts, Signal, SourceFile } from '../kit/index.ts';
import { MONEY_WORD, SHELL_PATH, def } from './def.ts';

const DST_PATH = /(?:^|\/|[-_.])(?:dst|sim|simulat\w*|simulator)(?:[-_./]|$)/;
const MONEY = new RegExp(MONEY_WORD, 'i');

function dstFiles(f: Facts): SourceFile[] {
  return f.code.filter((x) => DST_PATH.test(x.rel.toLowerCase()));
}

function seedCount(f: Facts): number {
  const fromReceipt = receiptsFor(f.receipts(), /dst|simulat/).map((r) => numAt(r.data, /^(?:seeds|seedCount|seed_count|seedsRun)$/i) ?? 0);
  const fromCode = dstFiles(f).flatMap((x) =>
    [...x.code.matchAll(/\b(?:SEEDS|seeds|SEED_COUNT|seedCount)\s*[=:]\s*(\d[\d_]*)|\bseed\s*<\s*(\d[\d_]*)/g)].map((m) =>
      Number((m[1] ?? m[2] ?? '0').replace(/_/g, ''))));
  return Math.max(0, ...fromReceipt, ...fromCode);
}

function testsWith(f: Facts, all: readonly RegExp[]): SourceFile[] {
  return f.tests.filter((x) => all.every((re) => re.test(`${x.rel}\n${x.noComments}`)));
}

const AMBIENT = /\bDate\.now\s*\(|\bnew\s+Date\s*\(\s*\)|\bperformance\.now\s*\(/g;
const SLEEP = /\bsetTimeout\s*\(|\bsetInterval\s*\(|\bsleep\s*\(|\bdelay\s*\(\s*\d/;
const FAKE_CLOCK = /mock\.timers|useFakeTimers|fakeTimers|FakeClock|fakeClock|manualClock|testClock/;

export const LAYER5: readonly Signal[] = [
  def(5, 1, 'dst-seeds', 'Deterministic simulator present, with >= 1000 seeds', 'simulator + 1000 seeds',
    'Add a seeded simulator (one PRNG, injected clock and I/O) and run at least 1000 seeds in CI.', (f) => {
      const files = dstFiles(f);
      const seeds = seedCount(f);
      return out((files.length > 0 ? 0.4 : 0) + 0.6 * Math.min(1, seeds / 1000), `${files.length} simulator files, ${seeds} seeds`, [], files.length > 0 &&
        seeds >= 1000 ? 0 : 1);
    }),
  def(5, 2, 'dst-pass-invariants', 'Simulator pass rate and invariant count', '100% pass, >= 5 invariants',
    'Record a DST receipt (seeds, passed, failed) and assert at least 5 named invariants.', (f) => {
      const pass = receiptsFor(f.receipts(), /dst|simulat/).map((r) => passRatio(r.data) ?? 0);
      const inv = scan(dstFiles(f), /\binvariant\w*\s*[(:=]|\bfunction\s+(?:inv|check)[A-Z]\w*/gi).length;
      const rate = pass.length === 0 ? 0 : Math.min(...pass);
      return out(0.5 * rate + 0.5 * Math.min(1, inv / 5), `pass ${round2(rate * 100)}%, ${inv} invariants`, [], rate >= 1 && inv >= 5 ? 0 : 1);
    }),
  def(5, 3, 'property-tests', 'Property-based / seeded-fuzz test share', '>= 10% of test files',
    'Add fast-check properties or seeded fuzz loops for parsers, money and state machines.', (f) => {
      if (f.tests.length === 0) return na('no tests');
      const prop = f.tests.filter((x) => /\bfc\s*\.\s*(?:assert|property)\s*\(/.test(x.code) ||
        /^\s*import\b[^\n;]*\bfrom\s+['"]fast-check['"]/m.test(x.noComments) ||
        (/\bfor\s*\(\s*let\s+\w+\s*=\s*\d+\s*;\s*\w+\s*<\s*(?:\d{3,}|[A-Z_]+)/.test(x.code) && /\b(?:seed|rng|prng|random)\w*/i.test(x.code)));
      const share = prop.length / f.tests.length;
      return out(share / 0.1, `${prop.length}/${f.tests.length} test files property-based (${round2(share * 100)}%)`, [], share >= 0.1 ? 0 : 1);
    }),
  def(5, 4, 'money-conservation', 'Money-conservation invariant tests', '>= 2 test files',
    'Assert that every money operation conserves the total (sum in == sum out, in minor units).', (f) => {
      if (!f.prod.some((x) => MONEY.test(x.code))) return na('no money code');
      return atLeast(testsWith(f, [MONEY, /conserv|zero-sum|balanced|sums? (?:back|to)\b/i]).length, 2, 'conservation test files');
    }),
  def(5, 5, 'idempotency-replay', 'Idempotency replay tests (same key twice -> one effect)', '>= 2 test files',
    'Replay each write with the same Idempotency-Key and assert one effect and an identical response.', (f) => {
      if (!f.prod.some((x) => /idempoten/i.test(x.noComments))) return na('no idempotency code');
      return atLeast(testsWith(f, [/idempoten/i, /replay|twice|again|duplicate|same key|retry/i]).length, 2, 'replay test files');
    }),
  def(5, 6, 'crash-recovery', 'Restart / crash-recovery tests', '>= 2 test files',
    'Kill the process mid-write in a test and assert it resumes to a consistent state.', (f) =>
      atLeast(testsWith(f, [/\brestart|\bcrash|\brecover|SIGKILL|\bresume|\breboot/i]).length, 2, 'recovery test files')),
  def(5, 7, 'concurrency-races', 'Concurrency / race / lock-contention tests', '>= 2 test files',
    'Run two writers at once in a test and assert the lock serialises them.', (f) =>
      atLeast(testsWith(f, [/\brace\b|concurren|\bparallel\b|advisory|interleav|contention/i]).length, 2, 'race test files')),
  def(5, 8, 'clock-injection', 'Ambient clock reads in library code (vs an injected clock)', '0 (0 score at 2/kLOC)',
    'Take `now` from an injected clock; only bin/ and shells read the wall clock.', (f) => {
      const lib = f.prod.filter((x) => !SHELL_PATH.test(x.rel));
      return byDensity(scan(lib, AMBIENT), lib.reduce((n, x) => n + x.loc, 0), 2, 'ambient clock reads');
    }),
  def(5, 9, 'no-wall-sleep-tests', 'Test files free of real sleeps/timers (or on a fake clock)', '100% (0 at 70%)',
    'Wait on the event, or install a fake clock; a real sleep is a flake and a slow suite.', (f) => {
      const bad = f.tests.filter((x) => SLEEP.test(x.code) && !FAKE_CLOCK.test(x.code));
      return byRatio(f.tests.length - bad.length, f.tests.length, 'test files without wall sleeps', bad.map((x) => firstHit(x,
        /\bsetTimeout\s*\(|\bsetInterval\s*\(|\bsleep\s*\(|\bdelay\s*\(/g)), 0.7);
    }),
  def(5, 10, 'parser-fuzz', 'Status/offline parser precedence fuzz tests', '>= 2 test files',
    'Fuzz each parser with seeded inputs and assert precedence (offline beats stale beats live, etc.).', (f) => {
      if (!f.prod.some((x) => /pars|status|decod/i.test(x.base))) return na('no parser modules');
      return atLeast(f.tests.filter((x) => /pars|status|decod/i.test(x.base) && /fuzz|seed|property|fc\.|for\s*\(/i.test(x.code)).length, 2,
        'parser fuzz files');
    }),
  def(5, 11, 'boundary-tests', 'Boundary/overflow tests (> 2^53, negative minor, 0 rows, limit + 1)', 'all 4 kinds',
    'Add tests at each edge: BigInt past 2^53, a negative amount, an empty result and the row after the limit.', (f) => {
      const seen = (re: RegExp): boolean => f.tests.some((x) => re.test(x.noComments));
      return byParts([
        seen(/BigInt|2\s*\*\*\s*53|MAX_SAFE_INTEGER|\b\d{16,}n\b/),
        seen(/negative|-\d+\s*,?\s*\)?[^\n]*(?:minor|cents|amount)|(?:minor|cents|amount)\w*\s*:\s*-\d/i),
        seen(/\b0 rows?\b|zero[- ]rows?|empty (?:array|list|result|page)|length,\s*0\s*\)/i),
        seen(/\b1001\b|limit\s*\+\s*1|over the limit|past the limit/i),
      ], 'boundary kinds tested');
    }),
  def(5, 12, 'delete-before-await', 'Map/cache entry deleted before an await (lost on failure)', '0',
    'Delete the entry after the awaited work succeeds (or restore it in finally).', (f) =>
      byCount(scan(f.prod, /\.delete\s*\([^)]*\)\s*;\s*await\b|\bdelete\s+[\w$.[\]]+\s*;\s*await\b/g), 5, 'delete-before-await')),
  def(5, 13, 'deterministic-json', 'JSON writers that sort keys (byte-stable output)', '100%',
    'Write reports through a canonical stringify that sorts keys, so the same input gives the same bytes.', (f) => {
      const writers = filesWith(f.prod, /writeFile\w*\s*\([\s\S]{0,200}JSON\.stringify|JSON\.stringify[\s\S]{0,200}writeFile/);
      const bad = writers.filter((x) => !/\bsort|canonical|stable|toSorted|sortKeys/i.test(x.code));
      return byRatio(writers.length - bad.length, writers.length, 'JSON writers deterministic', bad.map((x) => firstHit(x, /JSON\.stringify/g)));
    }),
  def(5, 14, 'clean-teardown', 'Tests that open resources also tear them down', '100%',
    'Close pools, servers, browsers and child processes in after()/finally.', (f) => {
      const users = filesWith(f.tests, /\b(?:spawn|fork)\s*\(|new\s+Pool\s*\(|\.connect\s*\(|\blaunch\s*\(|createServer\s*\(|\.listen\s*\(/);
      const bad = users.filter((x) =>
        !/\bafter(?:Each|All)?\s*\(|\bt\.after\s*\(|\.close\s*\(|\.end\s*\(|\.kill\s*\(|\bfinally\s*\{|asyncDispose|await\s+using/.test(x.code));
      return byRatio(users.length - bad.length, users.length, 'resource tests torn down', bad.map((x) => ({ file: x.rel, line: 1 })));
    }),
];
