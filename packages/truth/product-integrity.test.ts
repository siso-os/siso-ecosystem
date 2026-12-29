// Planted-fault & clean regression suite for Business & Product Integrity Gate (packages/truth/product-integrity.ts).
// Covers all 4 product-layer gates: content-distribution, analytics, localization, regulated-trades, plus unified & parser checks.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  PRODUCT_INTEGRITY_SCHEMA,
  auditAnalyticsContract,
  auditContentDistribution,
  auditLocalizationParity,
  auditProductIntegrity,
  auditRegulatedTrades,
  parseProductIntegrityJson,
  type AnalyticsContractInput,
  type ContentDistributionInput,
  type LocalizationParityInput,
  type RegulatedTradesInput,
} from './product-integrity.ts';

function mustAt<T>(items: readonly T[], index: number): T {
  const item = items[index];
  assert.ok(item !== undefined, `expected fixture item at index ${index}`);
  return item;
}

function cleanContentInput(): ContentDistributionInput {
  return {
    siteOrigin: 'https://acme.example.com',
    pages: [
      {
        path: '/',
        html: [
          '<!doctype html><html><head>',
          '<title>Acme Commerce — Fast Cloud Storefront</title>',
          '<meta name="description" content="Build reliable multi-region storefronts with deterministic checks.">',
          '<link rel="canonical" href="https://acme.example.com/">',
          '<meta property="og:title" content="Acme Commerce">',
          '<meta property="og:description" content="Reliable multi-region storefronts.">',
          '<meta property="og:image" content="https://acme.example.com/assets/og-home.png">',
          '</head><body>',
          '<a href="/pricing">Pricing</a><img src="/assets/hero.webp">',
          '</body></html>',
        ].join(''),
      },
      {
        path: '/pricing',
        title: 'Pricing Plans — Acme Commerce',
        description: 'Clear monthly pricing with zero hidden fees and instant cancellation.',
        canonicalUrl: 'https://acme.example.com/pricing',
        openGraph: {
          title: 'Acme Pricing',
          description: 'Clear monthly pricing with zero hidden fees.',
          image: 'https://acme.example.com/assets/og-pricing.png',
        },
        links: ['/', '/docs'],
        assets: ['/assets/og-pricing.png'],
      },
    ],
    knownRoutes: ['/docs'],
    knownAssets: ['/assets/og-home.png', '/assets/og-pricing.png', '/assets/hero.webp'],
    robotsTxt: 'User-agent: *\nAllow: /\nDisallow: /admin\nSitemap: https://acme.example.com/sitemap.xml\n',
    sitemapXml: [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<urlset>',
      '  <url><loc>https://acme.example.com/</loc></url>',
      '  <url><loc>https://acme.example.com/pricing</loc></url>',
      '</urlset>',
    ].join('\n'),
  };
}

function cleanAnalyticsInput(): AnalyticsContractInput {
  return {
    schemas: [
      {
        name: 'page.viewed',
        version: 1,
        properties: {
          route: { type: 'string', required: true },
          locale: { type: 'enum', required: true, enumValues: ['en', 'vi', 'es'] },
        },
      },
      {
        name: 'cart.added',
        version: 1,
        properties: {
          skuId: { type: 'string', required: true },
          quantity: { type: 'integer', required: true },
        },
      },
      {
        name: 'checkout.paid',
        version: 2,
        properties: {
          totalMinor: { type: 'integer', required: true },
          currency: { type: 'enum', required: true, enumValues: ['USD', 'EUR', 'VND'] },
          promoApplied: { type: 'boolean' },
        },
      },
    ],
    events: [
      {
        eventName: 'page.viewed',
        eventVersion: 1,
        timestampUtc: '2026-12-29T12:00:00Z',
        sessionId: 'sess-001',
        userId: 'usr_9f8a7b6c',
        properties: { route: '/pricing', locale: 'en' },
      },
      {
        eventName: 'cart.added',
        eventVersion: 1,
        timestampUtc: '2026-12-29T12:01:00Z',
        sessionId: 'sess-001',
        userId: 'usr_9f8a7b6c',
        properties: { skuId: 'sku-pro-1', quantity: 2 },
      },
      {
        eventName: 'checkout.paid',
        eventVersion: 2,
        timestampUtc: '2026-12-29T12:02:30.250Z',
        sessionId: 'sess-001',
        userId: 'usr_9f8a7b6c',
        properties: { totalMinor: 4900, currency: 'USD', promoApplied: false },
      },
    ],
    funnels: [
      { name: 'browse_to_pay', steps: ['page.viewed', 'cart.added', 'checkout.paid'] },
    ],
  };
}

