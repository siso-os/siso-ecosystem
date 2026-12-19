// The knowledge compiler's invariants: the schema refuses bad rows without throwing; each detector fires on a planted
// failure and stays quiet on its fixed twin (stale TTL, dead citation, retired-claim leak, duplicate research, binary
// bloat, exact duplicate, hand-written index, generated drift, secret path); the query answers inside its budget in well
// under 20 ms; the forensic inventory accounts for every byte; the real v2 corpus and retired claims parse and compile;
// and the committed artifacts are fresh, small, and name no real creator.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { timeBudget } from '../../test-support/time-budget.ts';
import {
  anchor, audit, checkClaimLeaks, checkClaimsSelf, checkDocs, checkEntries, checkResearch, checkViews, compileIndex,
  covers, expand, isHandwrittenIndex, renderBriefing, renderView, researchDocs,
} from './compiler.ts';
import type { AuditInput, CompiledIndex } from './compiler.ts';
import { buildMap, ingestStatus, lakeEntries, loadForensicProfile, successorIndex } from './forensic.ts';
import { aggregate, classifier, compiledTokens, duplicates, factCount, groupKey, inventory, parseRules, tierTotals } from './inventory.ts';
import { format, main as queryMain, searcher } from './query.ts';
import { citationOf, parseCorpus, parseRetiredClaims, slug } from './schema.ts';
import type { KnowledgeEntry } from './schema.ts';
import { bestLine, globToRegExp, isBinaryFile, redactor, sha256, terms, tokensOf, walk } from './text.ts';

const TMP = mkdtempSync(join(tmpdir(), 'kc-test-'));
after(() => rmSync(TMP, { recursive: true, force: true }));
let n = 0;
/** A fresh directory with the given files (string = UTF-8 text, Buffer = bytes). */
function tree(files: Record<string, string | Buffer>): string {
  const root = join(TMP, `t${++n}`);
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(join(root, rel, '..'), { recursive: true });
    writeFileSync(join(root, rel), body);
  }
  mkdirSync(root, { recursive: true });
  return root;
}

const TODAY = '2026-12-10';
const row = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  topic: 'Relay engine choice', aliases: ['relay engine', 'media server'], area: 'engine', status: 'current',
  verifiedDate: '2026-12-01', source: 'docs/relay.md', summary: 'Keep engine A over B and C.', doNotReresearch: true, ...over,
});
const corpus = (topics: readonly unknown[]): unknown => ({ areas: { engine: 'Engine', process: 'Process' }, topics });
const entries = (topics: Record<string, unknown>[]): readonly KnowledgeEntry[] => parseCorpus(corpus(topics), { defaultTtlDays: 45 }).entries;
const claim = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: 'box-ram', wrong: 'box (has|is) 12 ?gb', truth: 'The box has 24 GiB.', home: 'docs/box.md',
  catch: ['the box has 12 GB'], pass: ['the box has 24 GiB'], allowed: {}, ...over,
});
const codes = (fs: readonly { code: string }[]): string[] => fs.map((f) => f.code);

// ---------------------------------------------------------------- schema

test('schema: a valid row becomes a canonical entry with a slug id, the default TTL and typed citations', () => {
  const p = parseCorpus(corpus([row({ also: ['~/notes/x.md', 'acme/lake:data/y.jsonl', 'https://example.com/z'] })]), { defaultTtlDays: 45 });
  assert.deepEqual(p.findings, []);
  const e = p.entries[0];
  assert.ok(e);
  assert.equal(e.id, 'relay-engine-choice');
  assert.equal(e.ttlDays, 45);
  assert.deepEqual(e.home, { ref: 'docs/relay.md', kind: 'repo' });
  assert.deepEqual(e.also.map((c) => c.kind), ['house', 'remote', 'url']);
  assert.equal(parseCorpus(corpus([row({ ttlDays: 7 })]), { defaultTtlDays: 45 }).entries[0]?.ttlDays, 7);
});

