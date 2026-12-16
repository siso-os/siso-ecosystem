// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  checkMedia, cleanTableColumns, cleanTableKpis, cleanTableRecord,
  cleanTimeline, projectCardVisuals, projectProofLedger, projectShowcase, safeMedia,
} from './world-visuals.ts';
import type { VisualChecks, WorldExtras, WorldMedia, WorldTableColumn } from './world-visuals.ts';

function makeChecks(overrides: Partial<VisualChecks> = {}): VisualChecks {
  const demand: VisualChecks['demand'] = (cond, reason) => {
    if (!cond) throw new Error('Knowledge projection refused: ' + reason);
  };
  const date: VisualChecks['date'] = (day) => {
    const n = Date.parse(day + 'T00:00:00Z');
    demand(/^\d{4}-\d{2}-\d{2}$/.test(day) && Number.isFinite(n), 'invalid date');
    return n;
  };
  const clean: VisualChecks['clean'] = (text) => {
    demand(typeof text === 'string' && text.trim().length > 0, 'missing text');
    demand(!text.toLowerCase().includes('forbidden'), 'denied content');
    return text.trim();
  };
  return {
    asOf: '2026-12-14',
    clean,
    demand,
    date,
    visible: (src) => src.tenant === 'acme' && (src.ring === 'public' || src.ring === 'client-showcase'),
    ...overrides,
  };
}

test('safeMedia enforces relative media paths and rejects dot segments or external URLs', () => {
  const ck = makeChecks();
  assert.equal(safeMedia('media/plate-01.webp', ck), 'media/plate-01.webp');
  assert.equal(safeMedia('img/diagrams/d1.svg', ck), 'img/diagrams/d1.svg');
  assert.equal(safeMedia('World-30s.mp4', ck), 'World-30s.mp4');
  for (const bad of ['../evil.webp', 'media/.hidden.webp', 'https://example.com/a.webp', 'media/bad.exe', 'media/forbidden.webp']) {
    assert.throws(() => safeMedia(bad, ck), /invalid media path|denied content/u, bad);
  }
});

test('checkMedia validates kinds, optional fields, synthetic-dev freshness and sha256 hashes', () => {
  const ck = makeChecks();
  const hash = 'a'.repeat(64);
  const minimalPlate = checkMedia({ kind: 'plate', src: 'media/p.webp', alt: 'Plate alt' }, ck);
  assert.deepEqual(minimalPlate, {
    kind: 'plate', src: 'media/p.webp', alt: 'Plate alt',
    title: undefined, caption: undefined, env: undefined, capturedAt: undefined, sha256: undefined,
  });

  const cap0 = checkMedia({
    kind: 'capture', src: 'media/c.webp', alt: 'Cap', title: 'Cap title', caption: 'Cap caption',
    env: 'synthetic-dev', capturedAt: '2026-12-14', sha256: hash,
  }, ck);
  assert.equal(cap0.title, 'Cap title');
  assert.equal(cap0.caption, 'Cap caption');
  assert.equal(cap0.sha256, hash);

  const cap30 = checkMedia({
    kind: 'capture', src: 'media/c.webp', alt: 'Boundary 30d',
    env: 'synthetic-dev', capturedAt: '2026-11-14',
  }, ck);
  assert.equal(cap30.capturedAt, '2026-11-14');

  assert.throws(() => checkMedia({ kind: 'bad' as WorldMedia['kind'], src: 'media/c.webp', alt: 'x' }, ck), /invalid media kind/u);
  const badCases: readonly WorldMedia[] = [
    { kind: 'capture', src: 'media/c.webp', alt: 'x', env: 'illustration', capturedAt: '2026-12-13' },
    { kind: 'capture', src: 'media/c.webp', alt: 'x', env: 'synthetic-dev' },
    { kind: 'capture', src: 'media/c.webp', alt: 'x', env: 'synthetic-dev', capturedAt: '2026-11-13' },
    { kind: 'capture', src: 'media/c.webp', alt: 'x', env: 'synthetic-dev', capturedAt: '2026-12-15' },
    { kind: 'capture', src: 'media/c.webp', alt: 'x', env: 'synthetic-dev', capturedAt: '2026-12-13', sha256: 'not-hex' },
    { kind: 'plate', src: 'media/p.webp', alt: 'ok', title: 'forbidden title' },
    { kind: 'plate', src: 'media/p.webp', alt: 'ok', caption: 'forbidden caption' },
  ];
  for (const item of badCases) assert.throws(() => checkMedia(item, ck), /Knowledge projection refused/u);
});