function cleanLocalizationInput(): LocalizationParityInput {
  return {
    referenceLocale: 'en',
    requiredLocales: ['en', 'vi', 'es'],
    dictionaries: {
      en: {
        'nav.home': 'Home',
        'cart.summary': 'You have {count} items for {customer}',
        'checkout.cta': 'Pay {{total}} now',
      },
      vi: {
        'nav.home': 'Trang chủ',
        'cart.summary': 'Bạn có {count} sản phẩm cho {customer}',
        'checkout.cta': 'Thanh toán {{total}} ngay',
      },
      es: {
        'nav.home': 'Inicio',
        'cart.summary': 'Tienes {count} artículos para {customer}',
        'checkout.cta': 'Pagar {{total}} ahora',
      },
    },
    uiSources: [
      {
        path: 'src/PriceTag.tsx',
        content: [
          'export function formatPrice(amountMinor: number, locale: string, currency: string) {',
          '  return new Intl.NumberFormat(locale, { style: "currency", currency }).format(amountMinor / 100);',
          '}',
          'export const label = `Order ${orderId} confirmed`;',
        ].join('\n'),
      },
    ],
  };
}

function cleanRegulatedTradesInput(): RegulatedTradesInput {
  return {
    items: [
      {
        id: 'wine-merlot-750',
        name: 'Reserve Merlot 750ml',
        vertical: 'hospitality-alcohol',
        ageGate: { enabled: true, minAge: 21, verificationMethod: 'id-document', serverEnforced: true },
        licenseGate: { required: true, licenseType: 'liquor-retail', verifiedBeforeCheckout: true, licenseReference: 'LIQ-2026-8841' },
        pricing: {
          currency: 'USD',
          advertisedTotalMinor: 2700,
          finalTotalMinor: 2700,
          taxDisclosed: true,
          unitPriceDisclosed: true,
          unitLabel: 'per 750ml bottle',
          lines: [
            { label: 'Reserve Merlot 750ml', amountMinor: 2400, kind: 'base', disclosedUpfront: true },
            { label: 'Excise & Sales Tax', amountMinor: 300, kind: 'tax', disclosedUpfront: true },
          ],
        },
        cancellationPolicyUrl: 'https://acme.example.com/policies/cancellation',
        refundPolicyUrl: 'https://acme.example.com/policies/refunds',
        statutoryDisclaimers: ['Must be 21+ to purchase alcohol. Please enjoy responsibly.'],
      },
      {
        id: 'rx-allergy-pack',
        name: 'Cetirizine 10mg 30-Pack',
        vertical: 'pharmacy-health',
        ageGate: { enabled: true, minAge: 18, verificationMethod: 'third-party-kyc', serverEnforced: true },
        licenseGate: { required: true, licenseType: 'pharmacy-board', verifiedBeforeCheckout: true, licenseReference: 'PHARM-99201' },
        pricing: {
          currency: 'GBP',
          advertisedTotalMinor: 1200,
          finalTotalMinor: 1200,
          taxDisclosed: true,
          unitPriceDisclosed: true,
          unitLabel: 'per 30 tablets',
          lines: [
            { label: 'Cetirizine 10mg', amountMinor: 1000, kind: 'base', disclosedUpfront: true },
            { label: 'VAT', amountMinor: 200, kind: 'tax', disclosedUpfront: true },
          ],
        },
        cancellationPolicyUrl: '/policies/cancel',
        refundPolicyUrl: '/policies/refund',
        statutoryDisclaimers: ['Consult a licensed pharmacist or physician before use.'],
      },
      {
        id: 'sub-pro-monthly',
        name: 'Pro Portfolio Plan',
        vertical: 'financial-subscription',
        ageGate: { enabled: true, minAge: 18, verificationMethod: 'third-party-kyc', serverEnforced: true },
        pricing: {
          currency: 'EUR',
          advertisedTotalMinor: 2900,
          finalTotalMinor: 2900,
          taxDisclosed: true,
          recurringInterval: 'monthly',
          renewalNoticeDisclosed: true,
          lines: [
            { label: 'Monthly subscription', amountMinor: 2417, kind: 'base', disclosedUpfront: true },
            { label: 'VAT 20%', amountMinor: 483, kind: 'tax', disclosedUpfront: true },
          ],
        },
        cancellationPolicyUrl: 'https://acme.example.com/billing/cancel',
        refundPolicyUrl: 'https://acme.example.com/billing/refund',
        statutoryDisclaimers: ['Auto-renews monthly; cancel anytime before next billing cycle. Capital at risk.'],
      },
      {
        id: 'adult-vip-pass',
        name: 'Adult Verified Membership',
        vertical: 'adult-age-gated',
        ageGate: { enabled: true, minAge: 18, verificationMethod: 'id-document', serverEnforced: true },
        pricing: {
          currency: 'USD',
          advertisedTotalMinor: 1999,
          finalTotalMinor: 1999,
          taxDisclosed: true,
          lines: [
            { label: 'Monthly pass', amountMinor: 1999, kind: 'base', disclosedUpfront: true },
          ],
        },
        cancellationPolicyUrl: 'https://acme.example.com/legal/cancel',
        refundPolicyUrl: 'https://acme.example.com/legal/refund',
        statutoryDisclaimers: ['18+ age-verified adult content only. All participants are consenting adults.'],
      },
    ],
  };
}