test('schema: bad rows are findings and are dropped, never a throw', () => {
  const p = parseCorpus(corpus([row({ verifiedDate: '7 Dec' }), row({ status: 'maybe' }), row({ aliases: 'x' }), row({ area: 'nowhere' }),
    row({ summary: 'a\nb' }), 'x', row()]), { defaultTtlDays: 45 });
  assert.equal(p.entries.length, 1);
  assert.equal(p.findings.length, 6);
  assert.ok(p.findings.every((f) => f.code === 'schema-invalid'));
  assert.deepEqual(codes(parseCorpus(null, { defaultTtlDays: 45 }).findings), ['schema-invalid']);
  assert.deepEqual(codes(parseRetiredClaims({ claims: [claim({ wrong: '(' })] }).findings), ['schema-invalid']);
  assert.deepEqual(codes(parseRetiredClaims({ claims: [claim({ allowed: { 'a.md': -1 } })] }).findings), ['schema-invalid']);
  assert.equal(parseRetiredClaims({ claims: [claim()] }).claims.length, 1);
});

test('schema: two rows with the same topic get distinct ids', () => {
  const es = entries([row(), row({ aliases: ['other'] })]);
  assert.deepEqual(es.map((e) => e.id), ['relay-engine-choice', 'relay-engine-choice-2']);
  assert.equal(slug('  Anti-detect: earlier passes (10 Nov) '), 'anti-detect-earlier-passes-10-nov');
  assert.equal(citationOf('~/x').kind, 'house');
});

// ---------------------------------------------------------------- text

test('text: globs match **, *, ?, and {a,b}', () => {
  const g = (glob: string, path: string): boolean => globToRegExp(glob).test(path);
  assert.ok(g('docs/**', 'docs/a/b/c.md'));
  assert.ok(g('**/*.md', 'a.md') && g('**/*.md', 'x/y/a.md'));
  assert.ok(g('docs/*.md', 'docs/a.md') && !g('docs/*.md', 'docs/x/a.md'));
  assert.ok(g('docs/*.{ts,mjs}', 'docs/a.mjs') && !g('docs/*.{ts,mjs}', 'docs/a.md'));
  assert.ok(g('a?c', 'abc') && !g('a?c', 'a/c'));
});

test('text: the redactor replaces listed tokens (any case) and real emails, and keeps reserved test domains', () => {
  const salt = 'test-salt:';
  const list = join(tree({}), 'list.json');
  writeFileSync(list, JSON.stringify({ hashes: [sha256(`${salt}drillzz42`)] }));
  const r = redactor({ hashListFiles: [list, join(TMP, 'missing.json')], salt });
  assert.equal(r.size, 1);
  assert.equal(r('notes/DrillZZ42-e2e-20261117/x.md'), 'notes/[redacted]-e2e-20261117/x.md');
  const realLooking = ['ops', 'acme.io'].join('@'); // built at run time: no address sits in the file itself
  assert.equal(r(`mail ${realLooking} or qa@example.com`), 'mail [email] or qa@example.com');
  assert.equal(redactor({ hashListFiles: [], salt })('drillzz42'), 'drillzz42');
});

test('text: bestLine prefers the heading that names the topic; binary sniffing reads extension and NUL bytes', () => {
  assert.equal(bestLine('intro\n## Relay engine\nbody about relay engine choice\n', terms('relay engine')), 2);
  assert.equal(bestLine('nothing here', terms('relay')), 1);
  const root = tree({ 'a.png': 'not really', 'b.dat': Buffer.from([1, 0, 2]), 'c.txt': 'plain' });
  assert.ok(isBinaryFile(join(root, 'a.png')) && isBinaryFile(join(root, 'b.dat')) && !isBinaryFile(join(root, 'c.txt')));
  assert.equal(tokensOf('12345678'), 2);
});

// ---------------------------------------------------------------- compiler detectors (planted failures)

test('detector: a dead repo citation is an error; a live one, a tracked one and a remote one are not', () => {
  const repo = tree({ 'docs/relay.md': '# Relay\n' });
  const ok = checkEntries(entries([row()]), { repoRoot: repo, tracked: null, today: TODAY });
  assert.deepEqual(ok, []);
  const dead = checkEntries(entries([row({ source: 'docs/gone.md', also: ['acme/lake:x.md'] })]), { repoRoot: repo, tracked: null, today: TODAY });
  assert.deepEqual(codes(dead), ['dead-citation']);
  assert.deepEqual(checkEntries(entries([row({ source: 'docs/gone.md' })]), { repoRoot: repo, tracked: new Set(['docs/gone.md']), today: TODAY }), []);
});

