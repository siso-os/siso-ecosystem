// Business & Product Integrity Gate (Business & Product OS 8/8):
// Four deterministic, zero-I/O, fail-closed product-layer audits:
//   1. content-distribution — titles, descriptions, canonical URLs, OpenGraph, robots.txt/sitemap.xml, internal links/assets
//   2. analytics            — strict event schema validation, PII leak detection, envelope checks, funnel ordering
//   3. localization         — reference locale parity, orphan/missing/empty keys, placeholder matching, hardcoded currency/float scan
//   4. regulated-trades     — vertical age/license gates, anti-drip-pricing total/tax/unit disclosure, cancellation/refund & disclaimers
import { err, ok, type Parsed } from '../contract/index.ts';
import { isRecord, parseStrictJson } from '../contract/contract.api.ts';

export const PRODUCT_INTEGRITY_SCHEMA = 'siso.product-integrity/1' as const;

export const PRODUCT_GATE_DOMAINS = [
  'content-distribution',
  'analytics',
  'localization',
  'regulated-trades',
] as const;

export type ProductGateDomain = (typeof PRODUCT_GATE_DOMAINS)[number];

export type ProductFindingSeverity = 'error' | 'warning';

export type ProductVerdict = 'ALLOW' | 'BLOCK';

export type ProductFindingCode =
  | 'NO_DOMAINS_CONFIGURED'
  // content-distribution
  | 'CONTENT_EMPTY_SITE'
  | 'CONTENT_ORIGIN_LEAK'
  | 'CONTENT_MISSING_TITLE'
  | 'CONTENT_PLACEHOLDER_TITLE'
  | 'CONTENT_TITLE_LENGTH'
  | 'CONTENT_MISSING_DESCRIPTION'
  | 'CONTENT_DESCRIPTION_LENGTH'
  | 'CONTENT_MISSING_CANONICAL'
  | 'CONTENT_INVALID_CANONICAL'
  | 'CONTENT_CANONICAL_HOST_LEAK'
  | 'CONTENT_CANONICAL_ORIGIN_MISMATCH'
  | 'CONTENT_DUPLICATE_CANONICAL'
  | 'CONTENT_MISSING_OG_TITLE'
  | 'CONTENT_MISSING_OG_DESCRIPTION'
  | 'CONTENT_MISSING_OG_IMAGE'
  | 'CONTENT_INVALID_OG_IMAGE'
  | 'CONTENT_ROBOTS_BLOCKS_ALL'
  | 'CONTENT_ROBOTS_SITEMAP_LEAK'
  | 'CONTENT_ROBOTS_NO_SITEMAP_DIRECTIVE'
  | 'CONTENT_MISSING_SITEMAP'
  | 'CONTENT_EMPTY_SITEMAP'
  | 'CONTENT_SITEMAP_HOST_LEAK'
  | 'CONTENT_SITEMAP_ROBOTS_CONFLICT'
  | 'CONTENT_SITEMAP_NOINDEX_CONFLICT'
  | 'CONTENT_SITEMAP_MISSING_PAGE'
  | 'CONTENT_BROKEN_INTERNAL_LINK'
  | 'CONTENT_LINK_HOST_LEAK'
  | 'CONTENT_BROKEN_ASSET'
  | 'CONTENT_ASSET_HOST_LEAK'
  // analytics
  | 'ANALYTICS_EMPTY_SCHEMAS'
  | 'ANALYTICS_EMPTY_EVENTS'
  | 'ANALYTICS_DUPLICATE_SCHEMA'
  | 'ANALYTICS_INVALID_SCHEMA'
  | 'ANALYTICS_SCHEMA_PII_KEY'
  | 'ANALYTICS_UNDECLARED_EVENT'
  | 'ANALYTICS_MISSING_EVENT_VERSION'
  | 'ANALYTICS_VERSION_MISMATCH'
  | 'ANALYTICS_INVALID_TIMESTAMP'
  | 'ANALYTICS_MISSING_REQUIRED_PROPERTY'
  | 'ANALYTICS_UNDECLARED_PROPERTY'
  | 'ANALYTICS_PROPERTY_TYPE_MISMATCH'
  | 'ANALYTICS_PII_KEY_LEAK'
  | 'ANALYTICS_PII_VALUE_LEAK'
  | 'ANALYTICS_FUNNEL_UNDECLARED_STEP'
  | 'ANALYTICS_FUNNEL_OUT_OF_ORDER'
  | 'ANALYTICS_FUNNEL_TIMESTAMP_REGRESSION'
  // localization
  | 'L10N_MISSING_REFERENCE_LOCALE'
  | 'L10N_EMPTY_REFERENCE_DICTIONARY'
  | 'L10N_MISSING_LOCALE'
  | 'L10N_MISSING_KEY'
  | 'L10N_ORPHAN_KEY'
  | 'L10N_EMPTY_TRANSLATION'
  | 'L10N_PLACEHOLDER_MISMATCH'
  | 'L10N_HARDCODED_CURRENCY'
  | 'L10N_UNFORMATTED_FLOAT_PRICE'
  // regulated-trades
  | 'TRADE_EMPTY_CATALOG'
  | 'TRADE_MISSING_AGE_GATE'
  | 'TRADE_WEAK_AGE_GATE'
  | 'TRADE_MISSING_LICENSE_GATE'
  | 'TRADE_INVALID_CURRENCY'
  | 'TRADE_INVALID_PRICE_AMOUNT'
  | 'TRADE_TAX_NOT_DISCLOSED'
  | 'TRADE_DRIP_PRICING_HIDDEN_FEE'
  | 'TRADE_DRIP_PRICING_TOTAL_INFLATION'
  | 'TRADE_TOTAL_ARITHMETIC_MISMATCH'
  | 'TRADE_MISSING_UNIT_PRICE'
  | 'TRADE_MISSING_RENEWAL_DISCLOSURE'
  | 'TRADE_MISSING_CANCELLATION_POLICY'
  | 'TRADE_MISSING_REFUND_POLICY'
  | 'TRADE_MISSING_STATUTORY_DISCLAIMER';

export interface ProductFinding {
  readonly domain: ProductGateDomain;
  readonly code: ProductFindingCode;
  readonly severity: ProductFindingSeverity;
  readonly subject: string;
  readonly message: string;
  readonly detail?: Readonly<Record<string, string | number | boolean>>;
}

export interface ProductDomainReport {
  readonly schema: typeof PRODUCT_INTEGRITY_SCHEMA;
  readonly domain: ProductGateDomain;
  readonly ok: boolean;
  readonly verdict: ProductVerdict;
  readonly checked: number;
  readonly findings: readonly ProductFinding[];
  readonly warnings: readonly ProductFinding[];
}

// ---------------------------------------------------------------------------
// 1. Content Distribution types
// ---------------------------------------------------------------------------

export interface OpenGraphMeta {
  readonly title?: string;
  readonly description?: string;
  readonly image?: string;
  readonly url?: string;
}

export interface ContentPageSpec {
  readonly path: string;
  readonly html?: string;
  readonly title?: string;
  readonly description?: string;
  readonly canonicalUrl?: string;
  readonly openGraph?: OpenGraphMeta;
  readonly links?: readonly string[];
  readonly assets?: readonly string[];
  readonly noindex?: boolean;
}

export interface ContentDistributionInput {
  readonly siteOrigin: string;
  readonly pages: readonly ContentPageSpec[];
  readonly robotsTxt?: string;
  readonly sitemapXml?: string;
  readonly knownRoutes?: readonly string[];
  readonly knownAssets?: readonly string[];
  readonly forbiddenHosts?: readonly string[];
  readonly requireSitemap?: boolean;
}

// ---------------------------------------------------------------------------
// 2. Analytics Contract types
// ---------------------------------------------------------------------------

export type AnalyticsPropertyType = 'string' | 'number' | 'boolean' | 'integer' | 'enum';

export interface AnalyticsPropertySpec {
  readonly type: AnalyticsPropertyType;
  readonly required?: boolean;
  readonly enumValues?: readonly (string | number | boolean)[];
}

export interface AnalyticsEventSchema {
  readonly name: string;
  readonly version: number;
  readonly properties: Readonly<Record<string, AnalyticsPropertySpec>>;
  readonly allowAdditionalProperties?: boolean;
}

export interface AnalyticsFunnelSpec {
  readonly name: string;
  readonly steps: readonly string[];
  readonly strictOrder?: boolean;
}

export interface AnalyticsEventSample {
  readonly eventName: string;
  readonly eventVersion?: unknown;
  readonly timestampUtc?: unknown;
  readonly sessionId?: string;
  readonly userId?: string;
  readonly properties?: Readonly<Record<string, unknown>>;
}

export interface AnalyticsContractInput {
  readonly schemas: readonly AnalyticsEventSchema[];
  readonly events: readonly AnalyticsEventSample[];
  readonly funnels?: readonly AnalyticsFunnelSpec[];
  readonly extraForbiddenPropertyKeys?: readonly string[];
}

// ---------------------------------------------------------------------------
// 3. Localization Parity types
// ---------------------------------------------------------------------------

export interface UiSourceSnippet {
  readonly path: string;
  readonly content: string;
}

export interface LocalizationParityInput {
  readonly referenceLocale: string;
  readonly dictionaries: Readonly<Record<string, Readonly<Record<string, string>>>>;
  readonly uiSources?: readonly UiSourceSnippet[];
  readonly requiredLocales?: readonly string[];
}

// ---------------------------------------------------------------------------
// 4. Regulated Trades types
// ---------------------------------------------------------------------------

export const REGULATED_VERTICALS = [
  'hospitality-alcohol',
  'pharmacy-health',
  'financial-subscription',
  'adult-age-gated',
  'consumer-goods',
] as const;

export type RegulatedVertical = (typeof REGULATED_VERTICALS)[number];

export type AgeVerificationMethod = 'none' | 'self-attestation' | 'id-document' | 'third-party-kyc' | 'credit-card-av';

export interface AgeGateConfig {
  readonly enabled: boolean;
  readonly minAge: number;
  readonly verificationMethod: AgeVerificationMethod;
  readonly serverEnforced: boolean;
}

export interface LicenseGateConfig {
  readonly required: boolean;
  readonly licenseType?: string;
  readonly verifiedBeforeCheckout?: boolean;
  readonly licenseReference?: string;
}

export type PriceLineKind = 'base' | 'tax' | 'shipping' | 'mandatory-fee' | 'optional-addon' | 'discount';

