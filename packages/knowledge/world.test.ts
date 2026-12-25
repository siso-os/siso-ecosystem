import assert from 'node:assert/strict';
import { test } from 'node:test';
import { projectWorld, sealWorld, worldBrief, worldChanges } from './world.ts';
import type { WorldInput, WorldProfile, WorldSource, WorldTable } from './world.ts';
import { worldNorm as norm, sha256 } from './text.ts';

const profile: WorldProfile = { tenant: 'studio', title: 'Studio', audience: 'client-showcase', asOf: '2026-12-15', locale: 'vi', banned: ['other brand'] };
const text = 'Đồ Gốm 🧭 — test only';
const source: WorldSource = { tenant: 'studio', ring: 'client-showcase', ref: 'manual/first.md', text };
const evidence = { source, start: 0, end: Buffer.byteLength(text) };
const item: WorldInput = { id: 'D01', title: 'Đồ Gốm', area: 'Demo', summary: 'Room 409', guards: ['Test only'], evidence: [evidence], status: 'testing' };
const hidden = { ...source, ring: 'internal' } as const;
const table: WorldTable = { id: 'rooms', name: 'Rooms', source, rows: [['D01', 'Studio', 'Field']] };

test('filter before all views, metadata, IDs and locks, including multi-source records and tours', () => {
  const expected = projectWorld(profile, [item]);
  for (const s of [hidden, { ...source, tenant: 'foreign' }, { ...source, ring: 'excluded-machine' as const }, { ...source, ring: 'local-sealed' as const }]) {
    const other = { ...item, id: 'D02', title: 'PRIVATE', evidence: [evidence, { ...evidence, source: s }] };
    const output = projectWorld(profile, [other, item], [{ ...table, source: s }], [
      { tenant: 'studio', ring: 'client-showcase', name: 'PRIVATE', scenes: [{ id: other.id, caption: 'PRIVATE', seconds: 2 }] },
    ]);
    assert.deepEqual(output.files, expected.files);
    assert.equal(output.standalone, expected.standalone);
    assert.equal(worldBrief(output.index, 'PRIVATE'), '');
  }
  assert.equal(projectWorld({ ...profile, audience: 'public' }, [item]).cards.length, 0);
  assert.equal(projectWorld({ ...profile, audience: 'internal' }, [{ ...item, evidence: [{ ...evidence, source: hidden }] }]).cards.length, 1);
});
test('UTF-8 positions, multilingual search and bounded answers retain qualifications', () => {
  const { cards, index } = projectWorld(profile, [item]);
  assert.equal(cards[0]?.evidence[0]?.digest, sha256(text));
  assert.equal(norm('Đồ Gốm Ł Ø ß D01 409'), 'do gom l o ss d01 409');
  assert.equal(worldBrief(index, 'Đồ Gốm'), worldBrief(index, 'Do Gom'));
  for (const q of ['do gom', 'D01', '409']) assert.match(worldBrief(index, q), /Test only.*first.md@0-/u);
  assert.equal(worldBrief(index, 'Do Gom', 15), '');
  assert.throws(() => projectWorld(profile, [{ ...item, evidence: [{ ...evidence, start: 1 }] }]), /encoded data/iu);
  assert.throws(() => projectWorld(profile, [{ ...item, evidence: [{ ...evidence, end: 999 }] }]), /byte range/u);
});
test('reject unknown audience, missing evidence, ambiguous IDs, unqualified captures, banned content and bulk prose', () => {
  assert.throws(() => projectWorld(profile, [item, item]), /duplicate/u);
  assert.throws(() => projectWorld(profile, [{ ...item, evidence: [] }]), /missing evidence/u);
  assert.throws(() => projectWorld(profile, [
    { ...item, evidence: [{ ...evidence, source: { ...source, ring: 'bad' as WorldSource['ring'] } }] },
  ]), /audience/u);
  assert.throws(() => projectWorld(profile, [{ ...item, title: 'Other Bránd' }]), /denied/u);
  assert.throws(() => projectWorld(profile, [{ ...item, guards: ['CloudFront 403'] }]), /unsafe/u);
  assert.throws(() => projectWorld(profile, [{ ...item, summary: 'word '.repeat(151) }]), /summary/u);
  const proof = { capturedAt: '2026-12-01', env: 'synthetic-dev', sha256: sha256('synthetic') } as const;
  assert.ok(projectWorld(profile, [{ ...item, proof }]).cards[0]?.proof);
  for (const capturedAt of ['2026-12-16', '2026-11-14', '2026-02-31']) {
    assert.throws(() => projectWorld(profile, [{ ...item, proof: { ...proof, capturedAt } }]), /capture|date/u);
  }
  assert.throws(() => projectWorld(profile, [{ ...item, proof: { ...proof, env: 'prod' as typeof proof.env } }]), /capture/u);
});
test('bounded table chunks reassemble exactly and remain outside the hosted landing page', () => {
  const rows = Array.from({ length: 1001 }, (_, i) => [String(i), 'Sample', 'ê'.repeat(i < 500 ? 1 : 400)] as const);
  const { files, standalone, epoch } = projectWorld(profile, [item], [{ ...table, rows }]);
  const chunks = [...files].filter(([name]) => name.startsWith('api/tables/'));
  assert.equal(chunks.length, 3);
  assert.deepEqual(chunks.flatMap(([, body]) => {
    assert.ok(Buffer.byteLength(body) <= 250_000);
    const parsed: unknown = JSON.parse(body);
    assert.ok(Array.isArray(parsed) && parsed.length <= 500);
    return parsed;
  }), rows);
  assert.doesNotMatch(files.get('index.html') ?? '', /Sample/u);
  assert.match(standalone, /Sample/u);
  assert.equal(sealWorld(files), epoch);
  files.set('redirects.json', '{}');
  assert.notEqual(sealWorld(files), epoch);
});
test('allowlisted projection escapes markup and cannot smuggle extra fields into offline HTML', () => {
  const input = { ...item, title: '</script><b>demo</b>', unreviewed: 'NEVER_RENDER' };
  const out = projectWorld(profile, [input]);
  assert.doesNotMatch(out.standalone, /<\/script><b>|NEVER_RENDER/u);
  assert.match(out.standalone, /\\u003c\/script>/u);
});
test('a change identifies affected stories and cannot reuse a revision from another tenant', () => {
  const tour = { tenant: profile.tenant, ring: profile.audience, name: 'Introduction', scenes: [{ id: item.id, caption: 'Example', seconds: 10 }] };
  const a = projectWorld(profile, [item, { ...item, id: 'D02' }], [], [tour]);
  assert.deepEqual(worldChanges(a.revision, a).changed, []);
  const b = projectWorld(profile, [{ ...item, guards: ['New condition'] }], [], [tour]);
  assert.deepEqual(worldChanges(a.revision, b), { changed: ['D01'], removed: ['D02'], tables: [],
    removedTables: [], retiredTours: [], review: ['Introduction'] });
  assert.throws(() => worldChanges({ ...a.revision, tenant: 'other' }, b), /incompatible/u);
  assert.deepEqual(projectWorld(profile, [item], [], [{ ...tour, ring: 'internal' }]).stories, []);
});
test('each of ten independently required conditions survives all views or blocks generation', () => {
  const conditions = Array.from({ length: 10 }, (_, i) => 'Condition number ' + i);
  const row = { ...item, guards: conditions, evidence: [{ ...evidence, conditions }] };
  const out = projectWorld(profile, [row]);
  for (const g of conditions) {
    assert.ok(worldBrief(out.index, item.id).includes(g));
    assert.ok(out.standalone.includes(g));
    assert.throws(() => projectWorld(profile, [{ ...row, guards: conditions.filter((s) => s !== g) }]), /required condition/u);
  }
});
test('audience checks cover identifiers and invalid exclusions are diagnosed at the boundary', () => {
  assert.throws(() => projectWorld(profile, [{ ...item, id: 'Other-Brand' }]), /denied/u);
  assert.throws(() => projectWorld(profile, [], [{ ...table, id: 'other_brand' }]), /denied/u);
  assert.throws(() => projectWorld({ ...profile, banned: ['  '] }, []), /empty exclusion/u);
});
test('changed and retired catalogs and tours cannot disappear from a refresh unnoticed', () => {
  const tour = { tenant: profile.tenant, ring: profile.audience, name: 'Review', scenes: [{ id: item.id, caption: 'Test', seconds: 5 }] };
  const a = projectWorld(profile, [item], [table], [tour]);
  const b = projectWorld(profile, [], [{ ...table, rows: [] }], [tour]);
  const update = worldChanges(a.revision, b);
  assert.deepEqual(update.tables, ['rooms']);
  assert.deepEqual(update.retiredTours, [sha256(tour.name)]);
  assert.equal(b.stories.length, 0);
  assert.deepEqual(worldChanges(a.revision, projectWorld(profile, [])).removedTables, ['rooms']);
});
test('wire contracts pin all fields, UTF-8 endpoints, release metadata and offline state', () => {
  const faq = { q: 'Is it open?', a: 'Only by appointment' };
  const tour = { tenant: profile.tenant, ring: profile.audience, name: 'Read', scenes: [{ id: item.id, caption: 'Start here', seconds: 180 }] };
  const input = { ...item, questions: [faq] };
  const out = projectWorld(profile, [input], [table], [tour]);
  const expected = { id: item.id, title: item.title, area: item.area, summary: item.summary, status: item.status,
    guards: item.guards, questions: [faq], proof: null, evidence: [{ ref: source.ref, start: 0, end: Buffer.byteLength(text), digest: sha256(text) }] };
  assert.deepEqual(out.cards, [expected]);
  assert.equal(out.files.get('api/records.json'), JSON.stringify([expected]) + '\n');
  assert.equal(out.files.get('api/revision.json'), JSON.stringify(out.revision) + '\n');
  assert.equal(out.files.get('api/tours.json'), JSON.stringify([{ name: 'Read', scenes: tour.scenes }]) + '\n');
  assert.equal(out.files.get('api/search.json'), JSON.stringify(out.index) + '\n');
  assert.equal(out.files.get('epoch.json'), JSON.stringify({ epoch: out.epoch }) + '\n');
  assert.match(out.files.get('llms.txt') ?? '', /Studio\nSee world.json/u);
  const { files, epoch } = out;
  const hashes = Object.fromEntries([...files]
    .filter(([path]) => !['epoch.json','knowledge.lock.json'].includes(path)).map(([path, body]) => [path, sha256(body)]));
  assert.equal(epoch, sha256(JSON.stringify(hashes)));
  assert.equal(files.get('knowledge.lock.json'), JSON.stringify({ schema: 'knowledge.lock/1', epoch, hashes }) + '\n');
  assert.match(out.standalone, /"offline":\{"rooms":/u);
  assert.ok(out.standalone.includes(JSON.stringify([expected])));
  assert.ok(out.standalone.includes('"scenes":[{"id":"D01"'));
  assert.ok(out.standalone.includes('const {cards,stories,tables}=model'));
  assert.doesNotMatch(out.standalone, /<!--DATA-->|<!--FOLD-->/u);
  assert.deepEqual(out.index.entries[0]?.aliases, ['D01', 'Demo', faq.q]);
  const answer = worldBrief(out.index, 'D01');
  assert.equal(answer, 'D01 · Đồ Gốm — testing Room 409 Test only Is it open? Only by appointment [manual/first.md@0-' + Buffer.byteLength(text) + ']\n');
  assert.equal(worldBrief(out.index, 'D01', Buffer.byteLength(answer)), answer);
  assert.equal(worldBrief(out.index, 'D01', Buffer.byteLength(answer) - 1), '');
});
test('only legal identifiers, dates, record lengths, references and storyboard cuts are accepted', () => {
  assert.throws(() => projectWorld({ ...profile, tenant: '' }, []), /workspace/u);
  assert.throws(() => projectWorld({ ...profile, audience: 'local-sealed' as WorldProfile['audience'] }, []), /workspace/u);
  assert.throws(() => projectWorld(profile, [{ ...item, id: 'x/y' }]), /record/u);
  assert.throws(() => projectWorld(profile, [{ ...item, area: ' ' }]), /text/u);
  assert.throws(() => projectWorld(profile, [{ ...item, evidence: [{ ...evidence, source: { ...source, ref: '../manual' } }] }]), /reference/u);
  assert.throws(() => projectWorld(profile, [{ ...item, proof: { env: 'synthetic-dev', capturedAt: '2026-12-15', sha256: 'fake' } }]), /capture/u);
  const proof = { env: 'synthetic-dev', capturedAt: '2026-11-15', sha256: sha256('capture') } as const;
  assert.deepEqual(projectWorld(profile, [{ ...item, proof }]).cards[0]?.proof, proof);
  assert.ok(projectWorld(profile, [{ ...item, summary: 'word '.repeat(150) }]).cards.length);
  assert.throws(() => projectWorld(profile, [], [{ ...table, id: 'a/b' }]), /table/u);
  assert.throws(() => projectWorld(profile, [], [table, table]), /duplicate table/u);
  assert.throws(() => projectWorld(profile, [], [{ ...table, rows: [['a','b','c'.repeat(250000)]] }]), /large/u);
  const base = { tenant: profile.tenant, ring: profile.audience, name: 'Guide', scenes: [] };
  assert.throws(() => projectWorld(profile, [], [], [base]), /empty tour/u);
  for (const seconds of [0, 181, 1.5]) assert.throws(() => projectWorld(profile, [item], [], [
    { ...base, scenes: [{ id: item.id, caption: 'Scene', seconds }] },
  ]), /timing/u);
});
test('a locator covers only the cited excerpt, even when it sits between multibyte characters', () => {
  const excerpt = 'Room 409';
  const prefix = '🌊 ';
  const start = Buffer.byteLength(prefix);
  const partial = { source: { ...source, text: prefix + excerpt + ' 🧭' }, start, end: start + Buffer.byteLength(excerpt) };
  const { cards } = projectWorld(profile, [{ ...item, evidence: [partial] }]);
  assert.equal(cards[0]?.evidence[0]?.digest, sha256(excerpt));
  assert.throws(() => projectWorld(profile, [{ ...item, evidence: [{ ...partial, start: -1 }] }]), /byte range/u);
  assert.throws(() => projectWorld(profile, [{ ...item, evidence: [{ ...partial, end: start }] }]), /byte range/u);
});
test('the directory and row byte ceilings accept their boundaries, never one byte more', () => {
  const directory = (description: string) => projectWorld({ ...profile, intro: { title: 'Note', description } }, []).files.get('world.json') ?? '';
  const description = 'a'.repeat(8193 - Buffer.byteLength(directory('a')));
  assert.equal(Buffer.byteLength(directory(description)), 8192);
  assert.throws(() => directory(description + 'x'), /directory too large/u);
  const value = 'x'.repeat(250000 - 4 - Buffer.byteLength(JSON.stringify(['a','b',''])));
  const atLimit = { ...table, rows: [['a', 'b', value] as const] };
  assert.ok(projectWorld(profile, [], [atLimit]).files.has('api/tables/rooms-0.json'));
  assert.throws(() => projectWorld(profile, [], [{ ...table, rows: [['a', 'b', value + 'x']] }]), /record too large/u);
});
test('empty evidence, invalid snapshots and silent tour edits never count as reviewed', () => {
  assert.throws(() => projectWorld({ ...profile, asOf: '2026-02-30' }, []), /date/u);
  const empty = { ...evidence, source: { ...source, text: '   ' }, end: 3 };
  assert.throws(() => projectWorld(profile, [{ ...item, evidence: [empty] }]), /empty evidence/u);
  const tour = { tenant: profile.tenant, ring: profile.audience, name: 'Review', scenes: [{ id: item.id, caption: 'Test', seconds: 5 }] };
  const a = projectWorld(profile, [item], [], [tour]);
  assert.equal(a.index.entries[0]?.settled, false);
  assert.equal(a.revision.tenant, profile.tenant);
  assert.equal(a.revision.audience, profile.audience);
  assert.ok(a.files.get('index.html')?.includes('"title":"Studio"'));
  assert.deepEqual(worldChanges(a.revision, a).review, []);
  const b = projectWorld(profile, [item], [], [{ ...tour, scenes: [{ id: item.id, caption: 'Revised', seconds: 5 }] }]);
  assert.deepEqual(worldChanges(a.revision, b).review, ['Review']);
});

test('visual showcase extras validate media, freshness, ring isolation, chaos/replay twins, and binary sealing', () => {
  const richItem: WorldInput = {
    ...item,
    beats: { pain: 'Manual chaos', built: 'One-click workflow', outcome: 'Zero drift' },
    media: [
      { kind: 'plate', src: 'media/plate-01.webp', alt: 'System plate', title: 'Overview' },
      { kind: 'capture', src: 'media/cap-01.webp', alt: 'DEV screen', env: 'synthetic-dev', capturedAt: '2026-12-13' },
    ],
    replaces: ['Legacy Tool'],
    quote: { words: 'Keep it simple', speaker: 'Partner' },
    number: '01',
    department: 'Streaming',
    metrics: [{ label: '11 shows · 6 wired', tone: 'live' as const }],
    bullets: ['SiteAlpha 7/8 public in combined shows'],
    specs: ['Hot-standby relay container'],
    replacesDetail: [{ software: 'Restream', price: '$19-$239/mo', verified: true }],
    proofs: [{ label: 'Shows log', ref: 'docs/shows.json' }],
    nextSteps: [{ step: 'Verify fallback latency', owner: 'agent' }],
  };
  const chaos0 = {
    id: 'c1', label: 'Leak test', attack: 'Bad token', wall: 'Gate',
    result: 'Blocked', proofRef: 'test/gate.ts', tone: 'blocked' as const,
  };
  const extras = {
    tenant: 'studio',
    ring: 'client-showcase' as const,
    spatialLayers: [{ id: 'l1', label: 'Core', subtitle: 'Main flow', area: 'Demo', highlights: ['Fast'], diagram: 'media/diag-01.svg' }],
    replay: {
      title: 'Replay', subtitle: 'Steps', badge: 'Synthetic',
      steps: [{ time: '00:00', lane: 'App', title: 'Start', detail: 'Booted cleanly', status: 'ok', media: 'media/plate-01.webp' }],
    },
    chaos: {
      title: 'Walls', subtitle: 'Try it', badge: 'Tested',
      tests: [chaos0],
    },
  };
  const out = projectWorld(profile, [richItem], [table], [], extras);
  assert.ok(out.files.has('api/showcase.json'));
  const xssOut = projectWorld({ ...profile, intro: { title: 'Safe </script><img onerror=1>', description: 'Desc' } }, [richItem]);
  assert.ok(!xssOut.files.get('index.html')?.includes('</script><img onerror=1>'));
  assert.ok(xssOut.files.get('index.html')?.includes('\\u003c/script>'));
  assert.match(worldBrief(out.index, 'Legacy Tool'), /One-click workflow|Legacy Tool/u);
  assert.match(worldBrief(out.index, 'SiteAlpha'), /SiteAlpha/u);
  assert.match(worldBrief(out.index, 'Restream'), /Restream/u);
  assert.match(worldBrief(out.index, 'fallback latency'), /fallback latency/u);
  assert.equal(out.cards[0]?.beats?.outcome, 'Zero drift');
  assert.equal(out.cards[0]?.number, '01');
  assert.equal(out.cards[0]?.bullets?.[0], 'SiteAlpha 7/8 public in combined shows');
  assert.equal(out.cards[0]?.media?.length, 2);
  const hiddenExtras = projectWorld(profile, [richItem], [], [], { ...extras, ring: 'internal' as const });
  assert.equal(hiddenExtras.showcase, null);
  assert.equal(hiddenExtras.files.has('api/showcase.json'), false);
  assert.throws(() => projectWorld(profile, [{
    ...item, media: [{ kind: 'capture', src: 'media/a.webp', alt: 'x', env: 'prod' as 'synthetic-dev', capturedAt: '2026-12-13' }],
  }]), /ineligible capture/u);
  assert.throws(() => projectWorld(profile, [{
    ...item, media: [{ kind: 'plate', src: '../secret.webp', alt: 'x' }],
  }]), /invalid media path/u);
  assert.throws(() => projectWorld(profile, [item], [], [], {
    ...extras, chaos: { ...extras.chaos, tests: [{ ...chaos0, result: 'Mentions other brand' }] },
  }), /denied content/u);
  const binFiles = new Map<string, string | Buffer>([['index.html', 'ok'], ['media/p.webp', Buffer.from([1, 2, 3, 4])]]);
  const e1 = sealWorld(binFiles);
  binFiles.set('media/p.webp', Buffer.from([1, 2, 3, 5]));
  assert.notEqual(sealWorld(binFiles), e1);
});

test('rich multi-column tables emit metadata, shard records safely, enforce clean rules and support proofLedger', () => {
  const richTable = {
    id: 'platforms',
    name: 'Global Platforms',
    group: 'Market',
    description: 'Ranked global network directory',
    source,
    rows: [],
    kpis: [{ label: 'Networks', value: '2', tone: 'live' as const }],
    columns: [
      { key: 'name', label: 'Platform', kind: 'text' as const, sortable: true },
      { key: 'visits', label: 'Monthly Visits', kind: 'number' as const, sortable: true },
      { key: 'status', label: 'Status', kind: 'badge' as const, filterable: true },
      { key: 'notes', label: 'Notes', kind: 'detail' as const },
    ],
    records: [
      { name: 'Alpha', visits: 750000000, status: 'Proven', notes: 'Primary test lane' },
      { name: 'Beta', visits: 400000000, status: 'Wired', notes: '' },
    ],
    defaultSort: { key: 'visits', dir: 'desc' as const },
    timeline: [{ year: '2026', name: 'Alpha', event: 'Verified', note: 'Passed check' }],
  };
  const out = projectWorld(profile, [item], [richTable], [], {
    tenant: 'studio', ring: 'client-showcase',
    proofLedger: {
      title: 'Empire Proofs', subtitle: 'Machine receipts',
      kpis: [{ label: 'Pass rate', value: '100%', tone: 'live' }],
      receipts: [{ id: 'p1', title: 'Suite', category: 'CI', metric: '100/100', status: 'verified', summary: 'Clean', sourceRef: 'ci.json' }],
    },
  });
  const worldMeta = JSON.parse(out.files.get('world.json') ?? '{}');
  assert.equal(worldMeta.tables[0].group, 'Market');
  assert.equal(worldMeta.tables[0].count, 2);
  assert.equal(worldMeta.tables[0].meta, 'api/tables/platforms-meta.json');
  const metaJson = JSON.parse(out.files.get('api/tables/platforms-meta.json') ?? '{}');
  assert.equal(metaJson.columns.length, 4);
  assert.equal(metaJson.defaultSort.key, 'visits');
  assert.equal(metaJson.defaultSort.dir, 'desc');
  assert.equal(metaJson.timeline.length, 1);
  const shard0 = JSON.parse(out.files.get('api/tables/platforms-0.json') ?? '[]');
  assert.equal(shard0[0].name, 'Alpha');
  assert.equal(shard0[0].visits, 750000000);
  assert.ok(out.standalone.includes('"timeline"'));
  assert.ok(out.files.get('api/showcase.json')?.includes('Empire Proofs'));

  const ascTable = { ...richTable, id: 'asc_t', defaultSort: { key: 'name', dir: 'asc' as const } };
  const ascOut = projectWorld(profile, [item], [ascTable]);
  assert.equal(JSON.parse(ascOut.files.get('api/tables/asc_t-meta.json') ?? '{}').defaultSort.dir, 'asc');

  const big = 'z'.repeat(249_990);
  assert.throws(() => projectWorld(profile, [], [{ ...richTable, records: [{ name: big, visits: 1, status: 'ok', notes: '' }] }]), /record too large/u);
  assert.throws(() => projectWorld(profile, [], [{ id: 'no_cols', name: 'No Cols', source, rows: [], records: [{ name: 'a' }] }]), /invalid rich table/u);
  assert.throws(() => projectWorld(profile, [], [{ ...richTable, defaultSort: { key: 'missing' } }]), /invalid table sort/u);
  assert.throws(() => projectWorld(profile, [], [{ ...richTable, records: [{ name: 'other brand', visits: 1, status: 'ok', notes: '' }] }]), /denied content/u);
  assert.throws(() => projectWorld(profile, [], [{ ...richTable, description: 'a'.repeat(250_010) }]), /text too large/u);
  assert.throws(() => projectWorld(profile, [], [{
    ...richTable,
    timeline: Array.from({ length: 4000 }, (_, i) => ({ year: '2026', name: 'Site ' + i, event: 'Event ' + 'x'.repeat(50) })),
  }]), /table metadata too large/u);
});

test('reader HTML enforces 44px tap targets and mobile overflow guards without breaking controls', () => {
  const out = projectWorld(profile, [item], [table]);
  assert.match(out.standalone, /\.icon-btn\{[^}]*min-height:44px;min-width:44px\}/u);
  assert.match(out.standalone, /\.close\{[^}]*min-width:44px;min-height:44px/u);
  assert.match(out.standalone, /\.wt-step\{[^}]*minmax\(0,1fr\)/u);
  assert.match(out.standalone, /\.bullet-list\{[^}]*overflow-wrap:anywhere\}/u);
  assert.match(out.standalone, /@media \(max-width:640px\)\{[\s\S]*?\.top-nav button,[\s\S]*?min-height:44px;min-width:44px;/u);
  assert.match(out.standalone, /@media \(max-width:640px\)\{[\s\S]*?font-size:16px/u);
  assert.match(out.standalone, /id="cmdBtn"/u);
  assert.match(out.standalone, /id="themeBtn"/u);
});