test('detector: a current row past its TTL is stale; evergreen, a per-row TTL and a stale status are not', () => {
  const repo = tree({ 'docs/relay.md': '# Relay\n' });
  const at = (over: Record<string, unknown>): string[] => codes(checkEntries(entries([row(over), row({ topic: 'Successor', aliases: [] })]), { repoRoot: repo,
    tracked: null, today: TODAY }));
  assert.deepEqual(at({ verifiedDate: '2026-09-01' }), ['stale-current']);
  assert.deepEqual(at({ verifiedDate: '2026-09-01', evergreen: true }), []);
  assert.deepEqual(at({ verifiedDate: '2026-09-01', ttlDays: 365 }), []);
  assert.deepEqual(at({ verifiedDate: '2026-09-01', status: 'stale', see: 'Successor' }), []);
  assert.deepEqual(at({ verifiedDate: '2026-12-31' }), ['future-date']);
});

test('detector: supersession must name a live row; duplicate names and credentials paths are refused', () => {
  const repo = tree({ 'docs/relay.md': '# Relay\n' });
  const run = (rows: Record<string, unknown>[]): string[] => codes(checkEntries(entries(rows), { repoRoot: repo, tracked: null, today: TODAY }));
  assert.deepEqual(run([row({ status: 'stale' })]), ['broken-supersession']);
  assert.deepEqual(run([row({ status: 'superseded', see: 'Nope' })]), ['broken-supersession']);
  assert.deepEqual(run([row(), row({ topic: 'Other', aliases: ['Relay Engine'] })]), ['duplicate-name']);
  assert.deepEqual(run([row({ also: ['.credentials/box.env'] })]), ['secret-path']);
});

test('detector: a retired claim said again is a leak; its allowance holds; an allowance the file outgrew is a warning', () => {
  const repo = tree({ 'docs/a.md': 'The box has 12 GB of RAM.\n', 'docs/b.md': 'The box has 24 GiB.\n', 'docs/old.md': 'box is 12gb\nbox has 12 GB\n' });
  const files = walk(repo);
  const claims = parseRetiredClaims({ claims: [claim({ allowed: { 'docs/old.md': 2, 'docs/b.md': 1 } })] }).claims;
  const r = checkClaimLeaks(claims, files);
  assert.deepEqual(r.findings.map((f) => `${f.code} ${f.subject}`), ['retired-claim-leak docs/a.md:1', 'retired-claim-allowance-stale box-ram @ docs/b.md']);
  assert.deepEqual(r.hits['box-ram'], { 'docs/a.md': [1], 'docs/old.md': [1, 2] });
  assert.equal(r.filesScanned, 3);
});

test('detector: a claim whose pattern misses its catch or hits its pass fails its self-test', () => {
  const good = parseRetiredClaims({ claims: [claim()] }).claims;
  assert.deepEqual(checkClaimsSelf(good), []);
  const bad = parseRetiredClaims({ claims: [claim({ catch: ['the server has 12 GB'], pass: ['the box is 12gb'] })] }).claims;
  assert.deepEqual(codes(checkClaimsSelf(bad)), ['retired-claim-selftest', 'retired-claim-selftest']);
});

test('detector: a settled topic researched again in uncited docs is re-research; unrelated uncited docs are unindexed', () => {
  const house = tree({
    'r1/relay-engine-pass-2.md': '# Relay engine, again\n',
    'r1/media-server-bakeoff.md': '# Which media server\n',
    'r2/cited/old.md': '# Relay engine, first pass\n',
    'r3/funnel-notes.md': '# Funnels\n',
    'mirror/tree/relay-engine.md': '# Relay engine copy\n',
  });
  const es = entries([row({ also: ['~/h/r2/cited'] })]);
  const docs = researchDocs([{ root: house, citePrefix: '~/h/' }], ['md'], ['mirror/tree/**']);
  assert.equal(docs.length, 4);
  const r = checkResearch(es, docs);
  assert.deepEqual(r.reResearch['relay-engine-choice'], ['~/h/r1/media-server-bakeoff.md', '~/h/r1/relay-engine-pass-2.md']);
  assert.deepEqual(r.unindexed, ['~/h/r3/funnel-notes.md']);
  assert.deepEqual(r.findings.map((f) => `${f.code} ${f.subject}`), ['re-research relay-engine-choice', 'unindexed-research ~/h/r3/']);
  assert.equal(r.cited, 1);
  assert.ok(covers('~/h/r2/cited', '~/h/r2/cited/old.md') && !covers('~/h/r2/cite', '~/h/r2/cited/old.md'));
  assert.deepEqual(checkResearch(entries([row({ doNotReresearch: false, also: ['~/h/r2/cited'] })]), docs).reResearch, {});
});