test('projectCardVisuals omits unset optional keys and cleans populated visuals', () => {
  const ck = makeChecks();
  assert.deepEqual(projectCardVisuals({}, ck), {});
  const full = projectCardVisuals({
    number: '01',
    department: 'Broadcast',
    beats: { pain: 'Slow ops', built: 'Fast relay', outcome: 'Clean shifts' },
    media: [{ kind: 'card', src: 'media/card.webp', alt: 'Card art' }],
    replaces: ['Legacy A', 'Legacy B'],
    quote: { words: 'One press is all it takes', speaker: 'Lead' },
    metrics: [{ label: '6 wired', tone: 'live' }, { label: '2 proven' }],
    bullets: ['Starts all chosen sites at once', 'Logs per-site outcomes'],
    specs: ['Per-creator relay container', '2s level-triggered controller'],
    replacesDetail: [
      { software: 'Legacy A', price: '$19-$239/mo', caveat: 'Adult policy unstated', verified: true },
      { software: 'Legacy B' },
    ],
    proofs: [{ label: 'Show log', ref: 'docs/shows.json' }],
    nextSteps: [
      { step: 'Fix site drop', owner: 'agent', blocker: 'Needs test' },
      { step: 'Verify' },
    ],
  }, ck);
  assert.deepEqual(full, {
    number: '01',
    department: 'Broadcast',
    beats: { pain: 'Slow ops', built: 'Fast relay', outcome: 'Clean shifts' },
    media: [{
      kind: 'card', src: 'media/card.webp', alt: 'Card art',
      title: undefined, caption: undefined, env: undefined, capturedAt: undefined, sha256: undefined,
    }],
    replaces: ['Legacy A', 'Legacy B'],
    quote: { words: 'One press is all it takes', speaker: 'Lead' },
    metrics: [{ label: '6 wired', tone: 'live' }, { label: '2 proven', tone: undefined }],
    bullets: ['Starts all chosen sites at once', 'Logs per-site outcomes'],
    specs: ['Per-creator relay container', '2s level-triggered controller'],
    replacesDetail: [
      { software: 'Legacy A', price: '$19-$239/mo', caveat: 'Adult policy unstated', verified: true },
      { software: 'Legacy B', price: undefined, caveat: undefined, verified: undefined },
    ],
    proofs: [{ label: 'Show log', ref: 'docs/shows.json' }],
    nextSteps: [
      { step: 'Fix site drop', owner: 'agent', blocker: 'Needs test' },
      { step: 'Verify', owner: undefined, blocker: undefined },
    ],
  });
  assert.throws(() => projectCardVisuals({ metrics: [{ label: 'bad', tone: 'nope' as 'live' }] }, ck), /invalid metric tone/u);
  assert.throws(() => projectCardVisuals({ number: 'forbidden' }, ck), /denied content/u);
  assert.throws(() => projectCardVisuals({ department: 'forbidden' }, ck), /denied content/u);
  assert.throws(() => projectCardVisuals({ bullets: ['forbidden'] }, ck), /denied content/u);
  assert.throws(() => projectCardVisuals({ specs: ['forbidden'] }, ck), /denied content/u);
  assert.throws(() => projectCardVisuals({ replacesDetail: [{ software: 'ok', price: 'forbidden' }] }, ck), /denied content/u);
  assert.throws(() => projectCardVisuals({ proofs: [{ label: 'ok', ref: 'forbidden' }] }, ck), /denied content/u);
  assert.throws(() => projectCardVisuals({ nextSteps: [{ step: 'ok', owner: 'forbidden' }] }, ck), /denied content/u);
  assert.throws(() => projectCardVisuals({ beats: { pain: 'forbidden', built: 'b', outcome: 'o' } }, ck), /denied content/u);
  assert.throws(() => projectCardVisuals({ replaces: ['forbidden'] }, ck), /denied content/u);
  assert.throws(() => projectCardVisuals({ quote: { words: 'ok', speaker: 'forbidden' } }, ck), /denied content/u);
  const capped = projectCardVisuals({
    metrics: Array.from({ length: 12 }, (_, i) => ({ label: 'M' + i })),
    bullets: Array.from({ length: 12 }, (_, i) => 'B' + i),
    specs: Array.from({ length: 12 }, (_, i) => 'S' + i),
    replacesDetail: Array.from({ length: 12 }, (_, i) => ({ software: 'R' + i })),
    proofs: Array.from({ length: 12 }, (_, i) => ({ label: 'P' + i, ref: 'ref/' + i })),
    nextSteps: Array.from({ length: 12 }, (_, i) => ({ step: 'N' + i })),
  }, ck);
  assert.equal(capped.metrics?.length, 4);
  assert.equal(capped.bullets?.length, 8);
  assert.equal(capped.specs?.length, 10);
  assert.equal(capped.replacesDetail?.length, 10);
  assert.equal(capped.proofs?.length, 10);
  assert.equal(capped.nextSteps?.length, 6);
});