describe('product-integrity: 1. content-distribution gate', () => {
  test('1. clean site with HTML extraction, OpenGraph, robots.txt and sitemap.xml passes', () => {
    const report = auditContentDistribution(cleanContentInput());
    assert.equal(report.schema, PRODUCT_INTEGRITY_SCHEMA);
    assert.equal(report.ok, true);
    assert.equal(report.verdict, 'ALLOW');
    assert.equal(report.checked, 2);
    assert.deepEqual(report.findings, []);
  });

  test('2. blocks localhost and staging canonical URL leaks', () => {
    const input = cleanContentInput();
    const mutated: ContentDistributionInput = {
      ...input,
      pages: [
        {
          ...mustAt(input.pages, 1),
          canonicalUrl: 'https://staging.acme.example.com/pricing',
        },
        {
          path: '/about',
          title: 'About Acme Commerce',
          description: 'Learn how our engineering team builds fast storefronts.',
          canonicalUrl: 'http://localhost:3000/about',
          openGraph: { title: 'About', description: 'About us', image: 'https://acme.example.com/assets/og-home.png' },
        },
      ],
    };
    const report = auditContentDistribution(mutated);
    assert.equal(report.verdict, 'BLOCK');
    const codes = new Set(report.findings.map(f => f.code));
    assert.ok(codes.has('CONTENT_CANONICAL_HOST_LEAK'));
    assert.ok(codes.has('CONTENT_INVALID_CANONICAL'));
  });

  test('3. blocks missing title, placeholder title, missing description and missing OpenGraph fields', () => {
    const report = auditContentDistribution({
      siteOrigin: 'https://acme.example.com',
      pages: [
        { path: '/', title: 'Vite App', canonicalUrl: 'https://acme.example.com/' },
      ],
    });
    assert.equal(report.verdict, 'BLOCK');
    const codes = new Set(report.findings.map(f => f.code));
    assert.ok(codes.has('CONTENT_PLACEHOLDER_TITLE'));
    assert.ok(codes.has('CONTENT_MISSING_DESCRIPTION'));
    assert.ok(codes.has('CONTENT_MISSING_OG_TITLE'));
    assert.ok(codes.has('CONTENT_MISSING_OG_DESCRIPTION'));
    assert.ok(codes.has('CONTENT_MISSING_OG_IMAGE'));
  });

  test('4. blocks robots.txt Disallow: / and sitemap/robots/noindex conflicts', () => {
    const input = cleanContentInput();
    const report = auditContentDistribution({
      ...input,
      pages: [
        ...input.pages,
        {
          path: '/draft',
          title: 'Internal Draft Preview',
          description: 'Draft preview page that must not be indexed.',
          canonicalUrl: 'https://acme.example.com/draft',
          noindex: true,
        },
      ],
      robotsTxt: 'User-agent: *\nDisallow: /\nSitemap: http://localhost:3000/sitemap.xml\n',
      sitemapXml: [
        '<urlset>',
        '<url><loc>https://acme.example.com/</loc></url>',
        '<url><loc>https://acme.example.com/draft</loc></url>',
        '</urlset>',
      ].join(''),
    });
    assert.equal(report.verdict, 'BLOCK');
    const codes = new Set(report.findings.map(f => f.code));
    assert.ok(codes.has('CONTENT_ROBOTS_BLOCKS_ALL'));
    assert.ok(codes.has('CONTENT_ROBOTS_SITEMAP_LEAK'));
    assert.ok(codes.has('CONTENT_SITEMAP_ROBOTS_CONFLICT'));
    assert.ok(codes.has('CONTENT_SITEMAP_NOINDEX_CONFLICT'));
  });

  test('5. blocks broken internal links, missing assets and duplicate canonicals', () => {
    const input = cleanContentInput();
    const report = auditContentDistribution({
      ...input,
      pages: [
        {
          ...mustAt(input.pages, 1),
          path: '/a',
          canonicalUrl: 'https://acme.example.com/shared',
          links: ['/does-not-exist', 'https://preview.acme.example.com/leak'],
          assets: ['/assets/missing.png'],
        },
        {
          ...mustAt(input.pages, 1),
          path: '/b',
          canonicalUrl: 'https://acme.example.com/shared',
        },
      ],
    });
    assert.equal(report.verdict, 'BLOCK');
    const codes = new Set(report.findings.map(f => f.code));
    assert.ok(codes.has('CONTENT_BROKEN_INTERNAL_LINK'));
    assert.ok(codes.has('CONTENT_LINK_HOST_LEAK'));
    assert.ok(codes.has('CONTENT_BROKEN_ASSET'));
    assert.ok(codes.has('CONTENT_DUPLICATE_CANONICAL'));
  });

  test('6. blocks empty pages and non-https or staging siteOrigin', () => {
    const report = auditContentDistribution({ siteOrigin: 'http://127.0.0.1:4000', pages: [] });
    assert.equal(report.verdict, 'BLOCK');
    const codes = new Set(report.findings.map(f => f.code));
    assert.ok(codes.has('CONTENT_ORIGIN_LEAK'));
    assert.ok(codes.has('CONTENT_EMPTY_SITE'));
  });
});