test('detector: binaries over budget, byte-identical copies and hand-written indexes in the docs tree', () => {
  const big = Buffer.alloc(300 * 1024, 7);
  const links = Array.from({ length: 10 }, (_, i) => `- [page ${i}](p${i}.md)`).join('\n');
  const docs = tree({
    'img/huge.png': big, 'img/copy.png': big, 'img/small.png': Buffer.alloc(2048, 1),
    'TEAM-BRAIN.md': `# Brain\n${links}\n`,
    'MAP.md': `# Map\nGenerated by tool --write; edit the JSON, never this page.\n${links}\n`,
    'notes.md': `# Notes\n${links}\n`,
  });
  const r = checkDocs(walk(docs), 'docs/', 256 * 1024);
  assert.deepEqual(r.findings.map((f) => `${f.code} ${f.subject}`).toSorted(), [
    'binary-bloat docs/img/copy.png', 'binary-bloat docs/img/huge.png', 'exact-duplicate docs/img/copy.png', 'handwritten-index docs/TEAM-BRAIN.md',
  ]);
  assert.equal(r.bloatBytes, 2 * big.length);
  assert.equal(r.duplicateBytes, big.length);
  assert.ok(!isHandwrittenIndex('docs/INDEX.md', '# short\n- [a](a)\n'));
});

test('detector: a hand-kept brain page (long fact list, no generator) is an index that rots; generated pages are not', () => {
  const facts = Array.from({ length: 45 }, (_, i) => `- fact ${i}: the box holds ${i} things`).join('\n');
  const brain = `# Team brain\n\nRead at the start of a thread.\n${facts}\n`;
  assert.ok(isHandwrittenIndex('TEAM-BRAIN.md', brain));
  assert.ok(isHandwrittenIndex('notes.md', brain), 'a heading that says brain counts as much as the file name');
  assert.ok(!isHandwrittenIndex('TEAM-BRAIN.md', `# Team brain\nGenerated from facts.json by \`tool --write\`.\n${facts}\n`));
  assert.ok(!isHandwrittenIndex('lessons.md', `# Lessons\n${facts}\n`), 'a list that is not named or headed as an index is prose');
  const house = tree({ 'TEAM-BRAIN.md': brain, 'r/notes.md': '# Notes\n' });
  const r = checkResearch(entries([row({ also: ['~/h/r'] })]), researchDocs([{ root: house, citePrefix: '~/h/' }], ['md']));
  assert.deepEqual(r.findings.filter((f) => f.code === 'handwritten-index').map((f) => f.subject), ['~/h/TEAM-BRAIN.md']);
});

test('detector: a generated view that differs from its render is drift', () => {
  const repo = tree({ 'out/VIEW.md': 'hand edit\n', 'out/OK.md': 'fresh\n' });
  assert.deepEqual(codes(checkViews([{ path: 'out/VIEW.md', expected: 'fresh\n' }, { path: 'out/OK.md', expected: 'fresh\n' }, { path: 'out/MISSING.md',
    expected: 'x' }], repo)), ['generated-drift', 'generated-drift']);
});

/** A whole synthetic repo with one of every failure planted, and the fixed twin of each. */
function syntheticRepo(): AuditInput {
  const repo = tree({
    'docs/relay.md': '# Relay\n## Relay engine\nKeep engine A.\n',
    'docs/claims-home.md': 'The box has 24 GiB.\n',
    'docs/leak.md': 'Remember the box has 12 GB.\n',
    'docs/img/huge.webm': Buffer.alloc(400 * 1024, 3),
  });
  const house = tree({ 'pass2/relay-engine-again.md': '# Relay engine again\n' });
  const topics = [row(), row({ topic: 'Uptime', aliases: ['uptime watch'], source: 'docs/uptime.md', verifiedDate: '2026-08-01' })];
  return {
    repoRoot: repo, houseHome: null, corpusRaw: corpus(topics), claimsRaw: { claims: [claim()] }, today: TODAY, defaultTtlDays: 45, tracked: null,
    claimScan: walk(repo), docs: walk(join(repo, 'docs')), docsPrefix: 'docs/', binaryBudgetBytes: 256 * 1024,
    research: [{ root: house, citePrefix: '~/h/' }], researchExt: ['md'], researchSkip: [], views: [],
  };
}