test('projectShowcase enforces ring visibility, cleans every showcase collection and validates tones', () => {
  const ck = makeChecks();
  assert.equal(projectShowcase(undefined, ck), null);
  assert.equal(projectShowcase({ tenant: 'acme', ring: 'internal' }, ck), null);
  assert.equal(projectShowcase({ tenant: 'other', ring: 'public' }, ck), null);

  const empty = projectShowcase({ tenant: 'acme', ring: 'client-showcase' }, ck);
  assert.deepEqual(empty, {
    spatialLayers: [], walkthrough: [], siteMatrix: [], tierConfig: [],
    plates: [], captures: [], diagrams: [],
    replay: null, chaos: null, worldMap: null, highlights: [], films: [], proofLedger: null,
  });

  const fullExtras: WorldExtras = {
    tenant: 'acme',
    ring: 'client-showcase',
    walkthrough: [
      {
        step: '01', shortLabel: 'Machine', title: 'One press everywhere', badge: 'Live', tone: 'live',
        bullets: ['5 live systems', '18 built on DEV'], limit: 'DEV shadow only',
        media: { kind: 'diagram', src: 'media/d1.svg', alt: 'Diagram 1' },
        relatedMedia: [{ kind: 'capture', src: 'media/c1.webp', alt: 'Cap 1', env: 'synthetic-dev', capturedAt: '2026-12-12' }],
        actionLabel: 'Inspect specs', filterArea: 'Core', filterStatus: 'reported',
      },
      {
        step: '02', shortLabel: 'Walls', title: 'Safety walls', bullets: ['Zero leaks'],
        media: { kind: 'diagram', src: 'media/d2.svg', alt: 'Diagram 2' },
      },
    ],
    siteMatrix: [
      { name: 'Site Alpha', status: 'proven', result: '7/8 shows public', note: 'Fastest room open' },
      { name: 'Site Beta', status: 'wired', result: 'Adapter wired' },
    ],
    tierConfig: [
      { status: 'reported', title: 'Tier 1: Live', subtitle: 'In active use', defaultCollapsed: false },
      { status: 'planned', title: 'Tier 4: Planned', defaultCollapsed: true },
    ],
    spatialLayers: [
      {
        id: 'l1', label: 'Broadcast', subtitle: 'Relay core', area: 'Core',
        badge: 'Live', tone: 'live', highlights: ['Clean lane'],
        diagram: 'media/d1.svg', plate: 'media/p1.webp',
      },
      { id: 'l2', label: 'Base', subtitle: 'Foundation', area: 'Base', highlights: ['Guarded'] },
    ],
    plates: [{ kind: 'plate', src: 'media/p1.webp', alt: 'Plate' }],
    captures: [{ kind: 'capture', src: 'media/c1.webp', alt: 'Cap', env: 'synthetic-dev', capturedAt: '2026-12-10' }],
    diagrams: [{ id: 'd1', src: 'media/d1.svg', title: 'Flow', subtitle: 'Clear flow', alt: 'Flow diagram' }],
    replay: {
      title: 'Replay', subtitle: 'End to end', badge: 'Synthetic',
      steps: [
        { time: '00:00', lane: 'Room', title: 'Start', detail: 'Check', status: 'ok', metric: '0 ms', media: 'media/p1.webp' },
        { time: '00:10', lane: 'Desk', title: 'Alert', detail: 'Ping', status: 'warn' },
      ],
    },
    chaos: {
      title: 'Walls', subtitle: 'Negative controls', badge: 'Tested',
      tests: [{
        id: 't1', label: 'Push to prod', attack: 'Overwrite', wall: 'Hard wall',
        result: 'Blocked cleanly', proofRef: 'Guard 1', tone: 'blocked',
      }],
    },
    worldMap: {
      title: 'Global Map', subtitle: 'All regions', viewBox: [0, 0, 100, 50],
      rows: [[10, [[0, 20]]]], tableId: 'platforms', focusLabel: 'Core Vertical', focusTerms: ['live'],
      markers: [{ code: 'US', name: 'United States', count: 40, x: 25, y: 20, availCount: 120 }],
    },
    highlights: [
      { value: '5', label: 'Live', tone: 'live', filterStatus: 'reported' },
      { value: '193', label: 'Countries' },
    ],
    films: [
      { label: 'Pitch', duration: '0:30', src: 'World-30s.mp4', poster: 'media/p1.webp' },
      { label: 'Walk', duration: '2:00', src: 'World-120s.mp4' },
    ],
    proofLedger: {
      title: 'Verified Ledger', subtitle: 'Machine receipts',
      kpis: [{ label: 'Tests', value: '24,167', tone: 'live' }, { label: 'Scars', value: '234' }],
      thesis: [{
        id: 't1', eyebrow: 'Scale', title: 'Core thesis', stat: '88.6%',
        summary: 'Verified network share', bullets: ['First bullet'], sourceRef: 'metrics.json',
      }],
      receipts: [{
        id: 'r1', title: 'Security suite', category: 'Security', metric: '15,467 / 15,467',
        status: 'verified', verifiedAt: '2026-12-14', summary: 'Zero failures',
        details: ['63 policies'], sourceRef: 'RECEIPT.json', note: 'Bare metal',
      }],
    },
  };

  const out = projectShowcase(fullExtras, ck);
  assert.deepEqual(out, {
    spatialLayers: [
      {
        id: 'l1', label: 'Broadcast', subtitle: 'Relay core', area: 'Core',
        badge: 'Live', tone: 'live', highlights: ['Clean lane'],
        diagram: 'media/d1.svg', plate: 'media/p1.webp',
      },
      {
        id: 'l2', label: 'Base', subtitle: 'Foundation', area: 'Base',
        badge: undefined, tone: undefined, highlights: ['Guarded'],
        diagram: undefined, plate: undefined,
      },
    ],
    walkthrough: [
      {
        step: '01', shortLabel: 'Machine', title: 'One press everywhere', badge: 'Live', tone: 'live',
        bullets: ['5 live systems', '18 built on DEV'], limit: 'DEV shadow only',
        media: {
          kind: 'diagram', src: 'media/d1.svg', alt: 'Diagram 1',
          title: undefined, caption: undefined, env: undefined, capturedAt: undefined, sha256: undefined,
        },
        relatedMedia: [{
          kind: 'capture', src: 'media/c1.webp', alt: 'Cap 1',
          title: undefined, caption: undefined, env: 'synthetic-dev', capturedAt: '2026-12-12', sha256: undefined,
        }],
        actionLabel: 'Inspect specs', filterArea: 'Core', filterStatus: 'reported',
      },
      {
        step: '02', shortLabel: 'Walls', title: 'Safety walls', badge: undefined, tone: undefined,
        bullets: ['Zero leaks'], limit: undefined,
        media: {
          kind: 'diagram', src: 'media/d2.svg', alt: 'Diagram 2',
          title: undefined, caption: undefined, env: undefined, capturedAt: undefined, sha256: undefined,
        },
        relatedMedia: [],
        actionLabel: undefined, filterArea: undefined, filterStatus: undefined,
      },
    ],
    siteMatrix: [
      { name: 'Site Alpha', status: 'proven', result: '7/8 shows public', note: 'Fastest room open' },
      { name: 'Site Beta', status: 'wired', result: 'Adapter wired', note: undefined },
    ],
    tierConfig: [
      { status: 'reported', title: 'Tier 1: Live', subtitle: 'In active use', defaultCollapsed: false },
      { status: 'planned', title: 'Tier 4: Planned', subtitle: undefined, defaultCollapsed: true },
    ],
    plates: [{
      kind: 'plate', src: 'media/p1.webp', alt: 'Plate',
      title: undefined, caption: undefined, env: undefined, capturedAt: undefined, sha256: undefined,
    }],
    captures: [{
      kind: 'capture', src: 'media/c1.webp', alt: 'Cap',
      title: undefined, caption: undefined, env: 'synthetic-dev', capturedAt: '2026-12-10', sha256: undefined,
    }],
    diagrams: [{ id: 'd1', src: 'media/d1.svg', title: 'Flow', subtitle: 'Clear flow', alt: 'Flow diagram' }],
    replay: {
      title: 'Replay', subtitle: 'End to end', badge: 'Synthetic',
      steps: [
        { time: '00:00', lane: 'Room', title: 'Start', detail: 'Check', status: 'ok', metric: '0 ms', media: 'media/p1.webp' },
        { time: '00:10', lane: 'Desk', title: 'Alert', detail: 'Ping', status: 'warn', metric: undefined, media: undefined },
      ],
    },
    chaos: {
      title: 'Walls', subtitle: 'Negative controls', badge: 'Tested',
      tests: [{
        id: 't1', label: 'Push to prod', attack: 'Overwrite', wall: 'Hard wall',
        result: 'Blocked cleanly', proofRef: 'Guard 1', tone: 'blocked',
      }],
    },
    worldMap: {
      title: 'Global Map', subtitle: 'All regions', viewBox: [0, 0, 100, 50],
      rows: [[10, [[0, 20]]]], tableId: 'platforms', focusLabel: 'Core Vertical', focusTerms: ['live'],
      markers: [{ code: 'US', name: 'United States', count: 40, x: 25, y: 20, availCount: 120 }],
    },
    highlights: [
      { value: '5', label: 'Live', tone: 'live', filterStatus: 'reported' },
      { value: '193', label: 'Countries', tone: undefined, filterStatus: undefined },
    ],
    films: [
      { label: 'Pitch', duration: '0:30', src: 'World-30s.mp4', poster: 'media/p1.webp' },
      { label: 'Walk', duration: '2:00', src: 'World-120s.mp4', poster: undefined },
    ],
    proofLedger: {
      title: 'Verified Ledger', subtitle: 'Machine receipts',
      kpis: [{ label: 'Tests', value: '24,167', tone: 'live' }, { label: 'Scars', value: '234', tone: undefined }],
      thesis: [{
        id: 't1', eyebrow: 'Scale', title: 'Core thesis', stat: '88.6%',
        summary: 'Verified network share', bullets: ['First bullet'], sourceRef: 'metrics.json',
      }],
      receipts: [{
        id: 'r1', title: 'Security suite', category: 'Security', metric: '15,467 / 15,467',
        status: 'verified', verifiedAt: '2026-12-14', summary: 'Zero failures',
        details: ['63 policies'], sourceRef: 'RECEIPT.json', note: 'Bare metal',
      }],
    },
  });

  const mapNoTable = projectShowcase({
    tenant: 'acme', ring: 'public',
    worldMap: { title: 'Map', subtitle: 'Sub', viewBox: [0, 0, 10, 10], rows: [], markers: [] },
  }, ck);
  assert.equal(mapNoTable?.worldMap?.tableId, undefined);

  assert.throws(() => projectShowcase({
    tenant: 'acme', ring: 'public',
    chaos: {
      title: 'W', subtitle: 'S', badge: 'B',
      tests: [{ id: 'x', label: 'l', attack: 'a', wall: 'w', result: 'r', proofRef: 'p', tone: 'bad' as 'blocked' }],
    },
  }, ck), /invalid chaos tone/u);

  assert.throws(() => projectShowcase({
    tenant: 'acme', ring: 'public',
    walkthrough: [{
      step: '01', shortLabel: 'A', title: 'T', tone: 'bad' as 'live', bullets: ['ok'],
      media: { kind: 'diagram', src: 'media/d.svg', alt: 'a' },
    }],
  }, ck), /invalid walkthrough tone/u);
  assert.throws(() => projectShowcase({
    tenant: 'acme', ring: 'public',
    walkthrough: [{
      step: '01', shortLabel: 'A', title: 'T', filterStatus: 'bad' as 'reported', bullets: ['ok'],
      media: { kind: 'diagram', src: 'media/d.svg', alt: 'a' },
    }],
  }, ck), /invalid walkthrough status/u);
  assert.throws(() => projectShowcase({
    tenant: 'acme', ring: 'public',
    siteMatrix: [{ name: 'X', status: 'bad' as 'proven', result: 'ok' }],
  }, ck), /invalid site status/u);
  assert.throws(() => projectShowcase({
    tenant: 'acme', ring: 'public',
    tierConfig: [{ status: 'bad' as 'reported', title: 'T' }],
  }, ck), /invalid tier status/u);

  for (const fieldMut of [
    { spatialLayers: [{ id: 'forbidden', label: 'l', subtitle: 's', area: 'a', highlights: ['h'] }] },
    { spatialLayers: [{ id: 'l', label: 'l', subtitle: 's', area: 'a', highlights: ['forbidden'] }] },
    { diagrams: [{ id: 'd', src: 'media/d.svg', title: 't', subtitle: 'forbidden', alt: 'a' }] },
    { replay: { title: 'forbidden', subtitle: 's', badge: 'b', steps: [] } },
    { replay: { title: 't', subtitle: 's', badge: 'b', steps: [{ time: '0', lane: 'l', title: 't', detail: 'forbidden', status: 'ok' }] } },
    { chaos: { title: 't', subtitle: 'forbidden', badge: 'b', tests: [] } },
    { worldMap: { title: 'forbidden', subtitle: 's', viewBox: [0, 0, 1, 1] as const, rows: [], markers: [] } },
    { worldMap: { title: 't', subtitle: 's', viewBox: [0, 0, 1, 1] as const, rows: [], markers: [{ code: 'US', name: 'forbidden', count: 1, x: 0, y: 0 }] } },
    { highlights: [{ value: '1', label: 'forbidden' }] },
    { films: [{ label: 'forbidden', duration: '0:30', src: 'World-30s.mp4' }] },
  ] as const) {
    assert.throws(() => projectShowcase({ tenant: 'acme', ring: 'public', ...fieldMut }, ck), /denied content/u);
  }
});