describe('product-integrity: 2. analytics contract gate', () => {
  test('7. clean analytics schemas, events and ordered funnel pass', () => {
    const report = auditAnalyticsContract(cleanAnalyticsInput());
    assert.equal(report.ok, true);
    assert.equal(report.verdict, 'ALLOW');
    assert.equal(report.checked, 3);
    assert.deepEqual(report.findings, []);
  });

  test('8. blocks PII keys (email, phone, ssn, password, token, ip) in schemas and event payloads', () => {
    const base = cleanAnalyticsInput();
    const report = auditAnalyticsContract({
      ...base,
      schemas: [
        ...base.schemas,
        { name: 'user.signup', version: 1, properties: { email: { type: 'string', required: true } } },
      ],
      events: [
        {
          eventName: 'page.viewed',
          eventVersion: 1,
          timestampUtc: '2026-12-29T12:00:00Z',
          properties: { route: '/', locale: 'en', clientIp: '198.51.100.42', accessToken: 'tok-xyz', ssn: '123-45-6789' },
        },
      ],
    });
    assert.equal(report.verdict, 'BLOCK');
    const codes = new Set(report.findings.map(f => f.code));
    assert.ok(codes.has('ANALYTICS_SCHEMA_PII_KEY'));
    assert.ok(codes.has('ANALYTICS_PII_KEY_LEAK'));
    assert.ok(codes.has('ANALYTICS_PII_VALUE_LEAK'));
  });

  test('9. blocks PII values smuggled inside benign property names or userId (email, Luhn card, JWT, phone)', () => {
    const base = cleanAnalyticsInput();
    const cardNumber = ['4111', '1111', '1111', '1111'].join('-');
    const fakeJwt = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiIxMjM0NTY3OCJ9', 'SflKxwRJSMeKKF2QT4fwpMeJf36POk6y'].join('.');
    const report = auditAnalyticsContract({
      ...base,
      events: [
        {
          eventName: 'page.viewed',
          eventVersion: 1,
          timestampUtc: '2026-12-29T12:00:00Z',
          userId: 'alice.smith@example.com',
          properties: { route: `/pay/${cardNumber}`, locale: 'en' },
        },
        {
          eventName: 'cart.added',
          eventVersion: 1,
          timestampUtc: '2026-12-29T12:01:00Z',
          properties: { skuId: fakeJwt, quantity: 1 },
        },
        {
          eventName: 'cart.added',
          eventVersion: 1,
          timestampUtc: '2026-12-29T12:02:00Z',
          properties: { skuId: '+1 (415) 555-2671', quantity: 1 },
        },
      ],
    });
    assert.equal(report.verdict, 'BLOCK');
    const piiKinds = new Set(report.findings.filter(f => f.code === 'ANALYTICS_PII_VALUE_LEAK').map(f => f.detail?.['piiKind']));
    assert.ok(piiKinds.has('email'));
    assert.ok(piiKinds.has('credit-card'));
    assert.ok(piiKinds.has('token'));
    assert.ok(piiKinds.has('phone'));
  });

  test('10. blocks undeclared ad-hoc events, missing eventVersion, version mismatch and invalid timestampUtc', () => {
    const base = cleanAnalyticsInput();
    const report = auditAnalyticsContract({
      ...base,
      events: [
        { eventName: 'adhoc.button_clicked', eventVersion: 1, timestampUtc: '2026-12-29T12:00:00Z', properties: {} },
        { eventName: 'page.viewed', timestampUtc: 'not-a-timestamp', properties: { route: '/', locale: 'en' } },
        { eventName: 'checkout.paid', eventVersion: 1, timestampUtc: '2026-02-30T10:00:00Z', properties: { totalMinor: 100, currency: 'USD' } },
      ],
    });
    assert.equal(report.verdict, 'BLOCK');
    const codes = new Set(report.findings.map(f => f.code));
    assert.ok(codes.has('ANALYTICS_UNDECLARED_EVENT'));
    assert.ok(codes.has('ANALYTICS_MISSING_EVENT_VERSION'));
    assert.ok(codes.has('ANALYTICS_VERSION_MISMATCH'));
    assert.ok(codes.has('ANALYTICS_INVALID_TIMESTAMP'));
  });

  test('11. blocks broken funnel step ordering and timestamp regressions within a session', () => {
    const base = cleanAnalyticsInput();
    const report = auditAnalyticsContract({
      ...base,
      events: [
        // session A skips cart.added and jumps straight to checkout.paid
        {
          eventName: 'page.viewed',
          eventVersion: 1,
          timestampUtc: '2026-12-29T12:00:00Z',
          sessionId: 's-skip',
          properties: { route: '/', locale: 'en' },
        },
        {
          eventName: 'checkout.paid',
          eventVersion: 2,
          timestampUtc: '2026-12-29T12:01:00Z',
          sessionId: 's-skip',
          properties: { totalMinor: 500, currency: 'USD' },
        },
        // session B emits cart.added with a timestamp earlier than page.viewed
        {
          eventName: 'page.viewed',
          eventVersion: 1,
          timestampUtc: '2026-12-29T12:05:00Z',
          sessionId: 's-back',
          properties: { route: '/', locale: 'en' },
        },
        {
          eventName: 'cart.added',
          eventVersion: 1,
          timestampUtc: '2026-12-29T12:04:00Z',
          sessionId: 's-back',
          properties: { skuId: 'sku-1', quantity: 1 },
        },
      ],
    });
    assert.equal(report.verdict, 'BLOCK');
    const codes = new Set(report.findings.map(f => f.code));
    assert.ok(codes.has('ANALYTICS_FUNNEL_OUT_OF_ORDER'));
    assert.ok(codes.has('ANALYTICS_FUNNEL_TIMESTAMP_REGRESSION'));
  });

  test('12. blocks missing required properties, undeclared properties and enum/type mismatches', () => {
    const base = cleanAnalyticsInput();
    const report = auditAnalyticsContract({
      ...base,
      events: [
        {
          eventName: 'checkout.paid',
          eventVersion: 2,
          timestampUtc: '2026-12-29T12:00:00Z',
          properties: { totalMinor: 12.5, extraUntracked: true },
        },
      ],
    });
    assert.equal(report.verdict, 'BLOCK');
    const codes = new Set(report.findings.map(f => f.code));
    assert.ok(codes.has('ANALYTICS_PROPERTY_TYPE_MISMATCH'));
    assert.ok(codes.has('ANALYTICS_MISSING_REQUIRED_PROPERTY'));
    assert.ok(codes.has('ANALYTICS_UNDECLARED_PROPERTY'));
  });
});