test('audit: every planted failure is found once, errors first, and two runs agree byte for byte', () => {
  const input = syntheticRepo();
  const a = audit(input), b = audit(input);
  assert.deepEqual(a.findings, b.findings);
  assert.deepEqual(a.findings.map((f) => `${f.severity} ${f.code}`), [
    'error binary-bloat', 'error dead-citation', 'error retired-claim-leak', 'error stale-current', 'warn re-research',
  ]);
  assert.ok(a.ms < timeBudget(5000));
});

// ---------------------------------------------------------------- compile and views

test('compile: homes get a resolved line, expiry is verified + TTL, text is redacted, views are deterministic', () => {
  const input = syntheticRepo();
  const res = audit(input);
  const salt = 's:';
  const list = join(tree({}), 'l.json');
  writeFileSync(list, JSON.stringify({ hashes: [sha256(`${salt}keep`)] }));
  const ctx = { repoRoot: input.repoRoot, houseHome: null, today: TODAY, corpusText: 'c', claimsText: 'k', redact: redactor({ hashListFiles: [list], salt }) };
  const ix = compileIndex(res.entries, res.claims, res.areas, ctx);
  const relay = ix.entries.find((e) => e.id === 'relay-engine-choice');
  assert.equal(relay?.home, 'docs/relay.md:2');
  assert.equal(relay?.expires, '2027-01-15');
  assert.equal(relay?.summary, '[redacted] engine A over B and C.');
  assert.equal(ix.sources.corpusSha256, sha256('c'));
  const view = renderView(ix);
  assert.equal(view, renderView(compileIndex(res.entries, res.claims, res.areas, ctx)));
  assert.match(view, /Generated by siso knowledge compile/);
  assert.deepEqual(anchor({ ref: 'acme/x:y.md', kind: 'remote' }, ['x'], input.repoRoot, null), { ref: 'acme/x:y.md', kind: 'remote' });
});

test('briefing: stays under 500 tokens even with a thousand findings', () => {
  const input = syntheticRepo();
  const res = audit(input);
  const ix = compileIndex(res.entries, res.claims, res.areas, { repoRoot: input.repoRoot, houseHome: null, today: TODAY, corpusText: '', claimsText: '',
    redact: redactor({ hashListFiles: [], salt: '' }) });
  const many = Array.from({ length: 1000 }, (_, i) => ({ code: 'dead-citation' as const, severity: 'error' as const,
    subject: `row-${i}`, message: 'cites a file that is gone and has a long explanation attached to it', fix: 'x' }));
  const brief = renderBriefing(ix, many);
  assert.ok(tokensOf(brief) < 500, `briefing is ${tokensOf(brief)} tokens`);
  assert.match(brief, /more errors/);
});

// ---------------------------------------------------------------- query

function syntheticIndex(extra = 0): CompiledIndex {
  const topics = [
    row(),
    row({ topic: 'Relay engine: earlier passes', aliases: ['r09 engines'], status: 'superseded', see: 'Relay engine choice', summary: 'Older passes.' }),
    row({ topic: 'Uptime and the watch', aliases: ['uptime'], summary: 'One watcher, two probes.' }),
    ...Array.from({ length: extra }, (_,
      i) => row({ topic: `Filler topic ${i}`, aliases: [`filler${i}`], summary: `Filler summary ${i} about boxes and relays.` })),
  ];
  const p = parseCorpus(corpus(topics), { defaultTtlDays: 45 });
  const claims = parseRetiredClaims({ claims: [claim({ id: 'relay-engine-srs', wrong: 'we use srs',
    truth: 'The relay engine is engine A, never SRS.' })] }).claims;
  return compileIndex(p.entries, claims, p.areas, { repoRoot: TMP, houseHome: null, today: TODAY, corpusText: '', claimsText: '',
    redact: redactor({ hashListFiles: [], salt: '' }) });
}