test('rich table helpers and proof ledger validate columns, records, timelines, caps and statuses', () => {
  const ck = makeChecks();
  assert.deepEqual(cleanTableKpis(undefined, ck), []);
  const kpis = cleanTableKpis(Array.from({ length: 12 }, (_, i) => ({ label: 'K' + i, value: String(i), tone: 'live' as const })), ck);
  assert.equal(kpis.length, 8);
  assert.throws(() => cleanTableKpis([{ label: 'bad', value: '1', tone: 'bad' as 'live' }], ck), /invalid kpi tone/u);

  const cols = cleanTableColumns([
    { key: 'name', label: 'Name', kind: 'text', sortable: true },
    { key: 'score', label: 'Score', kind: 'number', filterable: false },
    { key: 'tags', label: 'Tags', kind: 'tags' },
  ], ck);
  assert.equal(cols.length, 3);
  assert.equal(cols[0]?.sortable, true);
  assert.equal(cols[1]?.filterable, false);
  assert.equal(cols[2]?.sortable, undefined);
  assert.throws(() => cleanTableColumns([], ck), /invalid table columns/u);
  const tooMany: WorldTableColumn[] = Array.from({ length: 41 }, (_, i) => ({ key: 'c' + i, label: 'C' + i }));
  assert.throws(() => cleanTableColumns(tooMany, ck), /invalid table columns/u);
  assert.throws(() => cleanTableColumns([{ key: 'bad key', label: 'X' }], ck), /invalid table column/u);
  assert.throws(() => cleanTableColumns([{ key: 'dup', label: 'A' }, { key: 'dup', label: 'B' }], ck), /invalid table column/u);
  assert.throws(() => cleanTableColumns([{ key: 'k', label: 'A', kind: 'nope' as 'text' }], ck), /invalid column kind/u);

  const rec = cleanTableRecord({ name: 'Alpha', empty: '   ', visits: 1200, live: true, tags: ['one', 'two'] }, ck);
  assert.deepEqual(rec, { name: 'Alpha', empty: '', visits: 1200, live: true, tags: ['one', 'two'] });
  assert.throws(() => cleanTableRecord({ 'bad key': 'x' }, ck), /invalid table column/u);
  assert.throws(() => cleanTableRecord({ name: 'forbidden' }, ck), /denied content/u);
  assert.throws(() => cleanTableRecord({ visits: Number.POSITIVE_INFINITY }, ck), /invalid table value/u);
  assert.throws(() => cleanTableRecord(JSON.parse('{"bad":null}'), ck), /invalid table value/u);
  assert.throws(() => cleanTableRecord({ tags: ['ok', 'forbidden'] }, ck), /denied content/u);

  assert.deepEqual(cleanTimeline(undefined, ck), []);
  assert.deepEqual(cleanTimeline([{ year: '2026', name: 'Site', event: 'Launch', note: 'Live' }, { year: '2025', name: 'B', event: 'Closed' }], ck), [
    { year: '2026', name: 'Site', event: 'Launch', note: 'Live' },
    { year: '2025', name: 'B', event: 'Closed', note: undefined },
  ]);

  assert.equal(projectProofLedger(undefined, ck), null);
  const cappedLedger = projectProofLedger({
    title: 'Ledger', subtitle: 'Sub', kpis: [{ label: 'A', value: '1' }],
    thesis: Array.from({ length: 15 }, (_, i) => ({
      id: 't' + i, eyebrow: 'E', title: 'T' + i, stat: '10%', summary: 'S',
      bullets: Array.from({ length: 10 }, (__, j) => 'B' + j),
    })),
    receipts: Array.from({ length: 45 }, (_, i) => ({
      id: 'r' + i, title: 'R' + i, category: 'Cat', metric: '100%', status: 'passing' as const,
      summary: 'Sum', details: Array.from({ length: 12 }, (__, j) => 'D' + j), sourceRef: 'ref/' + i,
    })),
  }, ck);
  assert.equal(cappedLedger?.thesis.length, 12);
  assert.equal(cappedLedger?.thesis[0]?.bullets.length, 8);
  assert.equal(cappedLedger?.thesis[0]?.sourceRef, undefined);
  assert.equal(cappedLedger?.receipts.length, 40);
  assert.equal(cappedLedger?.receipts[0]?.details.length, 10);
  assert.equal(cappedLedger?.receipts[0]?.verifiedAt, undefined);
  assert.equal(cappedLedger?.receipts[0]?.note, undefined);
  assert.throws(() => projectProofLedger({
    title: 'L', subtitle: 'S', kpis: [],
    receipts: [{ id: 'r', title: 'R', category: 'C', metric: '1', status: 'bad' as 'verified', summary: 'S', sourceRef: 'ref' }],
  }, ck), /invalid proof status/u);
});