export interface CheckoutPriceLine {
  readonly label: string;
  readonly amountMinor: number;
  readonly kind: PriceLineKind;
  readonly disclosedUpfront: boolean;
}

export interface CheckoutPricingConfig {
  readonly currency: string;
  readonly advertisedTotalMinor: number;
  readonly finalTotalMinor: number;
  readonly taxDisclosed: boolean;
  readonly unitPriceDisclosed?: boolean;
  readonly unitLabel?: string;
  readonly lines: readonly CheckoutPriceLine[];
  readonly recurringInterval?: 'weekly' | 'monthly' | 'annual';
  readonly renewalNoticeDisclosed?: boolean;
}

export interface RegulatedCatalogItem {
  readonly id: string;
  readonly name: string;
  readonly vertical: RegulatedVertical;
  readonly ageGate?: AgeGateConfig;
  readonly licenseGate?: LicenseGateConfig;
  readonly pricing: CheckoutPricingConfig;
  readonly cancellationPolicyUrl?: string;
  readonly refundPolicyUrl?: string;
  readonly statutoryDisclaimers?: readonly string[];
  readonly region?: string;
}

export interface RegulatedTradesInput {
  readonly items: readonly RegulatedCatalogItem[];
}

// ---------------------------------------------------------------------------
// Unified report types
// ---------------------------------------------------------------------------

export interface ProductIntegrityInput {
  readonly contentDistribution?: ContentDistributionInput;
  readonly analytics?: AnalyticsContractInput;
  readonly localization?: LocalizationParityInput;
  readonly regulatedTrades?: RegulatedTradesInput;
}

export interface ProductIntegrityReport {
  readonly schema: typeof PRODUCT_INTEGRITY_SCHEMA;
  readonly ok: boolean;
  readonly verdict: ProductVerdict;
  readonly domainsRun: readonly ProductGateDomain[];
  readonly domains: Readonly<Partial<Record<ProductGateDomain, ProductDomainReport>>>;
  readonly findings: readonly ProductFinding[];
  readonly warnings: readonly ProductFinding[];
  readonly summary: {
    readonly errors: number;
    readonly warnings: number;
    readonly domainsPassed: number;
    readonly domainsFailed: number;
  };
}

// ---------------------------------------------------------------------------
// Shared internal helpers
// ---------------------------------------------------------------------------

function makeReport(domain: ProductGateDomain, checked: number, all: readonly ProductFinding[]): ProductDomainReport {
  const findings = all.filter(f => f.severity === 'error');
  const warnings = all.filter(f => f.severity === 'warning');
  const okVerdict = findings.length === 0;
  return {
    schema: PRODUCT_INTEGRITY_SCHEMA,
    domain,
    ok: okVerdict,
    verdict: okVerdict ? 'ALLOW' : 'BLOCK',
    checked,
    findings,
    warnings,
  };
}

function parseUrlSafe(raw: string): URL | null {
  try {
    return new URL(raw);
  } catch {
    return null;
  }
}

const LEAK_HOST_PATTERNS: readonly RegExp[] = [
  /^localhost$/i,
  /^127\.\d+\.\d+\.\d+$/,
  /^0\.0\.0\.0$/,
  /^\[?::1\]?$/,
  /\.localhost$/i,
  /\.local$/i,
  /\.internal$/i,
  /^staging\./i,
  /\.staging\./i,
  /^stage\./i,
  /\.stage\./i,
  /^dev\./i,
  /\.dev\.internal$/i,
  /^preview\./i,
  /\.preview\./i,
  /\.ngrok(?:-free)?\.(?:io|app)$/i,
  /\.trycloudflare\.com$/i,
];

function isLeakedHost(hostname: string, extraForbidden: readonly string[] = []): boolean {
  const lower = hostname.trim().toLowerCase();
  if (!lower) return true;
  if (extraForbidden.some(h => lower === h.trim().toLowerCase() || lower.endsWith(`.${h.trim().toLowerCase()}`))) {
    return true;
  }
  return LEAK_HOST_PATTERNS.some(rx => rx.test(lower));
}

function normalizePath(rawPath: string): string {
  const stripped = rawPath.split('#')[0]?.split('?')[0] ?? rawPath;
  if (!stripped || stripped === '/') return '/';
  const prefixed = stripped.startsWith('/') ? stripped : `/${stripped}`;
  return prefixed.length > 1 && prefixed.endsWith('/') ? prefixed.slice(0, -1) : prefixed;
}

// ---------------------------------------------------------------------------
// Gate 1: auditContentDistribution
// ---------------------------------------------------------------------------

const PLACEHOLDER_TITLE_RX = /^(?:untitled|vite app|react app|next\.js app|create react app|document|home\s*-\s*todo|todo|placeholder)$/i;

interface ExtractedHtmlMeta {
  readonly title?: string;
  readonly description?: string;
  readonly canonicalUrl?: string;
  readonly ogTitle?: string;
  readonly ogDescription?: string;
  readonly ogImage?: string;
  readonly ogUrl?: string;
  readonly noindex: boolean;
  readonly links: readonly string[];
  readonly assets: readonly string[];
}