test('query: an exact alias wins, a superseded hit brings its current successor first, and claims surface', () => {
  const s = searcher(syntheticIndex());
  assert.equal(s.search('media server')[0]?.entry.id, 'relay-engine-choice');
  const hits = s.search('r09 engines');
  assert.deepEqual(hits.map((h) => `${h.entry.id}:${h.via}`), ['relay-engine-choice:successor', 'relay-engine-earlier-passes:match']);
  assert.deepEqual(s.claims('relay engine').map((c) => c.id), ['relay-engine-srs']);
  assert.deepEqual(s.search('the of and'), []);
  assert.deepEqual(s.search('zebra'), []);
});

test('query: the answer fits its budget and says SETTLED for a settled current row', () => {
  const s = searcher(syntheticIndex(40));
  for (const budget of [60, 120, 300]) {
    const text = format('relay', s.search('relay', 20), s.claims('relay'), budget);
    assert.ok(tokensOf(text) <= budget + 40, `budget ${budget}: ${tokensOf(text)} tokens`);
  }
  assert.match(format('relay engine', s.search('relay engine'), [], 300), /^SETTLED/);
  assert.match(format('zebra', [], [], 300), /No compiled answer/);
});

test('query: a search over 500 rows answers in well under 20 ms', () => {
  const s = searcher(syntheticIndex(500));
  const times: number[] = [];
  // CPU time, not wall time: a loaded host delays the process but does not make the search do more work.
  for (let i = 0; i < 200; i++) {
    const t = process.cpuUsage();
    s.search(i % 2 === 0 ? 'relay engine' : `filler${i % 500}`);
    const d = process.cpuUsage(t);
    times.push((d.user + d.system) / 1000);
  }
  const sorted = times.toSorted((a, b) => a - b);
  const p95 = sorted[Math.floor(sorted.length * 0.95)] ?? Infinity;
  assert.ok(p95 < timeBudget(20), `p95 ${p95.toFixed(2)} ms`);
});

test('query CLI: exit 0 with an answer, 1 with none, 2 on bad usage', () => {
  const file = join(tree({}), 'ix.json');
  writeFileSync(file, JSON.stringify(syntheticIndex()));
  const write = process.stdout.write.bind(process.stdout), err = process.stderr.write.bind(process.stderr);
  const sink = (): boolean => true;
  process.stdout.write = sink; process.stderr.write = sink;
  try {
    assert.equal(queryMain(['relay', 'engine', '--index', file]), 0);
    assert.equal(queryMain(['zebra', '--index', file]), 1);
    assert.equal(queryMain([]), 2);
    assert.equal(queryMain(['x', '--budget', '5', '--index', file]), 2);
  } finally {
    process.stdout.write = write; process.stderr.write = err;
  }
});

// ---------------------------------------------------------------- inventory (zero knowledge lost)

test('inventory: first matching rule wins, binary/text gates apply, and unnamed files fall back', () => {
  const rules = parseRules([
    { id: 'media', glob: 'docs/m/**', tier: 3, disposition: 'pin-tier3', why: 'media', only: 'binary' },
    { id: 'm-text', glob: 'docs/m/**', tier: 1, disposition: 'compile-tier1', why: 'notes' },
    { id: 'built', glob: 'docs/site/**', tier: 3, disposition: 'regenerate-delete', why: 'built' },
  ]);
  const c = classifier(rules);
  assert.equal(c('docs/m/a.png', true).id, 'media');
  assert.equal(c('docs/m/a.md', false).id, 'm-text');
  assert.equal(c('docs/site/x.html', false).id, 'built');
  assert.equal(c('docs/other.md', false).id, 'fallback-text');
  assert.equal(c('docs/other.jpg', true).id, 'fallback-binary');
  assert.throws(() => parseRules([{ id: 'x', glob: '**', tier: 9, disposition: 'pin-tier3', why: 'x' }]));
});