describe('product-integrity: 3. localization parity gate', () => {
  test('13. clean multi-locale dictionaries (en/vi/es) and Intl.NumberFormat UI code pass', () => {
    const report = auditLocalizationParity(cleanLocalizationInput());
    assert.equal(report.ok, true);
    assert.equal(report.verdict, 'ALLOW');
    assert.deepEqual(report.findings, []);
  });

  test('14. blocks missing keys, orphan keys and empty translations', () => {
    const report = auditLocalizationParity({
      referenceLocale: 'en',
      requiredLocales: ['en', 'vi', 'fr'],
      dictionaries: {
        en: { greeting: 'Hello {name}', farewell: 'Goodbye' },
        vi: { greeting: '   ', stale_orphan: 'Cũ' },
      },
    });
    assert.equal(report.verdict, 'BLOCK');
    const codes = new Set(report.findings.map(f => f.code));
    assert.ok(codes.has('L10N_MISSING_LOCALE'));
    assert.ok(codes.has('L10N_EMPTY_TRANSLATION'));
    assert.ok(codes.has('L10N_MISSING_KEY'));
    assert.ok(codes.has('L10N_ORPHAN_KEY'));
  });

  test('15. blocks mismatched interpolation placeholders ({count} vs {n})', () => {
    const report = auditLocalizationParity({
      referenceLocale: 'en',
      dictionaries: {
        en: { items: 'You selected {count} items in {category}' },
        es: { items: 'Seleccionaste {n} artículos en {category}' },
      },
    });
    assert.equal(report.verdict, 'BLOCK');
    assert.equal(report.findings.length, 1);
    assert.equal(report.findings[0]?.code, 'L10N_PLACEHOLDER_MISMATCH');
  });

  test('16. detects hardcoded currency symbols ($, £, €) and unformatted float prices in UI snippets', () => {
    const report = auditLocalizationParity({
      referenceLocale: 'en',
      dictionaries: { en: { title: 'Checkout' }, vi: { title: 'Thanh toán' } },
      uiSources: [
        {
          path: 'src/CartRow.tsx',
          content: [
            'export const badge = "$19.99 / mo";',
            'export const eur = `Total: €${amount}`;',
            'export const gbp = "£" + subtotal.toFixed(2);',
            'export const rawFloat = price.toFixed(2);',
            'export const rawDiv = totalCents / 100;',
          ].join('\n'),
        },
      ],
    });
    assert.equal(report.verdict, 'BLOCK');
    const codes = report.findings.map(f => f.code);
    assert.ok(codes.filter(c => c === 'L10N_HARDCODED_CURRENCY').length >= 3);
    assert.ok(codes.filter(c => c === 'L10N_UNFORMATTED_FLOAT_PRICE').length >= 2);
  });

  test('17. blocks missing or empty reference locale dictionary', () => {
    const missing = auditLocalizationParity({ referenceLocale: 'en', dictionaries: { es: { a: 'hola' } } });
    assert.equal(missing.verdict, 'BLOCK');
    assert.equal(missing.findings[0]?.code, 'L10N_MISSING_REFERENCE_LOCALE');

    const empty = auditLocalizationParity({ referenceLocale: 'en', dictionaries: { en: {} } });
    assert.equal(empty.verdict, 'BLOCK');
    assert.equal(empty.findings[0]?.code, 'L10N_EMPTY_REFERENCE_DICTIONARY');
  });
});