function parseTagAttrs(tag: string): Readonly<Record<string, string>> {
  const attrs: Record<string, string> = {};
  const rx = /([a-zA-Z_:][a-zA-Z0-9_.:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  for (let m = rx.exec(tag); m !== null; m = rx.exec(tag)) {
    const key = m[1]?.toLowerCase();
    const val = m[2] ?? m[3] ?? '';
    if (key) attrs[key] = val.trim();
  }
  return attrs;
}

function extractHtmlMeta(html: string): ExtractedHtmlMeta {
  const titleMatch = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const title = titleMatch?.[1]?.replaceAll(/\s+/g, ' ').trim();
  let description: string | undefined;
  let canonicalUrl: string | undefined;
  let ogTitle: string | undefined;
  let ogDescription: string | undefined;
  let ogImage: string | undefined;
  let ogUrl: string | undefined;
  let noindex = false;
  const links: string[] = [];
  const assets: string[] = [];

  for (const m of html.matchAll(/<meta\b[^>]*>/gi)) {
    const attrs = parseTagAttrs(m[0]);
    const nameAttr = attrs['name']?.toLowerCase();
    const propAttr = attrs['property']?.toLowerCase();
    const content = attrs['content'];
    if (nameAttr === 'description' && content !== undefined) description = content;
    if (nameAttr === 'robots' && content !== undefined && /\bnoindex\b/i.test(content)) noindex = true;
    if (propAttr === 'og:title' && content !== undefined) ogTitle = content;
    if (propAttr === 'og:description' && content !== undefined) ogDescription = content;
    if (propAttr === 'og:image' && content !== undefined) ogImage = content;
    if (propAttr === 'og:url' && content !== undefined) ogUrl = content;
  }

  for (const m of html.matchAll(/<link\b[^>]*>/gi)) {
    const attrs = parseTagAttrs(m[0]);
    const rel = attrs['rel']?.toLowerCase() ?? '';
    const href = attrs['href'];
    if (!href) continue;
    if (rel.split(/\s+/).includes('canonical')) {
      canonicalUrl = href;
    } else if (rel.includes('stylesheet') || rel.includes('icon') || rel.includes('preload')) {
      assets.push(href);
    }
  }

  for (const m of html.matchAll(/<a\b[^>]*>/gi)) {
    const href = parseTagAttrs(m[0])['href'];
    if (href && !href.startsWith('#') && !/^(?:mailto|tel|javascript):/i.test(href)) {
      links.push(href);
    }
  }

  for (const m of html.matchAll(/<(?:img|script)\b[^>]*>/gi)) {
    const src = parseTagAttrs(m[0])['src'];
    if (src && !/^data:/i.test(src)) assets.push(src);
  }

  return {
    ...(title !== undefined ? { title } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(canonicalUrl !== undefined ? { canonicalUrl } : {}),
    ...(ogTitle !== undefined ? { ogTitle } : {}),
    ...(ogDescription !== undefined ? { ogDescription } : {}),
    ...(ogImage !== undefined ? { ogImage } : {}),
    ...(ogUrl !== undefined ? { ogUrl } : {}),
    noindex,
    links,
    assets,
  };
}

interface ParsedRobots {
  readonly blocksAll: boolean;
  readonly disallowedPrefixes: readonly string[];
  readonly allowedPrefixes: readonly string[];
  readonly sitemaps: readonly string[];
}

function parseRobotsTxt(robotsTxt: string): ParsedRobots {
  const disallowed: string[] = [];
  const allowed: string[] = [];
  const sitemaps: string[] = [];
  let inWildcardAgent = false;

  for (const rawLine of robotsTxt.split(/\r?\n/)) {
    const line = rawLine.split('#')[0]?.trim() ?? '';
    if (!line) continue;
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const directive = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (directive === 'user-agent') {
      inWildcardAgent = value === '*';
    } else if (directive === 'sitemap' && value) {
      sitemaps.push(value);
    } else if (inWildcardAgent && directive === 'disallow' && value) {
      disallowed.push(value);
    } else if (inWildcardAgent && directive === 'allow' && value) {
      allowed.push(value);
    }
  }

  const blocksAll = disallowed.includes('/') && !allowed.some(a => a === '/');
  return { blocksAll, disallowedPrefixes: disallowed, allowedPrefixes: allowed, sitemaps };
}

function isDisallowedByRobots(path: string, robots: ParsedRobots): boolean {
  let bestDisallow = -1;
  let bestAllow = -1;
  for (const d of robots.disallowedPrefixes) {
    if (path.startsWith(d) && d.length > bestDisallow) bestDisallow = d.length;
  }
  for (const a of robots.allowedPrefixes) {
    if (path.startsWith(a) && a.length > bestAllow) bestAllow = a.length;
  }
  return bestDisallow >= 0 && bestDisallow > bestAllow;
}

function extractSitemapLocs(sitemapXml: string): readonly string[] {
  const locs: string[] = [];
  for (const m of sitemapXml.matchAll(/<loc\b[^>]*>([\s\S]*?)<\/loc>/gi)) {
    const loc = m[1]?.trim();
    if (loc) locs.push(loc);
  }
  return locs;
}

export function auditContentDistribution(input: ContentDistributionInput): ProductDomainReport {
  const all: ProductFinding[] = [];
  const push = (
    code: ProductFindingCode,
    severity: ProductFindingSeverity,
    subject: string,
    message: string,
    detail?: Readonly<Record<string, string | number | boolean>>,
  ) => {
    all.push({ domain: 'content-distribution', code, severity, subject, message, ...(detail ? { detail } : {}) });
  };

  const forbiddenHosts = input.forbiddenHosts ?? [];
  const originUrl = parseUrlSafe(input.siteOrigin);
  if (!originUrl || originUrl.protocol !== 'https:' || isLeakedHost(originUrl.hostname, forbiddenHosts)) {
    push(
      'CONTENT_ORIGIN_LEAK',
      'error',
      'siteOrigin',
      `siteOrigin must be a public HTTPS origin (got "${input.siteOrigin}")`,
      { siteOrigin: input.siteOrigin },
    );
  }
  const expectedOrigin = originUrl ? originUrl.origin : '';

  if (input.pages.length === 0) {
    push('CONTENT_EMPTY_SITE', 'error', 'pages', 'content-distribution audit requires at least one public page');
    return makeReport('content-distribution', 0, all);
  }

  const knownRoutes = new Set<string>();
  for (const p of input.pages) knownRoutes.add(normalizePath(p.path));
  for (const r of input.knownRoutes ?? []) knownRoutes.add(normalizePath(r));
  const knownAssets = input.knownAssets ? new Set(input.knownAssets.map(normalizePath)) : null;

  const seenCanonicals = new Map<string, string>();
  const indexablePagePaths = new Map<string, boolean>();

  for (const page of input.pages) {
    const normPath = normalizePath(page.path);
    const extracted = page.html ? extractHtmlMeta(page.html) : null;
    const title = (page.title ?? extracted?.title ?? '').trim();
    const description = (page.description ?? extracted?.description ?? '').trim();
    const canonicalUrl = (page.canonicalUrl ?? extracted?.canonicalUrl ?? '').trim();
    const ogTitle = (page.openGraph?.title ?? extracted?.ogTitle ?? '').trim();
    const ogDescription = (page.openGraph?.description ?? extracted?.ogDescription ?? '').trim();
    const ogImage = (page.openGraph?.image ?? extracted?.ogImage ?? '').trim();
    const noindex = page.noindex ?? extracted?.noindex ?? false;
    indexablePagePaths.set(normPath, !noindex);

    if (!title) {
      push('CONTENT_MISSING_TITLE', 'error', normPath, `Page "${normPath}" is missing a <title>`);
    } else if (PLACEHOLDER_TITLE_RX.test(title)) {
      push('CONTENT_PLACEHOLDER_TITLE', 'error', normPath, `Page "${normPath}" uses a placeholder <title>: "${title}"`);
    } else if (title.length < 5 || title.length > 70) {
      push('CONTENT_TITLE_LENGTH', 'warning', normPath, `Page "${normPath}" title length (${title.length}) outside 5..70 chars`, {
        length: title.length,
      });
    }

    if (!description) {
      push('CONTENT_MISSING_DESCRIPTION', 'error', normPath, `Page "${normPath}" is missing <meta name="description">`);
    } else if (description.length < 20 || description.length > 160) {
      push('CONTENT_DESCRIPTION_LENGTH', 'warning', normPath, `Page "${normPath}" description length (${description.length}) outside 20..160 chars`, {
        length: description.length,
      });
    }

    if (!canonicalUrl) {
      push('CONTENT_MISSING_CANONICAL', 'error', normPath, `Page "${normPath}" is missing a canonical URL`);
    } else {
      const parsedCanon = parseUrlSafe(canonicalUrl);
      if (!parsedCanon || parsedCanon.protocol !== 'https:') {
        push('CONTENT_INVALID_CANONICAL', 'error', normPath, `Page "${normPath}" canonical URL must be absolute HTTPS: "${canonicalUrl}"`);
      } else if (isLeakedHost(parsedCanon.hostname, forbiddenHosts)) {
        push(
          'CONTENT_CANONICAL_HOST_LEAK',
          'error',
          normPath,
          `Page "${normPath}" canonical URL leaks a local/staging host: "${parsedCanon.hostname}"`,
          { host: parsedCanon.hostname },
        );
      } else if (expectedOrigin && parsedCanon.origin !== expectedOrigin) {
        push(
          'CONTENT_CANONICAL_ORIGIN_MISMATCH',
          'error',
          normPath,
          `Page "${normPath}" canonical origin "${parsedCanon.origin}" does not match siteOrigin "${expectedOrigin}"`,
        );
      } else {
        const key = `${parsedCanon.origin}${normalizePath(parsedCanon.pathname)}`;
        const prev = seenCanonicals.get(key);
        if (prev !== undefined && prev !== normPath) {
          push(
            'CONTENT_DUPLICATE_CANONICAL',
            'error',
            normPath,
            `Duplicate canonical URL "${key}" shared by "${prev}" and "${normPath}"`,
          );
        } else {
          seenCanonicals.set(key, normPath);
        }
      }
    }

    if (!noindex) {
      if (!ogTitle) push('CONTENT_MISSING_OG_TITLE', 'error', normPath, `Page "${normPath}" is missing og:title`);
      if (!ogDescription) push('CONTENT_MISSING_OG_DESCRIPTION', 'error', normPath, `Page "${normPath}" is missing og:description`);
      if (!ogImage) {
        push('CONTENT_MISSING_OG_IMAGE', 'error', normPath, `Page "${normPath}" is missing og:image`);
      } else {
        const parsedOgImg = parseUrlSafe(ogImage);
        if (!parsedOgImg || parsedOgImg.protocol !== 'https:' || isLeakedHost(parsedOgImg.hostname, forbiddenHosts)) {
          push('CONTENT_INVALID_OG_IMAGE', 'error', normPath, `Page "${normPath}" og:image must be a public HTTPS URL: "${ogImage}"`);
        } else if (knownAssets && expectedOrigin && parsedOgImg.origin === expectedOrigin && !knownAssets.has(normalizePath(parsedOgImg.pathname))) {
          push('CONTENT_INVALID_OG_IMAGE', 'error', normPath, `Page "${normPath}" og:image asset not found in knownAssets: "${parsedOgImg.pathname}"`);
        }
      }
    }

    const allLinks = [...(extracted?.links ?? []), ...(page.links ?? [])];
    for (const href of allLinks) {
      if (href.startsWith('/')) {
        const target = normalizePath(href);
        if (!knownRoutes.has(target)) {
          push('CONTENT_BROKEN_INTERNAL_LINK', 'error', normPath, `Broken internal link "${href}" on page "${normPath}"`, { href });
        }
      } else {
        const parsedLink = parseUrlSafe(href);
        if (parsedLink && (parsedLink.protocol === 'http:' || parsedLink.protocol === 'https:')) {
          if (isLeakedHost(parsedLink.hostname, forbiddenHosts)) {
            push('CONTENT_LINK_HOST_LEAK', 'error', normPath, `Link "${href}" on "${normPath}" points to local/staging host`, { href });
          } else if (expectedOrigin && parsedLink.origin === expectedOrigin) {
            const target = normalizePath(parsedLink.pathname);
            if (!knownRoutes.has(target)) {
              push('CONTENT_BROKEN_INTERNAL_LINK', 'error', normPath, `Broken internal link "${href}" on page "${normPath}"`, { href });
            }
          }
        }
      }
    }

    const allAssets = [...(extracted?.assets ?? []), ...(page.assets ?? [])];
    for (const src of allAssets) {
      if (src.startsWith('/')) {
        const target = normalizePath(src);
        if (knownAssets && !knownAssets.has(target)) {
          push('CONTENT_BROKEN_ASSET', 'error', normPath, `Missing internal asset "${src}" referenced on page "${normPath}"`, { src });
        }
      } else {
        const parsedAsset = parseUrlSafe(src);
        if (parsedAsset && (parsedAsset.protocol === 'http:' || parsedAsset.protocol === 'https:')) {
          if (isLeakedHost(parsedAsset.hostname, forbiddenHosts)) {
            push('CONTENT_ASSET_HOST_LEAK', 'error', normPath, `Asset "${src}" on "${normPath}" points to local/staging host`, { src });
          } else if (knownAssets && expectedOrigin && parsedAsset.origin === expectedOrigin) {
            const target = normalizePath(parsedAsset.pathname);
            if (!knownAssets.has(target)) {
              push('CONTENT_BROKEN_ASSET', 'error', normPath, `Missing internal asset "${src}" referenced on page "${normPath}"`, { src });
            }
          }
        }
      }
    }
  }

  auditRobotsAndSitemap(input, expectedOrigin, forbiddenHosts, indexablePagePaths, push);

  return makeReport('content-distribution', input.pages.length, all);
}

function auditRobotsAndSitemap(
  input: ContentDistributionInput,
  expectedOrigin: string,
  forbiddenHosts: readonly string[],
  indexablePagePaths: ReadonlyMap<string, boolean>,
  push: (
    code: ProductFindingCode,
    severity: ProductFindingSeverity,
    subject: string,
    message: string,
    detail?: Readonly<Record<string, string | number | boolean>>,
  ) => void,
): void {
  const robots = input.robotsTxt !== undefined ? parseRobotsTxt(input.robotsTxt) : null;
  if (robots) {
    if (robots.blocksAll) {
      push('CONTENT_ROBOTS_BLOCKS_ALL', 'error', 'robots.txt', 'robots.txt disallows all crawlers ("Disallow: /") in production');
    }
    for (const sm of robots.sitemaps) {
      const parsedSm = parseUrlSafe(sm);
      if (!parsedSm || parsedSm.protocol !== 'https:' || isLeakedHost(parsedSm.hostname, forbiddenHosts)
        || (expectedOrigin && parsedSm.origin !== expectedOrigin)) {
        push('CONTENT_ROBOTS_SITEMAP_LEAK', 'error', 'robots.txt', `robots.txt Sitemap directive leaks host or mismatches origin: "${sm}"`);
      }
    }
  }

  if (input.sitemapXml === undefined) {
    if (input.requireSitemap) {
      push('CONTENT_MISSING_SITEMAP', 'error', 'sitemap.xml', 'sitemap.xml is required but not provided');
    }
    return;
  }

  const locs = extractSitemapLocs(input.sitemapXml);
  if (locs.length === 0) {
    push('CONTENT_EMPTY_SITEMAP', 'error', 'sitemap.xml', 'sitemap.xml contains zero <loc> entries');
  }
  if (robots && robots.sitemaps.length === 0) {
    push('CONTENT_ROBOTS_NO_SITEMAP_DIRECTIVE', 'warning', 'robots.txt', 'robots.txt is missing a Sitemap: directive');
  }
  const sitemapPaths = new Set<string>();
  for (const loc of locs) {
    const parsedLoc = parseUrlSafe(loc);
    if (!parsedLoc || parsedLoc.protocol !== 'https:' || isLeakedHost(parsedLoc.hostname, forbiddenHosts)
      || (expectedOrigin && parsedLoc.origin !== expectedOrigin)) {
      push('CONTENT_SITEMAP_HOST_LEAK', 'error', 'sitemap.xml', `sitemap.xml <loc> leaks host or mismatches origin: "${loc}"`);
      continue;
    }
    const locPath = normalizePath(parsedLoc.pathname);
    sitemapPaths.add(locPath);
    if (robots && isDisallowedByRobots(locPath, robots)) {
      push('CONTENT_SITEMAP_ROBOTS_CONFLICT', 'error', locPath, `sitemap.xml lists "${locPath}" which is disallowed by robots.txt`);
    }
    if (indexablePagePaths.get(locPath) === false) {
      push('CONTENT_SITEMAP_NOINDEX_CONFLICT', 'error', locPath, `sitemap.xml lists "${locPath}" which has noindex enabled`);
    }
  }
  for (const [pagePath, isIndexable] of indexablePagePaths) {
    if (!isIndexable) continue;
    if (robots && isDisallowedByRobots(pagePath, robots)) continue;
    if (!sitemapPaths.has(pagePath)) {
      push('CONTENT_SITEMAP_MISSING_PAGE', 'error', pagePath, `Indexable page "${pagePath}" is missing from sitemap.xml`);
    }
  }
}

// ---------------------------------------------------------------------------
// Gate 2: auditAnalyticsContract
// ---------------------------------------------------------------------------

const FORBIDDEN_PII_KEYS: ReadonlySet<string> = new Set([
  'email',
  'e_mail',
  'user_email',
  'customer_email',
  'phone',
  'phone_number',
  'mobile',
  'tel',
  'telephone',
  'ssn',
  'social_security',
  'social_security_number',
  'password',
  'passwd',
  'pwd',
  'secret',
  'client_secret',
  'token',
  'access_token',
  'refresh_token',
  'auth_token',
  'id_token',
  'session_token',
  'api_key',
  'apikey',
  'ip',
  'ip_address',
  'client_ip',
  'remote_ip',
  'remote_addr',
  'credit_card',
  'card_number',
  'cc_number',
  'pan',
  'cvv',
  'cvc',
  'iban',
  'bank_account',
  'passport',
  'passport_number',
  'dob',
  'date_of_birth',
  'birth_date',
  'full_name',
  'first_name',
  'last_name',
  'street_address',
  'home_address',
]);

const EMAIL_VALUE_RX = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i;
const SSN_VALUE_RX = /\b\d{3}-\d{2}-\d{4}\b/;
const IPV4_VALUE_RX = /\b(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\b/;
const PHONE_VALUE_RX = /(?:^|[\s(])(?:\+\d{1,3}[\s.-]?)?(?:\(\d{3}\)|\d{3})[\s.-]\d{3}[\s.-]\d{4}(?:\b|$)/;
const JWT_VALUE_RX = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/;
const SECRET_TOKEN_VALUE_RX = /(?:^Bearer\s+\S{8,}|\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{12,}\b|\bgh[pousr]_[A-Za-z0-9]{20,}\b)/i;
const CARD_CANDIDATE_RX = /\b(?:\d[ -]?){13,19}\b/g;

function normalizePiiKey(key: string): string {
  return key
    .replaceAll(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replaceAll(/[^a-zA-Z0-9]+/g, '_')
    .replaceAll(/^_+|_+$/g, '')
    .toLowerCase();
}

function passesLuhn(digits: string): boolean {
  if (digits.length < 13 || digits.length > 19) return false;
  let sum = 0;
  let dbl = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    const d = digits.charCodeAt(i) - 48;
    if (d < 0 || d > 9) return false;
    let add = dbl ? d * 2 : d;
    if (add > 9) add -= 9;
    sum += add;
    dbl = !dbl;
  }
  return sum % 10 === 0;
}

function detectPiiInString(value: string): string | null {
  if (EMAIL_VALUE_RX.test(value)) return 'email';
  if (SSN_VALUE_RX.test(value)) return 'ssn';
  if (JWT_VALUE_RX.test(value) || SECRET_TOKEN_VALUE_RX.test(value)) return 'token';
  if (IPV4_VALUE_RX.test(value)) return 'ip-address';
  if (PHONE_VALUE_RX.test(value)) return 'phone';
  for (const m of value.matchAll(CARD_CANDIDATE_RX)) {
    const digits = m[0].replaceAll(/[^0-9]/g, '');
    if (passesLuhn(digits)) return 'credit-card';
  }
  return null;
}

const STRICT_UTC_ISO_RX = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?Z$/;

function parseStrictUtcIsoMs(raw: unknown): number | null {
  if (typeof raw !== 'string') return null;
  const m = STRICT_UTC_ISO_RX.exec(raw);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = Number(m[6]);
  const ms = m[7] ? Number(m[7].padEnd(3, '0')) : 0;
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) return null;
  const epoch = Date.UTC(year, month - 1, day, hour, minute, second, ms);
  const check = new Date(epoch);
  if (check.getUTCFullYear() !== year || check.getUTCMonth() + 1 !== month || check.getUTCDate() !== day) {
    return null;
  }
  return epoch;
}

function matchesPropertyType(value: unknown, spec: AnalyticsPropertySpec): boolean {
  switch (spec.type) {
    case 'string':
      return typeof value === 'string';
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'integer':
      return typeof value === 'number' && Number.isSafeInteger(value);
    case 'boolean':
      return typeof value === 'boolean';
    case 'enum':
      return (spec.enumValues ?? []).some(v => v === value);
    default:
      return false;
  }
}

function scanValueForPii(
  value: unknown,
  path: string,
  forbiddenKeys: ReadonlySet<string>,
  onKeyLeak: (keyPath: string, normalizedKey: string) => void,
  onValueLeak: (valPath: string, piiKind: string) => void,
  depth = 0,
): void {
  if (depth > 8 || value === null || value === undefined) return;
  if (typeof value === 'string') {
    const kind = detectPiiInString(value);
    if (kind !== null) onValueLeak(path, kind);
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      scanValueForPii(value[i], `${path}[${i}]`, forbiddenKeys, onKeyLeak, onValueLeak, depth + 1);
    }
    return;
  }
  if (isRecord(value)) {
    for (const [k, v] of Object.entries(value)) {
      const nextPath = path ? `${path}.${k}` : k;
      const norm = normalizePiiKey(k);
      if (forbiddenKeys.has(norm)) {
        onKeyLeak(nextPath, norm);
      }
      scanValueForPii(v, nextPath, forbiddenKeys, onKeyLeak, onValueLeak, depth + 1);
    }
  }
}

export function auditAnalyticsContract(input: AnalyticsContractInput): ProductDomainReport {
  const all: ProductFinding[] = [];
  const push = (
    code: ProductFindingCode,
    severity: ProductFindingSeverity,
    subject: string,
    message: string,
    detail?: Readonly<Record<string, string | number | boolean>>,
  ) => {
    all.push({ domain: 'analytics', code, severity, subject, message, ...(detail ? { detail } : {}) });
  };

  const forbiddenKeys = new Set<string>(FORBIDDEN_PII_KEYS);
  for (const extra of input.extraForbiddenPropertyKeys ?? []) {
    const norm = normalizePiiKey(extra);
    if (norm) forbiddenKeys.add(norm);
  }

  if (input.schemas.length === 0) {
    push('ANALYTICS_EMPTY_SCHEMAS', 'error', 'schemas', 'analytics contract requires at least one declared event schema');
  }
  if (input.events.length === 0) {
    push('ANALYTICS_EMPTY_EVENTS', 'error', 'events', 'analytics contract requires at least one sample event payload');
  }

  const schemaMap = new Map<string, AnalyticsEventSchema>();
  for (const schema of input.schemas) {
    if (!schema.name.trim() || !Number.isSafeInteger(schema.version) || schema.version < 1) {
      push('ANALYTICS_INVALID_SCHEMA', 'error', schema.name || '(unnamed)', 'Event schema must have a non-empty name and positive integer version');
      continue;
    }
    if (schemaMap.has(schema.name)) {
      push('ANALYTICS_DUPLICATE_SCHEMA', 'error', schema.name, `Duplicate analytics event schema "${schema.name}"`);
      continue;
    }
    schemaMap.set(schema.name, schema);
    for (const propName of Object.keys(schema.properties)) {
      const norm = normalizePiiKey(propName);
      if (forbiddenKeys.has(norm)) {
        push(
          'ANALYTICS_SCHEMA_PII_KEY',
          'error',
          `${schema.name}.${propName}`,
          `Schema "${schema.name}" declares forbidden PII property "${propName}"`,
        );
      }
    }
  }

  interface ParsedEventRecord {
    readonly index: number;
    readonly eventName: string;
    readonly sessionId: string;
    readonly timestampMs: number | null;
  }
  const parsedEvents: ParsedEventRecord[] = [];

  for (let i = 0; i < input.events.length; i += 1) {
    const ev = input.events[i];
    if (!ev) continue;
    const subject = `events[${i}](${ev.eventName || 'unknown'})`;
    const schema = schemaMap.get(ev.eventName);
    if (!schema) {
      push('ANALYTICS_UNDECLARED_EVENT', 'error', subject, `Undeclared ad-hoc analytics event "${ev.eventName}"`);
    }

    if (typeof ev.eventVersion !== 'number' || !Number.isSafeInteger(ev.eventVersion) || ev.eventVersion < 1) {
      push('ANALYTICS_MISSING_EVENT_VERSION', 'error', subject, `Event "${ev.eventName}" is missing a valid positive integer eventVersion`);
    } else if (schema && ev.eventVersion !== schema.version) {
      push(
        'ANALYTICS_VERSION_MISMATCH',
        'error',
        subject,
        `Event "${ev.eventName}" emitted version ${ev.eventVersion}, expected ${schema.version}`,
        { emitted: ev.eventVersion, expected: schema.version },
      );
    }

    const tsMs = parseStrictUtcIsoMs(ev.timestampUtc);
    if (tsMs === null) {
      push('ANALYTICS_INVALID_TIMESTAMP', 'error', subject, `Event "${ev.eventName}" has missing or non-UTC ISO-8601 timestampUtc`);
    }

    if (typeof ev.userId === 'string') {
      const userIdPii = detectPiiInString(ev.userId);
      if (userIdPii !== null) {
        push('ANALYTICS_PII_VALUE_LEAK', 'error', `${subject}.userId`, `Event "${ev.eventName}" userId leaks PII (${userIdPii})`, {
          piiKind: userIdPii,
        });
      }
    }

    const props = ev.properties ?? {};
    scanValueForPii(
      props,
      'properties',
      forbiddenKeys,
      (keyPath, normKey) => {
        push('ANALYTICS_PII_KEY_LEAK', 'error', `${subject}.${keyPath}`, `Event "${ev.eventName}" contains forbidden PII key "${keyPath}"`, {
          normalizedKey: normKey,
        });
      },
      (valPath, piiKind) => {
        push('ANALYTICS_PII_VALUE_LEAK', 'error', `${subject}.${valPath}`, `Event "${ev.eventName}" leaks ${piiKind} value in "${valPath}"`, {
          piiKind,
        });
      },
    );

    if (schema) {
      for (const [propKey, propSpec] of Object.entries(schema.properties)) {
        const hasProp = Object.hasOwn(props, propKey) && props[propKey] !== undefined;
        if (!hasProp) {
          if (propSpec.required) {
            push('ANALYTICS_MISSING_REQUIRED_PROPERTY', 'error', `${subject}.${propKey}`, `Missing required property "${propKey}" on "${ev.eventName}"`);
          }
          continue;
        }
        if (!matchesPropertyType(props[propKey], propSpec)) {
          push(
            'ANALYTICS_PROPERTY_TYPE_MISMATCH',
            'error',
            `${subject}.${propKey}`,
            `Property "${propKey}" on "${ev.eventName}" does not match expected type "${propSpec.type}"`,
          );
        }
      }
      if (!schema.allowAdditionalProperties) {
        for (const propKey of Object.keys(props)) {
          if (!Object.hasOwn(schema.properties, propKey)) {
            push('ANALYTICS_UNDECLARED_PROPERTY', 'error', `${subject}.${propKey}`, `Undeclared property "${propKey}" on "${ev.eventName}"`);
          }
        }
      }
    }

    parsedEvents.push({
      index: i,
      eventName: ev.eventName,
      sessionId: ev.sessionId ?? '__default__',
      timestampMs: tsMs,
    });
  }

  for (const funnel of input.funnels ?? []) {
    if (funnel.steps.length < 2) {
      push('ANALYTICS_FUNNEL_UNDECLARED_STEP', 'error', funnel.name, `Funnel "${funnel.name}" must define at least 2 ordered steps`);
      continue;
    }
    for (const step of funnel.steps) {
      if (!schemaMap.has(step)) {
        push('ANALYTICS_FUNNEL_UNDECLARED_STEP', 'error', funnel.name, `Funnel "${funnel.name}" references undeclared step "${step}"`);
      }
    }
    const stepIndex = new Map<string, number>();
    for (const [idx, step] of funnel.steps.entries()) stepIndex.set(step, idx);

    const bySession = new Map<string, ParsedEventRecord[]>();
    for (const rec of parsedEvents) {
      if (!stepIndex.has(rec.eventName)) continue;
      const list = bySession.get(rec.sessionId) ?? [];
      list.push(rec);
      bySession.set(rec.sessionId, list);
    }

    const strictOrder = funnel.strictOrder ?? true;
    for (const [sessionId, records] of bySession) {
      const seenAt = new Map<number, number | null>();
      for (const rec of records) {
        const idx = stepIndex.get(rec.eventName);
        if (idx === undefined) continue;
        if (strictOrder && idx > 0 && !seenAt.has(idx - 1)) {
          const requiredStep = funnel.steps[idx - 1] ?? '';
          push(
            'ANALYTICS_FUNNEL_OUT_OF_ORDER',
            'error',
            `${funnel.name}:${sessionId}`,
            `Funnel "${funnel.name}" session "${sessionId}" emitted "${rec.eventName}" before prerequisite "${requiredStep}"`,
            { eventIndex: rec.index },
          );
        }
        const prevTs = idx > 0 ? seenAt.get(idx - 1) : undefined;
        if (prevTs !== undefined && prevTs !== null && rec.timestampMs !== null && rec.timestampMs < prevTs) {
          push(
            'ANALYTICS_FUNNEL_TIMESTAMP_REGRESSION',
            'error',
            `${funnel.name}:${sessionId}`,
            `Funnel "${funnel.name}" session "${sessionId}" timestamp regressed at "${rec.eventName}"`,
            { eventIndex: rec.index },
          );
        }
        if (!seenAt.has(idx)) {
          seenAt.set(idx, rec.timestampMs);
        }
      }
    }
  }

  return makeReport('analytics', input.events.length, all);
}

// ---------------------------------------------------------------------------
// Gate 3: auditLocalizationParity
// ---------------------------------------------------------------------------

function extractPlaceholders(template: string): readonly string[] {
  const found = new Set<string>();
  // Double-brace {{name}}, percent-brace %{name}, single-brace {name} or ICU {name, plural, ...}
  for (const m of template.matchAll(/\{\{\s*([A-Za-z_][A-Za-z0-9_.-]*)\s*\}\}/g)) {
    if (m[1]) found.add(`{{${m[1]}}}`);
  }
  const withoutDouble = template.replaceAll(/\{\{\s*[A-Za-z_][A-Za-z0-9_.-]*\s*\}\}/g, '');
  for (const m of withoutDouble.matchAll(/%\{\s*([A-Za-z_][A-Za-z0-9_.-]*)\s*\}/g)) {
    if (m[1]) found.add(`%{${m[1]}}`);
  }
  const withoutPercent = withoutDouble.replaceAll(/%\{\s*[A-Za-z_][A-Za-z0-9_.-]*\s*\}/g, '');
  for (const m of withoutPercent.matchAll(/\{\s*([A-Za-z_][A-Za-z0-9_.-]*)\s*(?:,[^}]*)?\}/g)) {
    if (m[1]) found.add(`{${m[1]}}`);
  }
  for (const m of withoutPercent.matchAll(/%(?:\d+\$)?[sdif]/g)) {
    found.add(m[0]);
  }
  return [...found].toSorted();
}

const HARDCODED_CURRENCY_PATTERNS: readonly RegExp[] = [
  /(?:^|[\s'"`>(])([$£€¥₫₹])\s*\d+(?:[.,]\d+)?/g,
  /\d+(?:[.,]\d+)?\s*([£€¥₫₹])/g,
  /([£€¥₫₹])\s*\$\{/g,
  /(?:['"`>]\s*)\$\$\{/g,
  /([£€¥₫₹])\s*\{[A-Za-z_][A-Za-z0-9_.]*\}/g,
  />\s*([$£€¥₫₹])\s*\{[A-Za-z_][A-Za-z0-9_.]*\}/g,
  /(['"`])\s*([$£€¥₫₹])\s*\1\s*\+/g,
];

const UNFORMATTED_FLOAT_PRICE_PATTERNS: readonly RegExp[] = [
  /\b(?:price|amount|total|subtotal|cost|tax|fee|balance|rate|discount)[A-Za-z0-9_]*\s*\.\s*toFixed\s*\(\s*2\s*\)/gi,
  /\b(?:priceCents|amountCents|totalCents|amountMinor|totalMinor|cents)\s*\/\s*100\b/g,
];

export function auditLocalizationParity(input: LocalizationParityInput): ProductDomainReport {
  const all: ProductFinding[] = [];
  const push = (
    code: ProductFindingCode,
    severity: ProductFindingSeverity,
    subject: string,
    message: string,
    detail?: Readonly<Record<string, string | number | boolean>>,
  ) => {
    all.push({ domain: 'localization', code, severity, subject, message, ...(detail ? { detail } : {}) });
  };

  const refLocale = input.referenceLocale.trim();
  const refDict = Object.hasOwn(input.dictionaries, refLocale) ? input.dictionaries[refLocale] : undefined;
  let checked = 0;

  if (!refLocale || !refDict) {
    push('L10N_MISSING_REFERENCE_LOCALE', 'error', refLocale || '(empty)', `Reference locale "${refLocale}" is missing from dictionaries`);
    return makeReport('localization', 0, all);
  }

  const refKeys = Object.keys(refDict).toSorted();
  if (refKeys.length === 0) {
    push('L10N_EMPTY_REFERENCE_DICTIONARY', 'error', refLocale, `Reference locale "${refLocale}" dictionary has zero keys`);
    return makeReport('localization', 0, all);
  }

  const refPlaceholders = new Map<string, readonly string[]>();
  for (const key of refKeys) {
    checked += 1;
    const val = refDict[key] ?? '';
    if (!val.trim()) {
      push('L10N_EMPTY_TRANSLATION', 'error', `${refLocale}:${key}`, `Reference locale "${refLocale}" has empty value for key "${key}"`);
    }
    refPlaceholders.set(key, extractPlaceholders(val));
  }

  for (const reqLocale of input.requiredLocales ?? []) {
    if (!Object.hasOwn(input.dictionaries, reqLocale)) {
      push('L10N_MISSING_LOCALE', 'error', reqLocale, `Required locale "${reqLocale}" is missing from dictionaries`);
    }
  }

  const refKeySet = new Set(refKeys);
  for (const [locale, dict] of Object.entries(input.dictionaries)) {
    if (locale === refLocale) continue;
    const targetKeys = Object.keys(dict).toSorted();
    for (const key of refKeys) {
      checked += 1;
      if (!Object.hasOwn(dict, key)) {
        push('L10N_MISSING_KEY', 'error', `${locale}:${key}`, `Locale "${locale}" is missing key "${key}" present in "${refLocale}"`);
        continue;
      }
      const val = dict[key] ?? '';
      if (!val.trim()) {
        push('L10N_EMPTY_TRANSLATION', 'error', `${locale}:${key}`, `Locale "${locale}" has empty translation for key "${key}"`);
        continue;
      }
      const expectedPh = refPlaceholders.get(key) ?? [];
      const actualPh = extractPlaceholders(val);
      if (expectedPh.length !== actualPh.length || expectedPh.some((p, idx) => p !== actualPh[idx])) {
        push(
          'L10N_PLACEHOLDER_MISMATCH',
          'error',
          `${locale}:${key}`,
          `Locale "${locale}" key "${key}" placeholders [${actualPh.join(', ')}] do not match "${refLocale}" [${expectedPh.join(', ')}]`,
        );
      }
    }
    for (const key of targetKeys) {
      if (!refKeySet.has(key)) {
        push('L10N_ORPHAN_KEY', 'error', `${locale}:${key}`, `Locale "${locale}" contains orphan key "${key}" absent from "${refLocale}"`);
      }
    }
  }

  for (const snippet of input.uiSources ?? []) {
    checked += 1;
    const lines = snippet.content.split(/\r?\n/);
    for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
      const line = lines[lineIdx] ?? '';
      if (/Intl\.NumberFormat/.test(line)) continue;
      for (const rx of HARDCODED_CURRENCY_PATTERNS) {
        rx.lastIndex = 0;
        const m = rx.exec(line);
        if (m) {
          push(
            'L10N_HARDCODED_CURRENCY',
            'error',
            `${snippet.path}:${lineIdx + 1}`,
            `Hardcoded currency symbol detected in "${snippet.path}" line ${lineIdx + 1}; use Intl.NumberFormat`,
            { line: lineIdx + 1, match: m[0].trim() },
          );
          break;
        }
      }
      for (const rx of UNFORMATTED_FLOAT_PRICE_PATTERNS) {
        rx.lastIndex = 0;
        const m = rx.exec(line);
        if (m) {
          push(
            'L10N_UNFORMATTED_FLOAT_PRICE',
            'error',
            `${snippet.path}:${lineIdx + 1}`,
            `Unformatted float price expression "${m[0]}" in "${snippet.path}" line ${lineIdx + 1}; format minor units via Intl.NumberFormat`,
            { line: lineIdx + 1, match: m[0] },
          );
          break;
        }
      }
    }
  }

  return makeReport('localization', checked, all);
}

// ---------------------------------------------------------------------------
// Gate 4: auditRegulatedTrades
// ---------------------------------------------------------------------------

const STRONG_AGE_VERIFICATION: ReadonlySet<AgeVerificationMethod> = new Set([
  'id-document',
  'third-party-kyc',
  'credit-card-av',
]);

const VERTICAL_DISCLAIMER_KEYWORDS: Readonly<Record<RegulatedVertical, RegExp>> = {
  'hospitality-alcohol': /\b(?:alcohol|drinking\s+age|responsibl|18\+|21\+|intoxicat|challenge\s+25)\b/i,
  'pharmacy-health': /\b(?:pharmac|medical|prescription|doctor|physician|healthcare|dosage|consult)\b/i,
  'financial-subscription': /\b(?:renew|billing|cancel|financial|regulated|risk|fee|terms)\b/i,
  'adult-age-gated': /\b(?:adult|18\+|age[- ]verified|explicit|consent|mature)\b/i,
  'consumer-goods': /\b(?:warranty|statutory|consumer\s+rights|return|guarantee|cooling[- ]off)\b/i,
};

function isValidPolicyUrl(raw: string | undefined): boolean {
  if (!raw || !raw.trim()) return false;
  const trimmed = raw.trim();
  if (trimmed.startsWith('/')) return trimmed.length > 1 && !trimmed.includes(' ');
  const parsed = parseUrlSafe(trimmed);
  return parsed !== null && parsed.protocol === 'https:' && !isLeakedHost(parsed.hostname);
}

export function auditRegulatedTrades(input: RegulatedTradesInput): ProductDomainReport {
  const all: ProductFinding[] = [];
  const push = (
    code: ProductFindingCode,
    severity: ProductFindingSeverity,
    subject: string,
    message: string,
    detail?: Readonly<Record<string, string | number | boolean>>,
  ) => {
    all.push({ domain: 'regulated-trades', code, severity, subject, message, ...(detail ? { detail } : {}) });
  };

  if (input.items.length === 0) {
    push('TRADE_EMPTY_CATALOG', 'error', 'items', 'regulated-trades audit requires at least one catalog/checkout item');
    return makeReport('regulated-trades', 0, all);
  }

  for (const item of input.items) {
    const subject = `${item.vertical}:${item.id}`;
    const { vertical, ageGate, licenseGate, pricing } = item;

    // 1. Age & License Gate requirements by vertical
    if (vertical === 'hospitality-alcohol') {
      if (!ageGate || !ageGate.enabled || ageGate.minAge < 18) {
        push('TRADE_MISSING_AGE_GATE', 'error', subject, `Alcohol item "${item.id}" requires an enabled age gate (minAge >= 18)`);
      } else if (!ageGate.serverEnforced || ageGate.verificationMethod === 'none') {
        push('TRADE_WEAK_AGE_GATE', 'error', subject, `Alcohol item "${item.id}" age gate must be server-enforced with an active verification method`);
      }
      if (!licenseGate || !licenseGate.required || !licenseGate.licenseReference?.trim()) {
        push('TRADE_MISSING_LICENSE_GATE', 'error', subject, `Alcohol item "${item.id}" requires a verified premises/liquor license reference`);
      }
    } else if (vertical === 'adult-age-gated') {
      if (!ageGate || !ageGate.enabled || ageGate.minAge < 18) {
        push('TRADE_MISSING_AGE_GATE', 'error', subject, `Adult item "${item.id}" requires an enabled 18+ age gate`);
      } else if (!ageGate.serverEnforced || !STRONG_AGE_VERIFICATION.has(ageGate.verificationMethod)) {
        push(
          'TRADE_WEAK_AGE_GATE',
          'error',
          subject,
          `Adult item "${item.id}" requires server-enforced verified age assurance (id-document, third-party-kyc, or credit-card-av)`,
        );
      }
    } else if (vertical === 'pharmacy-health') {
      if (!ageGate || !ageGate.enabled || ageGate.minAge < 18 || !ageGate.serverEnforced) {
        push('TRADE_MISSING_AGE_GATE', 'error', subject, `Pharmacy/health item "${item.id}" requires a server-enforced age gate (minAge >= 18)`);
      }
      if (!licenseGate || !licenseGate.required || !licenseGate.verifiedBeforeCheckout
        || !licenseGate.licenseType?.trim() || !licenseGate.licenseReference?.trim()) {
        push(
          'TRADE_MISSING_LICENSE_GATE',
          'error',
          subject,
          `Pharmacy/health item "${item.id}" requires pre-checkout pharmacy/prescription license verification`,
        );
      }
    } else if (vertical === 'financial-subscription') {
      if (!ageGate || !ageGate.enabled || ageGate.minAge < 18 || !ageGate.serverEnforced) {
        push('TRADE_MISSING_AGE_GATE', 'error', subject, `Financial/subscription item "${item.id}" requires a server-enforced 18+ age gate`);
      }
      if (pricing.recurringInterval !== undefined && !pricing.renewalNoticeDisclosed) {
        push('TRADE_MISSING_RENEWAL_DISCLOSURE', 'error', subject, `Recurring item "${item.id}" must disclose auto-renewal terms upfront`);
      }
    }

    // 2. Pricing transparency & anti-drip-pricing
    if (!/^[A-Z]{3}$/.test(pricing.currency)) {
      push('TRADE_INVALID_CURRENCY', 'error', subject, `Item "${item.id}" has invalid ISO-4217 currency code "${pricing.currency}"`);
    }
    const validTotals = Number.isSafeInteger(pricing.advertisedTotalMinor) && pricing.advertisedTotalMinor >= 0
      && Number.isSafeInteger(pricing.finalTotalMinor) && pricing.finalTotalMinor >= 0;
    if (!validTotals) {
      push('TRADE_INVALID_PRICE_AMOUNT', 'error', subject, `Item "${item.id}" totals must be non-negative safe integers in minor units`);
    }
    if (!pricing.taxDisclosed) {
      push('TRADE_TAX_NOT_DISCLOSED', 'error', subject, `Item "${item.id}" must disclose applicable tax upfront`);
    }

    let mandatorySum = 0;
    let linesValid = true;
    for (const line of pricing.lines) {
      if (!Number.isSafeInteger(line.amountMinor)) {
        linesValid = false;
        push('TRADE_INVALID_PRICE_AMOUNT', 'error', subject, `Price line "${line.label}" on "${item.id}" must use integer minor units`);
        continue;
      }
      if (line.kind !== 'optional-addon') {
        mandatorySum += line.amountMinor;
        if (!line.disclosedUpfront && (line.kind === 'mandatory-fee' || line.kind === 'shipping' || line.kind === 'tax')) {
          push(
            'TRADE_DRIP_PRICING_HIDDEN_FEE',
            'error',
            subject,
            `Drip pricing detected on "${item.id}": mandatory ${line.kind} "${line.label}" (${line.amountMinor}) not disclosed upfront`,
            { amountMinor: line.amountMinor },
          );
        }
      }
    }
    if (validTotals && linesValid && pricing.lines.length > 0 && mandatorySum !== pricing.finalTotalMinor) {
      push(
        'TRADE_TOTAL_ARITHMETIC_MISMATCH',
        'error',
        subject,
        `Item "${item.id}" mandatory price lines sum to ${mandatorySum} minor units, but finalTotalMinor is ${pricing.finalTotalMinor}`,
        { lineSum: mandatorySum, finalTotalMinor: pricing.finalTotalMinor },
      );
    }
    if (validTotals && pricing.finalTotalMinor > pricing.advertisedTotalMinor) {
      push(
        'TRADE_DRIP_PRICING_TOTAL_INFLATION',
        'error',
        subject,
        `Drip pricing detected on "${item.id}": finalTotalMinor (${pricing.finalTotalMinor}) exceeds advertisedTotalMinor (${pricing.advertisedTotalMinor})`,
        { advertisedTotalMinor: pricing.advertisedTotalMinor, finalTotalMinor: pricing.finalTotalMinor },
      );
    }
    if (vertical === 'hospitality-alcohol' || vertical === 'pharmacy-health' || vertical === 'consumer-goods') {
      if (!pricing.unitPriceDisclosed || !pricing.unitLabel?.trim()) {
        push('TRADE_MISSING_UNIT_PRICE', 'error', subject, `Item "${item.id}" (${vertical}) must disclose unit price and unitLabel`);
      }
    }

    // 3. Cancellation & Refund policies
    if (!isValidPolicyUrl(item.cancellationPolicyUrl)) {
      push('TRADE_MISSING_CANCELLATION_POLICY', 'error', subject, `Item "${item.id}" is missing a valid cancellationPolicyUrl`);
    }
    if (!isValidPolicyUrl(item.refundPolicyUrl)) {
      push('TRADE_MISSING_REFUND_POLICY', 'error', subject, `Item "${item.id}" is missing a valid refundPolicyUrl`);
    }

    // 4. Statutory disclaimers
    const disclaimers = (item.statutoryDisclaimers ?? []).map(d => d.trim()).filter(d => d.length >= 12);
    const keywordRx = VERTICAL_DISCLAIMER_KEYWORDS[vertical];
    if (disclaimers.length === 0 || !disclaimers.some(d => keywordRx.test(d))) {
      push(
        'TRADE_MISSING_STATUTORY_DISCLAIMER',
        'error',
        subject,
        `Item "${item.id}" (${vertical}) is missing required statutory disclaimer`,
      );
    }
  }

  return makeReport('regulated-trades', input.items.length, all);
}

// ---------------------------------------------------------------------------
// Unified entry point: auditProductIntegrity
// ---------------------------------------------------------------------------

export function auditProductIntegrity(input: ProductIntegrityInput): ProductIntegrityReport {
  const domains: Partial<Record<ProductGateDomain, ProductDomainReport>> = {};
  const domainsRun: ProductGateDomain[] = [];

  if (input.contentDistribution !== undefined) {
    domains['content-distribution'] = auditContentDistribution(input.contentDistribution);
    domainsRun.push('content-distribution');
  }
  if (input.analytics !== undefined) {
    domains['analytics'] = auditAnalyticsContract(input.analytics);
    domainsRun.push('analytics');
  }
  if (input.localization !== undefined) {
    domains['localization'] = auditLocalizationParity(input.localization);
    domainsRun.push('localization');
  }
  if (input.regulatedTrades !== undefined) {
    domains['regulated-trades'] = auditRegulatedTrades(input.regulatedTrades);
    domainsRun.push('regulated-trades');
  }

  const findings: ProductFinding[] = [];
  const warnings: ProductFinding[] = [];

  if (domainsRun.length === 0) {
    findings.push({
      domain: 'content-distribution',
      code: 'NO_DOMAINS_CONFIGURED',
      severity: 'error',
      subject: 'input',
      message: 'At least one product-integrity domain (contentDistribution, analytics, localization, regulatedTrades) must be provided',
    });
  } else {
    for (const d of domainsRun) {
      const rep = domains[d];
      if (!rep) continue;
      findings.push(...rep.findings);
      warnings.push(...rep.warnings);
    }
  }

  const domainsPassed = domainsRun.filter(d => domains[d]?.ok === true).length;
  const domainsFailed = domainsRun.length - domainsPassed;
  const okVerdict = findings.length === 0;

  return {
    schema: PRODUCT_INTEGRITY_SCHEMA,
    ok: okVerdict,
    verdict: okVerdict ? 'ALLOW' : 'BLOCK',
    domainsRun,
    domains,
    findings,
    warnings,
    summary: {
      errors: findings.length,
      warnings: warnings.length,
      domainsPassed,
      domainsFailed,
    },
  };
}

// ---------------------------------------------------------------------------
// Strict input parsers (zero raw JSON.parse — uses parseStrictJson)
// ---------------------------------------------------------------------------

function asStringArray(raw: unknown, field: string): Parsed<readonly string[]> {
  if (!Array.isArray(raw) || !raw.every(v => typeof v === 'string')) {
    return err(`${field} must be an array of strings`);
  }
  return ok(raw);
}

function parseContentDistributionInput(raw: unknown): Parsed<ContentDistributionInput> {
  if (!isRecord(raw)) return err('contentDistribution must be an object');
  if (typeof raw['siteOrigin'] !== 'string') return err('contentDistribution.siteOrigin must be a string');
  if (!Array.isArray(raw['pages'])) return err('contentDistribution.pages must be an array');

  const pages: ContentPageSpec[] = [];
  for (let i = 0; i < raw['pages'].length; i += 1) {
    const p = raw['pages'][i];
    if (!isRecord(p) || typeof p['path'] !== 'string') return err(`contentDistribution.pages[${i}].path must be a string`);
    let openGraph: OpenGraphMeta | undefined;
    if (p['openGraph'] !== undefined) {
      if (!isRecord(p['openGraph'])) return err(`contentDistribution.pages[${i}].openGraph must be an object`);
      openGraph = {
        ...(typeof p['openGraph']['title'] === 'string' ? { title: p['openGraph']['title'] } : {}),
        ...(typeof p['openGraph']['description'] === 'string' ? { description: p['openGraph']['description'] } : {}),
        ...(typeof p['openGraph']['image'] === 'string' ? { image: p['openGraph']['image'] } : {}),
        ...(typeof p['openGraph']['url'] === 'string' ? { url: p['openGraph']['url'] } : {}),
      };
    }
    const links = p['links'] === undefined ? undefined : asStringArray(p['links'], `pages[${i}].links`);
    if (links && !links.ok) return links;
    const assets = p['assets'] === undefined ? undefined : asStringArray(p['assets'], `pages[${i}].assets`);
    if (assets && !assets.ok) return assets;
    pages.push({
      path: p['path'],
      ...(typeof p['html'] === 'string' ? { html: p['html'] } : {}),
      ...(typeof p['title'] === 'string' ? { title: p['title'] } : {}),
      ...(typeof p['description'] === 'string' ? { description: p['description'] } : {}),
      ...(typeof p['canonicalUrl'] === 'string' ? { canonicalUrl: p['canonicalUrl'] } : {}),
      ...(openGraph !== undefined ? { openGraph } : {}),
      ...(links ? { links: links.value } : {}),
      ...(assets ? { assets: assets.value } : {}),
      ...(typeof p['noindex'] === 'boolean' ? { noindex: p['noindex'] } : {}),
    });
  }

  const knownRoutes = raw['knownRoutes'] === undefined ? undefined : asStringArray(raw['knownRoutes'], 'contentDistribution.knownRoutes');
  if (knownRoutes && !knownRoutes.ok) return knownRoutes;
  const knownAssets = raw['knownAssets'] === undefined ? undefined : asStringArray(raw['knownAssets'], 'contentDistribution.knownAssets');
  if (knownAssets && !knownAssets.ok) return knownAssets;
  const forbiddenHosts = raw['forbiddenHosts'] === undefined ? undefined : asStringArray(raw['forbiddenHosts'], 'contentDistribution.forbiddenHosts');
  if (forbiddenHosts && !forbiddenHosts.ok) return forbiddenHosts;

  return ok({
    siteOrigin: raw['siteOrigin'],
    pages,
    ...(typeof raw['robotsTxt'] === 'string' ? { robotsTxt: raw['robotsTxt'] } : {}),
    ...(typeof raw['sitemapXml'] === 'string' ? { sitemapXml: raw['sitemapXml'] } : {}),
    ...(knownRoutes ? { knownRoutes: knownRoutes.value } : {}),
    ...(knownAssets ? { knownAssets: knownAssets.value } : {}),
    ...(forbiddenHosts ? { forbiddenHosts: forbiddenHosts.value } : {}),
    ...(typeof raw['requireSitemap'] === 'boolean' ? { requireSitemap: raw['requireSitemap'] } : {}),
  });
}

function parseAnalyticsInput(raw: unknown): Parsed<AnalyticsContractInput> {
  if (!isRecord(raw)) return err('analytics must be an object');
  if (!Array.isArray(raw['schemas'])) return err('analytics.schemas must be an array');
  if (!Array.isArray(raw['events'])) return err('analytics.events must be an array');

  const validPropTypes = new Set<AnalyticsPropertyType>(['string', 'number', 'boolean', 'integer', 'enum']);
  const schemas: AnalyticsEventSchema[] = [];
  for (let i = 0; i < raw['schemas'].length; i += 1) {
    const s = raw['schemas'][i];
    if (!isRecord(s) || typeof s['name'] !== 'string' || typeof s['version'] !== 'number' || !isRecord(s['properties'])) {
      return err(`analytics.schemas[${i}] must have name, version, and properties`);
    }
    const props: Record<string, AnalyticsPropertySpec> = {};
    for (const [k, v] of Object.entries(s['properties'])) {
      if (!isRecord(v) || typeof v['type'] !== 'string' || !validPropTypes.has(v['type'] as AnalyticsPropertyType)) {
        return err(`analytics.schemas[${i}].properties.${k} has invalid type`);
      }
      const enumVals = v['enumValues'];
      const validEnums = enumVals === undefined
        || (Array.isArray(enumVals) && enumVals.every(x => typeof x === 'string' || typeof x === 'number' || typeof x === 'boolean'));
      if (!validEnums) {
        return err(`analytics.schemas[${i}].properties.${k}.enumValues must contain primitives`);
      }
      props[k] = {
        type: v['type'] as AnalyticsPropertyType,
        ...(typeof v['required'] === 'boolean' ? { required: v['required'] } : {}),
        ...(enumVals !== undefined ? { enumValues: enumVals } : {}),
      };
    }
    schemas.push({
      name: s['name'],
      version: s['version'],
      properties: props,
      ...(typeof s['allowAdditionalProperties'] === 'boolean' ? { allowAdditionalProperties: s['allowAdditionalProperties'] } : {}),
    });
  }

  const events: AnalyticsEventSample[] = [];
  for (let i = 0; i < raw['events'].length; i += 1) {
    const e = raw['events'][i];
    if (!isRecord(e) || typeof e['eventName'] !== 'string') return err(`analytics.events[${i}].eventName must be a string`);
    if (e['properties'] !== undefined && !isRecord(e['properties'])) return err(`analytics.events[${i}].properties must be an object`);
    events.push({
      eventName: e['eventName'],
      ...(e['eventVersion'] !== undefined ? { eventVersion: e['eventVersion'] } : {}),
      ...(e['timestampUtc'] !== undefined ? { timestampUtc: e['timestampUtc'] } : {}),
      ...(typeof e['sessionId'] === 'string' ? { sessionId: e['sessionId'] } : {}),
      ...(typeof e['userId'] === 'string' ? { userId: e['userId'] } : {}),
      ...(isRecord(e['properties']) ? { properties: e['properties'] } : {}),
    });
  }

  let funnels: AnalyticsFunnelSpec[] | undefined;
  if (raw['funnels'] !== undefined) {
    if (!Array.isArray(raw['funnels'])) return err('analytics.funnels must be an array');
    funnels = [];
    for (let i = 0; i < raw['funnels'].length; i += 1) {
      const f = raw['funnels'][i];
      if (!isRecord(f) || typeof f['name'] !== 'string') return err(`analytics.funnels[${i}].name must be a string`);
      const steps = asStringArray(f['steps'], `analytics.funnels[${i}].steps`);
      if (!steps.ok) return steps;
      funnels.push({
        name: f['name'],
        steps: steps.value,
        ...(typeof f['strictOrder'] === 'boolean' ? { strictOrder: f['strictOrder'] } : {}),
      });
    }
  }

  const extraForbidden = raw['extraForbiddenPropertyKeys'] === undefined
    ? undefined
    : asStringArray(raw['extraForbiddenPropertyKeys'], 'analytics.extraForbiddenPropertyKeys');
  if (extraForbidden && !extraForbidden.ok) return extraForbidden;

  return ok({
    schemas,
    events,
    ...(funnels !== undefined ? { funnels } : {}),
    ...(extraForbidden ? { extraForbiddenPropertyKeys: extraForbidden.value } : {}),
  });
}

function parseLocalizationInput(raw: unknown): Parsed<LocalizationParityInput> {
  if (!isRecord(raw)) return err('localization must be an object');
  if (typeof raw['referenceLocale'] !== 'string') return err('localization.referenceLocale must be a string');
  if (!isRecord(raw['dictionaries'])) return err('localization.dictionaries must be an object');

  const dictionaries: Record<string, Record<string, string>> = {};
  for (const [locale, dict] of Object.entries(raw['dictionaries'])) {
    if (!isRecord(dict)) return err(`localization.dictionaries.${locale} must be an object`);
    const flat: Record<string, string> = {};
    for (const [k, v] of Object.entries(dict)) {
      if (typeof v !== 'string') return err(`localization.dictionaries.${locale}.${k} must be a string`);
      flat[k] = v;
    }
    dictionaries[locale] = flat;
  }

  let uiSources: UiSourceSnippet[] | undefined;
  if (raw['uiSources'] !== undefined) {
    if (!Array.isArray(raw['uiSources'])) return err('localization.uiSources must be an array');
    uiSources = [];
    for (let i = 0; i < raw['uiSources'].length; i += 1) {
      const s = raw['uiSources'][i];
      if (!isRecord(s) || typeof s['path'] !== 'string' || typeof s['content'] !== 'string') {
        return err(`localization.uiSources[${i}] must have string path and content`);
      }
      uiSources.push({ path: s['path'], content: s['content'] });
    }
  }

  const requiredLocales = raw['requiredLocales'] === undefined
    ? undefined
    : asStringArray(raw['requiredLocales'], 'localization.requiredLocales');
  if (requiredLocales && !requiredLocales.ok) return requiredLocales;

  return ok({
    referenceLocale: raw['referenceLocale'],
    dictionaries,
    ...(uiSources !== undefined ? { uiSources } : {}),
    ...(requiredLocales ? { requiredLocales: requiredLocales.value } : {}),
  });
}

function parseRegulatedTradesInput(raw: unknown): Parsed<RegulatedTradesInput> {
  if (!isRecord(raw)) return err('regulatedTrades must be an object');
  if (!Array.isArray(raw['items'])) return err('regulatedTrades.items must be an array');

  const validVerticals = new Set<string>(REGULATED_VERTICALS);
  const validMethods = new Set<string>(['none', 'self-attestation', 'id-document', 'third-party-kyc', 'credit-card-av']);
  const validLineKinds = new Set<string>(['base', 'tax', 'shipping', 'mandatory-fee', 'optional-addon', 'discount']);
  const validIntervals = new Set<string>(['weekly', 'monthly', 'annual']);

  const items: RegulatedCatalogItem[] = [];
  for (let i = 0; i < raw['items'].length; i += 1) {
    const it = raw['items'][i];
    if (!isRecord(it) || typeof it['id'] !== 'string' || typeof it['name'] !== 'string'
      || typeof it['vertical'] !== 'string' || !validVerticals.has(it['vertical']) || !isRecord(it['pricing'])) {
      return err(`regulatedTrades.items[${i}] requires id, name, valid vertical, and pricing`);
    }

    let ageGate: AgeGateConfig | undefined;
    if (it['ageGate'] !== undefined) {
      const ag = it['ageGate'];
      if (!isRecord(ag) || typeof ag['enabled'] !== 'boolean' || typeof ag['minAge'] !== 'number'
        || typeof ag['verificationMethod'] !== 'string' || !validMethods.has(ag['verificationMethod'])
        || typeof ag['serverEnforced'] !== 'boolean') {
        return err(`regulatedTrades.items[${i}].ageGate is invalid`);
      }
      ageGate = {
        enabled: ag['enabled'],
        minAge: ag['minAge'],
        verificationMethod: ag['verificationMethod'] as AgeVerificationMethod,
        serverEnforced: ag['serverEnforced'],
      };
    }

    let licenseGate: LicenseGateConfig | undefined;
    if (it['licenseGate'] !== undefined) {
      const lg = it['licenseGate'];
      if (!isRecord(lg) || typeof lg['required'] !== 'boolean') return err(`regulatedTrades.items[${i}].licenseGate is invalid`);
      licenseGate = {
        required: lg['required'],
        ...(typeof lg['licenseType'] === 'string' ? { licenseType: lg['licenseType'] } : {}),
        ...(typeof lg['verifiedBeforeCheckout'] === 'boolean' ? { verifiedBeforeCheckout: lg['verifiedBeforeCheckout'] } : {}),
        ...(typeof lg['licenseReference'] === 'string' ? { licenseReference: lg['licenseReference'] } : {}),
      };
    }

    const pr = it['pricing'];
    if (typeof pr['currency'] !== 'string' || typeof pr['advertisedTotalMinor'] !== 'number'
      || typeof pr['finalTotalMinor'] !== 'number' || typeof pr['taxDisclosed'] !== 'boolean' || !Array.isArray(pr['lines'])) {
      return err(`regulatedTrades.items[${i}].pricing is invalid`);
    }
    const lines: CheckoutPriceLine[] = [];
    for (let j = 0; j < pr['lines'].length; j += 1) {
      const ln = pr['lines'][j];
      if (!isRecord(ln) || typeof ln['label'] !== 'string' || typeof ln['amountMinor'] !== 'number'
        || typeof ln['kind'] !== 'string' || !validLineKinds.has(ln['kind']) || typeof ln['disclosedUpfront'] !== 'boolean') {
        return err(`regulatedTrades.items[${i}].pricing.lines[${j}] is invalid`);
      }
      lines.push({
        label: ln['label'],
        amountMinor: ln['amountMinor'],
        kind: ln['kind'] as PriceLineKind,
        disclosedUpfront: ln['disclosedUpfront'],
      });
    }
    const interval = pr['recurringInterval'];
    if (interval !== undefined && (typeof interval !== 'string' || !validIntervals.has(interval))) {
      return err(`regulatedTrades.items[${i}].pricing.recurringInterval is invalid`);
    }

    const disclaimers = it['statutoryDisclaimers'] === undefined
      ? undefined
      : asStringArray(it['statutoryDisclaimers'], `regulatedTrades.items[${i}].statutoryDisclaimers`);
    if (disclaimers && !disclaimers.ok) return disclaimers;

    items.push({
      id: it['id'],
      name: it['name'],
      vertical: it['vertical'] as RegulatedVertical,
      ...(ageGate !== undefined ? { ageGate } : {}),
      ...(licenseGate !== undefined ? { licenseGate } : {}),
      pricing: {
        currency: pr['currency'],
        advertisedTotalMinor: pr['advertisedTotalMinor'],
        finalTotalMinor: pr['finalTotalMinor'],
        taxDisclosed: pr['taxDisclosed'],
        ...(typeof pr['unitPriceDisclosed'] === 'boolean' ? { unitPriceDisclosed: pr['unitPriceDisclosed'] } : {}),
        ...(typeof pr['unitLabel'] === 'string' ? { unitLabel: pr['unitLabel'] } : {}),
        lines,
        ...(typeof interval === 'string' ? { recurringInterval: interval as 'weekly' | 'monthly' | 'annual' } : {}),
        ...(typeof pr['renewalNoticeDisclosed'] === 'boolean' ? { renewalNoticeDisclosed: pr['renewalNoticeDisclosed'] } : {}),
      },
      ...(typeof it['cancellationPolicyUrl'] === 'string' ? { cancellationPolicyUrl: it['cancellationPolicyUrl'] } : {}),
      ...(typeof it['refundPolicyUrl'] === 'string' ? { refundPolicyUrl: it['refundPolicyUrl'] } : {}),
      ...(disclaimers ? { statutoryDisclaimers: disclaimers.value } : {}),
      ...(typeof it['region'] === 'string' ? { region: it['region'] } : {}),
    });
  }

  return ok({ items });
}

const ALLOWED_TOP_KEYS: ReadonlySet<string> = new Set([
  'schema',
  'contentDistribution',
  'analytics',
  'localization',
  'regulatedTrades',
]);

export function parseProductIntegrityInput(raw: unknown): Parsed<ProductIntegrityInput> {
  if (!isRecord(raw)) return err('product-integrity input must be an object');
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_TOP_KEYS.has(key)) return err(`unknown product-integrity top-level field: "${key}"`);
  }
  const cd = raw['contentDistribution'] === undefined ? undefined : parseContentDistributionInput(raw['contentDistribution']);
  if (cd && !cd.ok) return cd;
  const an = raw['analytics'] === undefined ? undefined : parseAnalyticsInput(raw['analytics']);
  if (an && !an.ok) return an;
  const l10n = raw['localization'] === undefined ? undefined : parseLocalizationInput(raw['localization']);
  if (l10n && !l10n.ok) return l10n;
  const rt = raw['regulatedTrades'] === undefined ? undefined : parseRegulatedTradesInput(raw['regulatedTrades']);
  if (rt && !rt.ok) return rt;

  return ok({
    ...(cd ? { contentDistribution: cd.value } : {}),
    ...(an ? { analytics: an.value } : {}),
    ...(l10n ? { localization: l10n.value } : {}),
    ...(rt ? { regulatedTrades: rt.value } : {}),
  });
}

export function parseProductIntegrityJson(rawJson: string): Parsed<ProductIntegrityInput> {
  const parsed = parseStrictJson(rawJson);
  if (!parsed.ok) return err(parsed.error);
  return parseProductIntegrityInput(parsed.value);
}
