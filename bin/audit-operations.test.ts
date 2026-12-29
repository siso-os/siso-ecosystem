import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { makeTmp, put } from '../test-support/support.ts';
import { audit, report } from '../test-support/audit.ts';

test('CI separates changes in one package and locks proof reuse on verifier edits', t => {
  const dir = makeTmp(t), first = { id: 'a', files: ['packages/a/a.ts'] };
  const changes = [first, { id: 'b', files: ['packages/b/b.ts'] }];
  assert.deepEqual(audit(dir, 'waves', changes, 0)['waves'], [['a', 'b']]);
  assert.deepEqual(audit(dir, 'waves', [first, { id: 'b', files: ['packages/a/b.ts'] }], 1)['waves'], [['a'], ['b']]);
  assert.equal(audit(dir, 'proof-lock', first.files, 0)['locked'], null);
  const path = 'packages/truth/check.ts';
  assert.equal(audit(dir, 'proof-lock', [...first.files, path], 1)['locked'], path);
});

test('dispatch uses recorded capacity and binary evidence', t => {
  const dir = makeTmp(t);
  const facts = { targetHost: 'worker', model: 'small', briefText: 'run tests', requiredPaths: ['repo'], requiredBins: ['git'],
    paths: ['repo'], bins: ['git'], capacityExit: 0, reasons: [] };
  assert.deepEqual(audit(dir, 'dispatch', facts, 0)['issues'], []);
  assert.partialDeepStrictEqual(audit(dir, 'dispatch', { ...facts, capacityExit: 3, reasons: ['disk-floor'], bins: [] }, 1),
    { issues: [{ code: 'CAPACITY_HOLD', reasons: ['disk-floor'] }, { code: 'REQUIRED_BIN_MISSING' }] });
});

test('cleanup blocks a lease and prekey pressure plans eviction without removing either file', t => {
  const root = makeTmp(t);
  put(root, { 'cache/a': 'one', 'cache/b': 'two' });
  const policy = { root, minAgeMs: 0 }, targets = ['cache'];
  assert.equal(audit(root, 'cleanup', { policy, targets }, 0)['allowedCount'], 1);
  assert.partialDeepStrictEqual(audit(root, 'cleanup', { policy: { ...policy, leasedPaths: targets }, targets }, 1),
    { mode: 'dry-run', candidates: [{ refusals: [{ code: 'LEASED' }] }] });
  const command = ['audit', 'prekeys', 'cache'];
  assert.equal(report(root, [...command, '2'], 0)['keptFiles'], 2);
  assert.partialDeepStrictEqual(report(root, [...command, '1'], 1), { dryRun: true, keptFiles: 1, reclaimedBytes: 3 });
  assert.equal(readFileSync(join(root, 'cache/a'), 'utf8'), 'one');
  assert.equal(readFileSync(join(root, 'cache/b'), 'utf8'), 'two');
});

test('Git ignore rules hide build output and retain sources, including negation', t => {
  const dir = makeTmp(t), spec = { ignored: ['out/log'], tracked: ['out/keep'] };
  assert.deepEqual(audit(dir, 'ignores', { ...spec, rules: 'out/*\n!out/keep' }, 0)['exposed'], []);
  assert.deepEqual(audit(dir, 'ignores', { ...spec, rules: 'out/keep' }, 1), { ok: false, exposed: ['out/log'], hidden: ['out/keep'] });
  assert.deepEqual(audit(dir, 'ignores', { ...spec, rules: '*.tmp' }, 1)['exposed'], ['out/log']);
});

test('worker planning refuses production and chaos validation refuses a public upstream', t => {
  const dir = makeTmp(t), plan = { project: 'demo-lab', name: 'worker', size: '8g', subnet: 'default' };
  assert.partialDeepStrictEqual(audit(dir, 'sandbox', plan, 0), { plan: { networkMode: 'nat', profile: { ramGb: 8 } } });
  assert.match(String(audit(dir, 'sandbox', { ...plan, project: 'demo-prod' }, 1)['reason']), /FORBIDDEN_PROJECT_FENCE/);
  const proxy = { name: 'api', protocol: 'http', listen: 'dev.example.com:8888', upstream: 'api.dev.example.com:80' };
  const scenario = { name: 'pause', proxy, steps: [{ fault: { kind: 'timeout', ms: 20 } }] };
  assert.deepEqual(audit(dir, 'chaos', scenario, 0)['errors'], []);
  assert.match(String(audit(dir, 'chaos', { ...scenario, proxy: { ...proxy, upstream: 'example.org:80' } }, 1)['errors']), /upstream/);
});

test('media-replay verifies clean loopback ingest and catches dropped chunks', t => {
  const dir = makeTmp(t), base = { protocol: 'rtmp', name: 'clip', bytes: 8192, seed: 7 };
  const ok = audit(dir, 'media-replay', base, 0);
  assert.equal(ok['sentBytes'], 8192);
  assert.equal(ok['skippedChunks'], 0);
  const dropped = audit(dir, 'media-replay', { ...base, dropEveryNth: 2 }, 1);
  assert.equal(dropped['ok'], false);
  assert.ok(Number(dropped['skippedChunks']) > 0);
});

