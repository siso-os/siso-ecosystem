// Layer 7 · Immortal black-box spec vault, flows, pixels & security (14 signals). The vault is the part of the repo
// a rewrite must keep passing: locked specs, user-flow maps, pixel oracles, attack suites and the scar ledger.
import { existsSync } from 'node:fs';
import { join, posix } from 'node:path';
import { byCount, byParts, byRatio, hitsIn, isRecord, latestDate, lockProblems, na, out, parseLock, passRatio, plaintextSecrets, receiptsFor, round2,
  sha256File, specsBoundary, strAt } from '../kit/index.ts';
import type { Facts, Hit, Signal } from '../kit/index.ts';
import { flowScore, hashEntries, stepResults } from './vault-parts.ts';
import { def } from './def.ts';
import { serverFiles } from './routes.ts';

const FRESH_SEC = 30 * 86_400;
const SECRET_ASSIGN = new RegExp([
  /(?:password|passwd|secret|api[_-]?key|token)["']?\s*[:=]\s*["']/.source,
  /(?!REDACTED|\*|<|example|placeholder|changeme|xxx|test|dummy|fake)[^"'\s]{12,}["']/.source,
].join(''), 'gi');

function vaultFiles(f: Facts): readonly string[] {
  return f.files.filter((x) => /(?:^|\/)specs\//.test(x.rel) && x.kind !== 'fixture').map((x) => x.rel);
}

function lockCoverage(f: Facts): { readonly covered: number; readonly total: number; readonly bad: Hit[] } {
  const covered = new Set<string>();
  for (const rel of f.lock().locks) {
    const dir = posix.dirname(rel);
    for (const e of parseLock(f.byRel.get(rel)?.text ?? '')) covered.add(posix.normalize(posix.join(dir === '.' ? '' : dir, e.path)));
  }
  const must = vaultFiles(f).filter((r) => /(?:^|\/)specs\/(?:.*\/)?(?:conformance|flows|scars)\//.test(r));
  const bad = must.filter((r) => !covered.has(r)).map((r) => ({ file: r, line: 0 }));
  return { covered: must.length - bad.length, total: must.length, bad };
}

export const LAYER7: readonly Signal[] = [
  def(7, 1, 'specs-boundary', 'specs/ imports no implementation code (pillars or apps folders)', 'vault present, 0 inward imports',
    'Specs talk to the system only through its public wire (HTTP, CLI); delete imports of implementation code.', (f) => {
      if (vaultFiles(f).length === 0) return out(0, 'no specs/ vault', [], 1);
      return byCount(specsBoundary(f), 1, 'specs imports into implementation folders');
    }),
  def(7, 2, 'lock-integrity', 'LOCK.sha256 verifies and covers conformance/flows/scars', 'every entry verifies, 100% covered',
    'Regenerate LOCK.sha256 from the vault (sorted) and verify it in CI.', (f) => {
      const problems = lockProblems(f);
      const s = f.lock();
      const cov = lockCoverage(f);
      const verified = s.entries === 0 ? 0 : s.ok / s.entries;
      const covered = cov.total === 0 ? 1 : cov.covered / cov.total;
      const missing = s.locks.length === 0 || s.specsWithoutLock.length > 0;
      return out(missing ? 0 : verified * covered, `${s.ok}/${s.entries} entries verify, ${cov.covered}/${cov.total} vault files covered`, [...problems,
        ...cov.bad], problems.length + cov.bad.length);
    }),
  def(7, 3, 'conformance-pass', 'Black-box conformance pass rate', '100% (from a conformance receipt)',
    'Run the conformance suite against the built system and commit its receipt.', (f) => {
      const rates = receiptsFor(f.receipts(), /conformance/).map((r) => passRatio(r.data) ?? 0);
      if (rates.length > 0) return out(Math.min(...rates), `conformance ${round2(Math.min(...rates) * 100)}%`, [], Math.min(...rates) >= 1 ? 0 : 1);
      const suites = f.files.filter((x) => /conformance/i.test(x.rel) && x.kind === 'test').length;
      return out(suites > 0 ? 0.3 : 0, `no conformance receipt (${suites} conformance test files)`, [], 1);
    }),
  def(7, 4, 'flow-map', 'FLOW-MAP.json user-flow DAG: acyclic (30%), every step with a recorded pass (70%)', '100% steps pass, 0 cycles',
    'Map each user flow as a DAG of steps in FLOW-MAP.json and record each step\'s last result.', (f) => {
      const maps = f.files.filter((x) => x.base === 'FLOW-MAP.json' && x.kind !== 'fixture');
      if (maps.length === 0) return out(0, 'no FLOW-MAP.json', [], 1);
      const results = new Map(receiptsFor(f.receipts(), /flow/).flatMap((x) => Array.from(stepResults(x.data))));
      const r = maps.map((m) => ({ m, s: flowScore(f.json(m.rel), results) }));
      const steps = r.reduce((n, x) => n + x.s.steps, 0);
      const passed = r.reduce((n, x) => n + x.s.passed, 0);
      const cycles = r.reduce((n, x) => n + x.s.cycles, 0);
      const score = steps === 0 ? 0 : 0.3 * (cycles === 0 ? 1 : 0) + 0.7 * (passed / steps);
      return out(score, `${steps} steps, ${passed} with a recorded pass, ${cycles} cycles`, r.filter((x) => x.s.passed < x.s.steps ||
        x.s.cycles > 0).map((x) => ({ file: x.m.rel, line: 1 })), steps - passed + cycles);
    }),
  def(7, 5, 'pixel-oracle', 'Pixel-for-pixel oracle: pass rate and freshness (<= 30 days behind HEAD)', '100% pass, fresh',
    'Re-run the pixel oracle against the current build and commit its report.', (f) => {
      const reps = receiptsFor(f.receipts(), /pixel/);
      if (reps.length === 0) return f.ui.length === 0 ? na('no UI') : out(0, 'no pixel-oracle report', [], 1);
      const best = reps.map((r) => {
        const when = latestDate(r.data) ?? 0;
        const fresh = f.refTimeSec - when <= FRESH_SEC;
        return { r, s: (passRatio(r.data) ?? 0) * (fresh ? 1 : 0.5), fresh };
      }).toSorted((a, b) => b.s - a.s)[0];
      return out(best?.s ?? 0, `pixel oracle ${round2((best?.s ?? 0) * 100)}%${best?.fresh === true ? '' : ' (stale)'}`, best === undefined ? [] :
        [{ file: best.r.rel, line: 0 }], (best?.s ?? 0) >= 1 ? 0 : 1);
    }),
  def(7, 6, 'ui-anchor-lock', 'Locked-UI anchor files verify against their recorded hashes', '100%',
    'Regenerate the UI anchor lock after an approved change; an unexplained drift is a broken locked UI.', (f) => {
      if (f.ui.length === 0) return na('no UI (.tsx) files');
      const locks = f.files.filter((x) => x.ext === 'json' && x.kind !== 'fixture' && /anchor|ui[-_.]?lock|flow[-_.]?lock/i.test(x.base));
      if (locks.length === 0) return out(0, 'no UI anchor lock', [], 1);
      const entries = locks.flatMap((l) => hashEntries(f.json(l.rel)).map((e) => ({ l, path: e.path, hash: e.hash })));
      const bad = entries.filter((e) => !existsSync(join(f.root, e.path)) || sha256File(join(f.root, e.path)) !== e.hash);
      if (entries.length === 0) return out(0.5, `${locks.length} anchor locks with no verifiable path hashes`, locks.map((l) => ({ file: l.rel, line: 1 })), 1);
      return byRatio(entries.length - bad.length, entries.length, 'anchor hashes verify', bad.map((e) => ({ file: e.l.rel, line: 0 })));
    }),
  def(7, 7, 'pen-test-crucible', 'Security crucible: receipt pass rate + SQLi/XSS/IDOR/SSRF/auth-bypass coverage', '100% pass, 5/5 classes',
    'Add attack tests for each class and commit the crucible receipt.', (f) => {
      const rates = receiptsFor(f.receipts(), /pen-?test|crucible|security|attack/).map((r) => passRatio(r.data) ?? 0);
      const t = (re: RegExp): boolean => f.tests.some((x) => re.test(x.noComments));
      const cats = [/sql ?injection|\bsqli\b|' OR 1=1|'; ?DROP/i, /\bxss\b|<script/i, /\bidor\b|cross-tenant|other tenant|another (?:user|tenant)/i,
        /\bssrf\b|169\.254\.169\.254/i, /auth(?:entication)? bypass|without (?:a )?token|missing token|expired token/i].filter(t).length;
      const rate = rates.length === 0 ? 0 : Math.min(...rates);
      return out(0.5 * rate + 0.5 * (cats / 5), `receipt ${round2(rate * 100)}%, ${cats}/5 attack classes tested`, [], rate >= 1 && cats === 5 ? 0 : 1);
    }),
  def(7, 8, 'telemetry-redaction', 'Wide-event telemetry redacts secrets/PII, with a test proving it', 'both',
    'Redact at the logger boundary (allow-list fields) and assert in a test that a planted secret never appears.', (f) => {
      if (!f.prod.some((x) =>
        /\b(?:log(?:ger)?|console)\.(?:info|warn|error)\s*\(|telemetry|wideEvent|emitEvent/i.test(x.code))) return na('no logging/telemetry');
      return byParts([f.prod.some((x) => /\bredact\w*|\bscrub\w*|\bmask(?:Secret|Token|Pii)\w*/i.test(x.code)), f.tests.some((x) =>
        /redact|scrub/i.test(x.noComments))], 'redaction checks');
    }),
  def(7, 9, 'secrets-in-logs-fixtures', 'Plaintext secrets in logs, fixtures and receipts (tests use runtime-built values)', '0',
    'Replace with obvious placeholders (REDACTED); rotate anything that was real.', (f) => {
      const files = f.files.filter((x) => x.kind === 'fixture' || ['log', 'ndjson'].includes(x.ext) || /receipt/i.test(x.base));
      return byCount([...plaintextSecrets(f, files), ...files.flatMap((x) => hitsIn(x, SECRET_ASSIGN, 'text'))], 1, 'plaintext secrets');
    }),
  def(7, 10, 'csv-formula-guard', 'CSV export guards formula injection (=, +, -, @)', 'guard present',
    'Prefix any cell starting with = + - @ (or tab/CR) with a single quote before writing CSV.', (f) => {
      const writers = f.prod.filter((x) => /text\/csv|toCsv|csvRow|csvCell|\.csv['"`]/i.test(x.noComments));
      if (writers.length === 0) return na('no CSV writers');
      return byParts([f.prod.some((x) => /\b\w*formula\w*\s*\(/i.test(x.code))], 'formula guards');
    }),
  def(7, 11, 'security-headers', 'Security headers: nosniff, frame DENY, CSP default-src', 'all 3',
    'Send X-Content-Type-Options: nosniff, X-Frame-Options: DENY and a CSP with default-src on every response.', (f) => {
      if (serverFiles(f).length === 0) return na('no HTTP server');
      const seen = (re: RegExp): boolean => f.prod.some((x) => re.test(x.noComments));
      return byParts([seen(/nosniff/), seen(/X-Frame-Options[\s\S]{0,40}DENY|frame-ancestors\s+'none'/i), seen(/default-src/)], 'headers set');
    }),
  def(7, 12, 'wal-encryption', 'WAL/PITR archiving with encryption (age / SigV4)', 'archiving + encryption',
    'Archive WAL continuously and encrypt it (age recipients or SigV4 server-side encryption).', (f) => {
      if (f.sql.length === 0) return na('no SQL');
      const cfg = f.files.filter((x) => x.ext !== 'md' && x.kind !== 'fixture' && x.kind !== 'test');
      const wal = cfg.some((x) => /wal-g|walg|pgbackrest|archive_command|wal[-_ ]archive/i.test(x.text));
      const enc = cfg.some((x) =>
        /\bage\s+-[rR]\b|age-encrypt|--encrypt|\bsigv4\b|AWS4-HMAC-SHA256|\baws4\b|repo1-cipher-type|WALG_LIBSODIUM|WALG_PGP/i.test(x.text));
      return out(wal ? (enc ? 1 : 0.5) : 0, wal ? (enc ? 'WAL archived and encrypted' : 'WAL archived, not encrypted') : 'no WAL archiving', [], wal && enc ?
        0 : 1);
    }),
  def(7, 13, 'scar-ledger-fresh', 'IMMORTAL-IDEAS.md / scar ledger present and dated within 30 days of HEAD', 'fresh ledger',
    'Record every incident in the scar ledger with its date, the failing test and the fix.', (f) => {
      const ledgers = f.files.filter((x) => x.kind !== 'fixture' && /^(?:IMMORTAL-IDEAS\.md|SCARS?\.md|scar-ledger\.(?:md|json)|scars\.json)$/i.test(x.base));
      if (ledgers.length === 0) return out(0, 'no scar ledger', [], 1);
      const latest = Math.max(0, ...ledgers.map((l) => latestDate({ dates: [...l.text.matchAll(/\b\d{4}-\d{2}-\d{2}\b/g)].map((m) => m[0]) }) ?? 0));
      const fresh = latest > 0 && f.refTimeSec - latest <= FRESH_SEC;
      return out(fresh ? 1 : 0.5, fresh ? 'ledger fresh' : 'ledger stale or undated', ledgers.map((l) => ({ file: l.rel, line: 1 })), fresh ? 0 : 1);
    }),
  def(7, 14, 'hostile-audit', 'Cross-vendor hostile audit receipt', '>= 2 distinct auditing vendors',
    'Have a second vendor\'s model audit the code adversarially and commit the receipt (vendor, verdict).', (f) => {
      const recs = receiptsFor(f.receipts(), /audit|hostile|red-?team|review/);
      const vendors = new Set(recs.flatMap((r) => {
        const one = strAt(r.data, /^(?:vendor|auditor|provider|model)$/i);
        const many = isRecord(r.data) && Array.isArray(r.data['vendors']) ? r.data['vendors'].filter((v): v is string => typeof v === 'string') : [];
        return [...(one === null ? [] : [one]), ...many].map((v) => v.toLowerCase());
      }));
      return out(vendors.size >= 2 ? 1 : vendors.size === 1 ? 0.5 : 0, `${recs.length} audit receipts, ${vendors.size} vendors`, recs.map((r) =>
        ({ file: r.rel, line: 0 })), vendors.size >= 2 ? 0 : 1);
    }),
];