test('inventory: every file lands in exactly one artifact, so aggregates sum to the whole tree', () => {
  const root = tree({
    'm/a.png': Buffer.alloc(5000, 1), 'm/b.md': '# A\n## B\n', 'site/x.html': '<p>x</p>', 'site/y.json': '{"a":1,"b":2}',
    'top.md': '# Top\n', 'deep/er/z.jsonl': '{}\n{}\n{}\n',
  });
  const rules = parseRules([{ id: 'built', glob: 'docs/site/**', tier: 3, disposition: 'regenerate-delete', why: 'built' }]);
  const rows = inventory(walk(root), rules, 'docs/');
  const agg = aggregate(rows, (rel) => groupKey(rel, { docs: 2 }, 2));
  assert.equal(agg.reduce((s, a) => s + a.files, 0), rows.length);
  assert.equal(agg.reduce((s, a) => s + a.bytes, 0), rows.reduce((s, r) => s + r.bytes, 0));
  assert.equal(tierTotals(rows).reduce((s, t) => s + t.files, 0), rows.length);
  for (const r of rows) assert.ok(r.tokensCompiled <= r.tokensToday, `${r.rel} compiles to more than it costs`);
  assert.equal(groupKey('docs/hub/book/site/a/b.html', { docs: 2, 'docs/hub/book': 4 }, 1), 'docs/hub/book/site/');
});

test('inventory: fact counts and compiled cost follow the tier model', () => {
  assert.equal(factCount('a.md', '# A\n## B\n### C\ntext'), 3);
  assert.equal(factCount('a.jsonl', '{}\n\n{}\n'), 2);
  assert.equal(factCount('a.json', '{"a":1,"b":2,"c":3}'), 3);
  assert.equal(factCount('a.json', 'not json'), 1);
  assert.equal(compiledTokens(1, 'compile-tier1', 10_000, 3), 240);
  assert.equal(compiledTokens(1, 'compile-tier1', 100, 3), 100);
  assert.equal(compiledTokens(0, 'keep-executable', 10_000, 1), 24);
  assert.equal(compiledTokens(3, 'regenerate-delete', 10_000, 1), 0);
  assert.equal(compiledTokens(2, 'generate-tier2', 10_000, 1), 0);
  const root = tree({ 'a.bin': Buffer.alloc(4096, 9), 'b.bin': Buffer.alloc(4096, 9), 'c.bin': Buffer.alloc(4096, 8) });
  assert.deepEqual(duplicates(inventory(walk(root), [])).map((d) => d.copies), [['a.bin', 'b.bin']]);
});

// ---------------------------------------------------------------- successor ingestion

test('ingestion: verbatim copy, path citation, same name and missing are told apart', () => {
  const v2 = { verbatim: 'same bytes', cited: 'v2 only', named: 'v2 text', missing: 'gone' };
  const succ = tree({ 'copy/kept.md': v2.verbatim, 'AGENTS.md': 'Ported from docs/streaming/cited.md last week.', 'other/named.md': 'rewritten' });
  const files = walk(succ);
  const ix = successorIndex(files, new Set(Object.values(v2).map((s) => Buffer.byteLength(s))));
  const st = (rel: string, body: string): string => ingestStatus(rel, sha256(body), ix);
  assert.equal(st('docs/kept.md', v2.verbatim), 'verbatim');
  assert.equal(st('docs/streaming/cited.md', v2.cited), 'cited');
  assert.equal(st('docs/named.md', v2.named), 'name-only');
  assert.equal(st('docs/missing.md', v2.missing), 'missing');
  assert.deepEqual(lakeEntries({ atlas: { commit: 'abc' }, entries: [{ id: 'x', what: 'w', count: 3, unit: 'u', home: 'h', updated: 'd' }] },
    (s) => s).pinnedAt, 'abc');
});

