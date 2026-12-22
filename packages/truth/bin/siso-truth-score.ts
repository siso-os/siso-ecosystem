#!/usr/bin/env node
// siso-truth-score: the truth VECTOR. No composite, no weights, no grade (FABLE-2 I3: a weighted sum lets a gain in one
// coordinate hide a loss in another; the 45/25/20/10 scalar is deleted). Every coordinate is recomputed from raw rows.
//   siso-truth-score.ts --repo DIR --tree SHA [--receipts DIR] [--now ISO] [--out F] [--json]
// { E, K, P, F, V, tier } from: pass-k.json (E), mutants-ledger.json (K), feature-map.json + .siso/receipts/features (P),
// seeds.json (F), audit.json (V, tier); radar.json benchmarks are world facts.
// Tree facts (all receipts) are fresh iff receipt.tree === --tree; world facts iff measuredAt + ttlDays >= --now.
// Feature receipts are fresh iff inputs.sha256 equals the current hash of the feature's paths.
// Exit 0 = every artifact present and fresh, 1 = otherwise (the vector still prints), 2 = usage.
import { parseArgs } from 'node:util';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { featureProven, parseFeatureMap, parseJson, parseReceipt, RECEIPTS_DIR, textOf } from '../../contract/contract.api.ts';
import { inputsSha } from '../lib/inputs.ts';
import { killCounts } from '../lib/tiers.ts';
import { ledgerRowStale } from '../lib/equivalence.ts';
import { treeFresh, worldFresh } from '../lib/fresh.ts';
import type { Freshness } from '../lib/fresh.ts';

type Row = Record<string, unknown>;
const usage = (m: string): never => { console.error(`siso-truth-score: ${m}\nusage: siso-truth-score.ts --repo DIR --tree SHA [--receipts DIR] [--now ISO] [--out F] [--json]`); process.exit(2); };
let v: { repo?: string; tree?: string; receipts?: string; now?: string; out?: string; json?: boolean } = {};
try {
  v = parseArgs({ options: { repo: { type: 'string', default: '.' }, tree: { type: 'string' }, receipts: { type: 'string' }, now: { type: 'string' }, out: { type: 'string' }, json: { type: 'boolean' } } }).values;
} catch (e) { usage(String(e)); }
const repo = resolve(v.repo ?? '.');
const tree = v.tree ?? usage('--tree required: tree facts are fresh by hash, never by date');
const receipts = resolve(v.receipts ?? join(repo, '.siso/receipts'));
const now = v.now ? Date.parse(v.now) : Date.now();
if (Number.isNaN(now)) usage('--now must be an ISO date');

const read = (file: string): unknown => { if (!existsSync(file)) return undefined; try { return parseJson(readFileSync(file, 'utf8')); } catch { return null; } };
const facts: { name: string; kind: 'tree' | 'world'; state: Freshness }[] = [];
function load(name: string): Row | null {
  const data = read(join(receipts, name));
  const state = data === null ? 'invalid' : treeFresh(data, tree);
  facts.push({ name, kind: 'tree', state });
  return state === 'fresh' ? (data as Row) : null;
}
const rows = (x: unknown): Row[] => (Array.isArray(x) ? x.filter((r): r is Row => typeof r === 'object' && r !== null) : []);
const ids = (rs: Row[]): string[] => rs.map((r) => String(r['id'])).toSorted();

const passK = load('pass-k.json');
const runs = rows(passK?.['runs']);
const counts = runs.map((r) => (r['harness'] as { counts?: Row } | undefined)?.counts ?? {});
const E = passK ? { runs: runs.length, passedEveryRun: runs.length > 0 && runs.every((r) => r['pass'] === true), passed: Math.min(...counts.map((c) => Number(c['pass'] ?? 0))), skipped: Math.max(0, ...counts.map((c) => Number(c['skipped'] ?? 0))) } : null;

const ledger = load('mutants-ledger.json');
const mrows = rows(ledger?.['mutants']);
for (const m of mrows) if (ledgerRowStale(m, repo)) m['status'] = 'STALE';
const by = (s: string): Row[] => mrows.filter((m) => m['status'] === s);
const K = ledger ? {
  killed: ids(mrows.filter((m) => killCounts(m))), fakeKilled: ids(mrows.filter((m) => m['status'] === 'KILLED' && !killCounts(m))),
  survived: ids(by('SURVIVED')), error: ids(by('ERROR')), stale: ids(by('STALE')), equivalent: ids(by('EQUIVALENT')), rejected: ids(by('REJECTED')),
} : null;

const fm = parseFeatureMap(read(join(repo, 'feature-map.json')));
const P = fm.ok ? (() => {
  const proven: string[] = [];
  const unproven: { id: string; why: string }[] = [];
  for (const f of fm.value.features) {
    const r = parseReceipt(read(join(repo, RECEIPTS_DIR, `${f.id}.json`)));
    const p = featureProven(f, r.ok ? r.value : null, inputsSha(repo, f.paths).sha256);
    if (p.proven) proven.push(f.id); else unproven.push({ id: f.id, why: p.why });
  }
  return { proven, unproven };
})() : null;
const lacks = (why: string): boolean => P?.unproven.some((u) => u.why.startsWith(why)) ?? false;
facts.push({ name: 'feature-map.json', kind: 'tree', state: !fm.ok ? 'invalid' : lacks('stale') ? 'stale' : lacks('no receipt') ? 'missing' : 'fresh' });

const seeds = load('seeds.json');
const F = seeds ? { freshRuns: Number(seeds['freshRuns'] ?? 0), failures: Number(seeds['failures'] ?? 0), failing: ids(rows(seeds['failing'])) } : null;
const audit = load('audit.json');
const V = audit ? { hard: Number(audit['hard'] ?? 0), soft: Number(audit['soft'] ?? 0), counts: (audit['counts'] ?? {}) as Row } : null;
const radar = read(join(receipts, 'radar.json'));
for (const c of rows((radar as Row | undefined)?.['candidates'])) facts.push({ name: `radar:${String(c['id'])}`, kind: 'world', state: worldFresh(c, now) });

const report = { schema: 'siso.truth-vector/1', tree, now: new Date(now).toISOString(), facts, E, K, P, F, V, tier: audit ? textOf(audit['tier']) : null };
const ok = facts.every((f) => f.state === 'fresh');
if (v.out) writeFileSync(resolve(v.out), `${JSON.stringify(report, null, 2)}\n`);
if (v.json) console.log(JSON.stringify(report, null, 2));
else {
  console.log(`E passed=${E?.passed ?? '-'} skipped=${E?.skipped ?? '-'} | K killed=${K?.killed.length ?? '-'} survived=${K?.survived.length ?? '-'} fake=${K?.fakeKilled.length ?? '-'} | P ${P?.proven.length ?? '-'}/${fm.ok ? fm.value.features.length : '-'} | F failing=${F?.failing.length ?? '-'} of ${F?.freshRuns ?? '-'} | V hard=${V?.hard ?? '-'} | tier ${report.tier ?? '-'}`);
  for (const f of facts.filter((x) => x.state !== 'fresh')) console.log(`NOT FRESH (${f.kind}): ${f.name} ${f.state}`);
}
process.exit(ok ? 0 : 1);