describe('product-integrity: 4. regulated-trades gate', () => {
  test('18. clean alcohol, pharmacy, financial-subscription and adult-age-gated catalog passes', () => {
    const report = auditRegulatedTrades(cleanRegulatedTradesInput());
    assert.equal(report.ok, true);
    assert.equal(report.verdict, 'ALLOW');
    assert.equal(report.checked, 4);
    assert.deepEqual(report.findings, []);
  });

  test('19. blocks weak self-attestation or client-only age gate on adult and alcohol items', () => {
    const base = cleanRegulatedTradesInput();
    const report = auditRegulatedTrades({
      items: [
        {
          ...mustAt(base.items, 3),
          ageGate: { enabled: true, minAge: 18, verificationMethod: 'self-attestation', serverEnforced: true },
        },
        {
          ...mustAt(base.items, 0),
          ageGate: { enabled: true, minAge: 21, verificationMethod: 'id-document', serverEnforced: false },
          licenseGate: { required: false },
        },
      ],
    });
    assert.equal(report.verdict, 'BLOCK');
    const codes = new Set(report.findings.map(f => f.code));
    assert.ok(codes.has('TRADE_WEAK_AGE_GATE'));
    assert.ok(codes.has('TRADE_MISSING_LICENSE_GATE'));
  });

  test('20. blocks drip-pricing hidden mandatory fees, total inflation, undisclosed tax and missing unit price', () => {
    const report = auditRegulatedTrades({
      items: [
        {
          id: 'sneakers-01',
          name: 'Running Shoes',
          vertical: 'consumer-goods',
          pricing: {
            currency: 'USD',
            advertisedTotalMinor: 8000,
            finalTotalMinor: 9500,
            taxDisclosed: false,
            unitPriceDisclosed: false,
            lines: [
              { label: 'Shoes', amountMinor: 8000, kind: 'base', disclosedUpfront: true },
              { label: 'Handling Surcharge', amountMinor: 1500, kind: 'mandatory-fee', disclosedUpfront: false },
            ],
          },
          cancellationPolicyUrl: 'https://acme.example.com/cancel',
          refundPolicyUrl: 'https://acme.example.com/refund',
          statutoryDisclaimers: ['Includes statutory consumer rights warranty.'],
        },
      ],
    });
    assert.equal(report.verdict, 'BLOCK');
    const codes = new Set(report.findings.map(f => f.code));
    assert.ok(codes.has('TRADE_TAX_NOT_DISCLOSED'));
    assert.ok(codes.has('TRADE_DRIP_PRICING_HIDDEN_FEE'));
    assert.ok(codes.has('TRADE_DRIP_PRICING_TOTAL_INFLATION'));
    assert.ok(codes.has('TRADE_MISSING_UNIT_PRICE'));
  });

  test('21. blocks missing cancellation/refund policy links, missing renewal notice and missing statutory disclaimer', () => {
    const base = cleanRegulatedTradesInput();
    const subItem = mustAt(base.items, 2);
    const report = auditRegulatedTrades({
      items: [
        {
          ...subItem,
          pricing: { ...subItem.pricing, renewalNoticeDisclosed: false },
          cancellationPolicyUrl: 'http://localhost:3000/cancel',
          refundPolicyUrl: '',
          statutoryDisclaimers: ['Buy now!'],
        },
      ],
    });
    assert.equal(report.verdict, 'BLOCK');
    const codes = new Set(report.findings.map(f => f.code));
    assert.ok(codes.has('TRADE_MISSING_RENEWAL_DISCLOSURE'));
    assert.ok(codes.has('TRADE_MISSING_CANCELLATION_POLICY'));
    assert.ok(codes.has('TRADE_MISSING_REFUND_POLICY'));
    assert.ok(codes.has('TRADE_MISSING_STATUTORY_DISCLAIMER'));
  });

  test('22. blocks pharmacy item lacking pre-checkout license verification and arithmetic mismatch', () => {
    const base = cleanRegulatedTradesInput();
    const pharmItem = mustAt(base.items, 1);
    const report = auditRegulatedTrades({
      items: [
        {
          ...pharmItem,
          licenseGate: { required: true, licenseType: 'pharmacy-board', verifiedBeforeCheckout: false, licenseReference: 'PHARM-99201' },
          pricing: { ...pharmItem.pricing, finalTotalMinor: 1100 },
        },
      ],
    });
    assert.equal(report.verdict, 'BLOCK');
    const codes = new Set(report.findings.map(f => f.code));
    assert.ok(codes.has('TRADE_MISSING_LICENSE_GATE'));
    assert.ok(codes.has('TRADE_TOTAL_ARITHMETIC_MISMATCH'));
  });
});