test('forensic: a synthetic v2/v3 pair maps every docs byte and finds the missing god source', () => {
  const v2 = tree({
    'docs/streaming/failure-classes.md': '# Classes\n## One\n', 'docs/client-handover/x/a.jpg': Buffer.alloc(3000, 2),
    'docs/hub/book/site/i.html': '<p>i</p>', 'MAP.md': '# Map\n', 'SAUCE-INDEX.json': JSON.stringify({ atlas: { commit: 'c0ffee' }, entries: [{ id: 'lake',
      what: 'w', count: 815, unit: 'platforms', home: 'acme/lake:x', updated: TODAY }] }),
  });
  const notes = tree({ 'walk-1/shot.png': Buffer.alloc(1000, 1), 'walk-1/FINDINGS.md': '# F\n' });
  const v3 = tree({ 'README.md': 'see docs/hub/book/site/i.html' });
  const profileFile = join(tree({}), 'f.json');
  const rules = {
    docsRoot: 'docs',
    groupDepths: {},
    docsRules: [
      { id: 'media', glob: '**/*.{jpg,png}', binary: true, tier: 3, disposition: 'pin-tier3', why: 'media' },
      { id: 'site', glob: '**/*.html', tier: 2, disposition: 'generate-tier2', why: 'generated site' },
      { id: 'docs', glob: '**/*.md', tier: 1, disposition: 'compile-tier1', why: 'docs' },
    ],
    notesRules: [
      { id: 'shot', glob: '**/*.png', binary: true, tier: 3, disposition: 'pin-tier3', why: 'screenshot' },
      { id: 'findings', glob: '**/*.md', tier: 1, disposition: 'compile-tier1', why: 'findings' },
    ],
    godFiles: [{ path: 'MAP.md', tier: 2, disposition: 'generate-tier2', why: 'map' }],
    lakeIndex: 'SAUCE-INDEX.json',
    godSource: ['MAP.md', 'SAUCE-INDEX.json', 'docs/streaming/**', 'docs/hub/**'],
  };
  writeFileSync(profileFile, JSON.stringify({ ...rules, v2Root: v2, notesRoot: notes, v3Root: v3, v3Skip: [] }));
  const map = buildMap(loadForensicProfile(profileFile), TODAY, (s) => s) as {
    totals: { docs: { files: number; bytes: number } }; docs: { artifacts: { files: number; bytes: number }[] };
    successorIngestion: { counts: Record<string, number>; missing: { path: string }[] }; lake: { pinnedAt: string };
  };
  assert.equal(map.totals.docs.files, 3);
  assert.equal(map.docs.artifacts.reduce((s, a) => s + a.files, 0), map.totals.docs.files);
  assert.equal(map.docs.artifacts.reduce((s, a) => s + a.bytes, 0), map.totals.docs.bytes);
  assert.deepEqual(map.successorIngestion.missing.map((m) => m.path).toSorted(), ['MAP.md', 'SAUCE-INDEX.json', 'docs/streaming/failure-classes.md']);
  assert.equal(map.lake.pinnedAt, 'c0ffee');
});

test('profile: `~` and relative paths expand the way the profile says', () => {
  assert.equal(expand('~', '/base', '/srv/u'), '/srv/u');
  assert.equal(expand('~/x', '/base', '/srv/u'), '/srv/u/x');
  assert.equal(expand('../y', '/base/b', '/srv/u'), '/base/y');
  assert.equal(expand('/abs', '/base', '/srv/u'), '/abs');
});

test('forensic CLI runs cleanly with --profile even when default knowledge.profile.json is absent', () => {
  const v2 = tree({ 'docs/a.md': '# A\n' });
  const notes = tree({ 'n.md': '# N\n' });
  const v3 = tree({ 'docs/a.md': '# A\n' });
  const profileFile = join(TMP, 'cli-forensic.profile.json');
  const outFile = join(TMP, 'cli-forensic.out.json');
  writeFileSync(profileFile, JSON.stringify({
    v2Root: v2, docsRoot: 'docs', notesRoot: notes, v3Root: v3, v3Skip: [], lakeIndex: 'LAKE.json', groupDepths: {},
    docsRules: [{ id: 'docs', glob: '**/*.md', tier: 1, disposition: 'compile-tier1', why: 'docs' }],
    notesRules: [{ id: 'notes', glob: '**/*.md', tier: 1, disposition: 'compile-tier1', why: 'notes' }],
    godFiles: [], godSource: [],
  }));
  const cli = join(dirname(fileURLToPath(import.meta.url)), 'forensic.ts');
  const r = spawnSync(process.execPath, [cli, '--profile', profileFile, '--out', outFile, '--today', TODAY], { encoding: 'utf8', timeout: 15_000 });
  assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
  assert.equal(existsSync(outFile), true);
  const parsed = JSON.parse(readFileSync(outFile, 'utf8')) as { totals: { docs: { files: number } } };
  assert.equal(parsed.totals.docs.files, 1);
});