test('slo, duty, incident and fault-injection offline audits pass clean inputs and reject violations', t => {
  const dir = makeTmp(t);
  const now = Date.UTC(2030, 0, 2, 12, 0, 0);
  const samples = [
    { atMs: now - 360 * 60_000, total: 1000, bad: 0 },
    { atMs: now - 60_000, total: 1000, bad: 0 },
  ];
  assert.equal(audit(dir, 'slo', { spec: { id: 'api', objective: 0.999 }, samples, nowMs: now }, 0)['status'], 'ok');
  const burning = [
    { atMs: now - 350 * 60_000, total: 1000, bad: 100 },
    { atMs: now - 2 * 60_000, total: 1000, bad: 100 },
  ];
  assert.equal(audit(dir, 'slo', { spec: { id: 'api', objective: 0.999 }, samples: burning, nowMs: now }, 1)['status'], 'page');

  const dutyBase = { timeZone: 'UTC', start: '09:00', end: '17:00', days: [3] };
  assert.equal(audit(dir, 'duty', { ...dutyBase, nowMs: Date.UTC(2030, 0, 2, 10, 0, 0) }, 0)['onDuty'], true);
  assert.equal(audit(dir, 'duty', { ...dutyBase, nowMs: Date.UTC(2030, 0, 2, 20, 0, 0) }, 1)['onDuty'], false);

  const inc = { id: 'inc-7', service: 'checkout', severity: 'warning', startedAtMs: now, summary: 'timeout for alice@example.com' };
  const packed = audit(dir, 'incident', inc, 0)['packet'] as Record<string, unknown>;
  assert.equal(packed['summary'], 'timeout for [email]');
  assert.equal(audit(dir, 'incident', { ...inc, extraSecret: 'oops' }, 1)['ok'], false);

  const atomic = audit(dir, 'fault-injection', { mode: 'atomic' }, 0);
  assert.equal(atomic['schema'], 'siso.chaos-report/1');
  assert.equal(atomic['profilesPassed'], 6);
  const broken = audit(dir, 'fault-injection', { mode: 'non-atomic', profiles: ['partial-write-crash'] }, 1);
  assert.equal(broken['profilesPassed'], 0);

  const cleanProduct = {
    contentDistribution: {
      siteOrigin: 'https://shop.example.com',
      pages: [{
        path: '/',
        title: 'Example Store — Fresh Coffee Roasters',
        description: 'Direct-trade roasted coffee beans delivered fresh across Europe.',
        canonicalUrl: 'https://shop.example.com/',
        openGraph: {
          title: 'Example Store',
          description: 'Direct-trade roasted coffee beans delivered fresh.',
          image: 'https://shop.example.com/images/og.png',
        },
        links: ['/pricing'],
        assets: ['/images/og.png'],
      }, {
        path: '/pricing',
        title: 'Pricing Plans — Example Store',
        description: 'Transparent subscription and single-bag pricing with upfront shipping.',
        canonicalUrl: 'https://shop.example.com/pricing',
        openGraph: {
          title: 'Pricing Plans',
          description: 'Transparent subscription pricing.',
          image: 'https://shop.example.com/images/og.png',
        },
      }],
      knownAssets: ['/images/og.png'],
      robotsTxt: 'User-agent: *\nAllow: /\nSitemap: https://shop.example.com/sitemap.xml\n',
      sitemapXml: '<urlset><url><loc>https://shop.example.com/</loc></url><url><loc>https://shop.example.com/pricing</loc></url></urlset>',
    },
    analytics: {
      schemas: [
        { name: 'cart.viewed', version: 1, properties: { itemCount: { type: 'integer', required: true } } },
        { name: 'checkout.completed', version: 1, properties: { totalMinor: { type: 'integer', required: true } } },
      ],
      events: [
        { eventName: 'cart.viewed', eventVersion: 1, timestampUtc: '2026-12-29T10:00:00Z', sessionId: 's1', properties: { itemCount: 2 } },
        { eventName: 'checkout.completed', eventVersion: 1, timestampUtc: '2026-12-29T10:01:00Z', sessionId: 's1', properties: { totalMinor: 2400 } },
      ],
      funnels: [{ name: 'purchase', steps: ['cart.viewed', 'checkout.completed'] }],
    },
    localization: {
      referenceLocale: 'en',
      dictionaries: {
        en: { greeting: 'Hello {name}', items: '{count} items' },
        es: { greeting: 'Hola {name}', items: '{count} artículos' },
      },
    },
    regulatedTrades: {
      items: [{
        id: 'bag-250g',
        name: 'Single Origin Roast 250g',
        vertical: 'consumer-goods',
        pricing: {
          currency: 'EUR',
          advertisedTotalMinor: 1500,
          finalTotalMinor: 1500,
          taxDisclosed: true,
          unitPriceDisclosed: true,
          unitLabel: 'per 250g',
          lines: [
            { label: 'Coffee 250g', amountMinor: 1250, kind: 'base', disclosedUpfront: true },
            { label: 'VAT 20%', amountMinor: 250, kind: 'tax', disclosedUpfront: true },
          ],
        },
        cancellationPolicyUrl: 'https://shop.example.com/cancellation',
        refundPolicyUrl: 'https://shop.example.com/refunds',
        statutoryDisclaimers: ['Covered by a 14-day statutory consumer rights cooling-off guarantee.'],
      }],
    },
  };
  const prodOk = audit(dir, 'product', cleanProduct, 0);
  assert.equal(prodOk['schema'], 'siso.product-integrity/1');
  assert.equal(prodOk['verdict'], 'ALLOW');
  const prodBad = audit(dir, 'product', {
    ...cleanProduct,
    analytics: {
      ...cleanProduct.analytics,
      events: [{
        eventName: 'cart.viewed',
        eventVersion: 1,
        timestampUtc: '2026-12-29T10:00:00Z',
        properties: { itemCount: 1, email: 'leak@example.com' },
      }],
    },
  }, 1);
  assert.equal(prodBad['verdict'], 'BLOCK');
});