describe('product-integrity: unified auditProductIntegrity & strict JSON parser', () => {
  test('23. unified auditProductIntegrity returns ALLOW across all 4 domains when clean', () => {
    const report = auditProductIntegrity({
      contentDistribution: cleanContentInput(),
      analytics: cleanAnalyticsInput(),
      localization: cleanLocalizationInput(),
      regulatedTrades: cleanRegulatedTradesInput(),
    });
    assert.equal(report.schema, PRODUCT_INTEGRITY_SCHEMA);
    assert.equal(report.ok, true);
    assert.equal(report.verdict, 'ALLOW');
    assert.deepEqual(report.domainsRun, ['content-distribution', 'analytics', 'localization', 'regulated-trades']);
    assert.equal(report.summary.domainsPassed, 4);
    assert.equal(report.summary.domainsFailed, 0);
    assert.equal(report.summary.errors, 0);
  });

  test('24. fails closed when zero domains are provided', () => {
    const report = auditProductIntegrity({});
    assert.equal(report.ok, false);
    assert.equal(report.verdict, 'BLOCK');
    assert.equal(report.findings[0]?.code, 'NO_DOMAINS_CONFIGURED');
  });

  test('25. parseProductIntegrityJson parses valid JSON strictly and rejects unknown keys or malformed JSON', () => {
    const good = parseProductIntegrityJson(JSON.stringify({ localization: cleanLocalizationInput() }));
    assert.equal(good.ok, true);
    if (good.ok) {
      const report = auditProductIntegrity(good.value);
      assert.equal(report.verdict, 'ALLOW');
    }
    const badKey = parseProductIntegrityJson(JSON.stringify({ unexpectedDomain: {} }));
    assert.equal(badKey.ok, false);
    const badJson = parseProductIntegrityJson('{not valid json');
    assert.equal(badJson.ok, false);
  });
});
