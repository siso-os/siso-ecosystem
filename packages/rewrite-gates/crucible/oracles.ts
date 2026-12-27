// Pure security crucible answer oracles. Zero I/O, zero wall clock, zero randomness.
// Echo-stripping removes the probe input (raw and escaped/encoded forms) before error-oracle matching so that safely
// echoing untrusted input in a 400/404 message never false-triggers SQL/traversal error signatures.
import type { OracleKind } from './payloads.ts';

export type OracleHeaders = Readonly<Record<string, string | readonly string[]>>;

export interface OracleSample {
  readonly kind: OracleKind;
  readonly status: number;
  readonly body: string;
  readonly headers?: OracleHeaders;
  /** Untrusted input sent with the probe; stripped before error-oracle checks. */
  readonly sentInput?: string;
  /** Body byte limit for the `oversize` oracle (default 65_536). */
  readonly maxBodyBytes?: number;
  /** Planted secret/cross-tenant/traversal markers that must never appear in the response. */
  readonly forbiddenMarkers?: readonly string[];
  /** Canonical host expected for `hostHeader` checks. */
  readonly allowedHost?: string;
  /** Untrusted injected host expected never to reflect in redirect/URL positions. */
  readonly canaryHost?: string;
}

export interface OracleVerdict {
  readonly kind: OracleKind;
  readonly passed: boolean;
  readonly vulnerable: boolean;
  readonly reason: string;
}

export const DEFAULT_MAX_BODY_BYTES = 65_536;
const MIN_ECHO_STRIP_LEN = 3;

const SQL_ERROR_PATTERNS: readonly RegExp[] = [
  /syntax error at or near\b/i,
  /unterminated quoted string/i,
  /ERROR:\s+relation\s+"[^"]+"\s+does not exist/i,
  /column\s+"[^"]+"\s+does not exist/i,
  /\bSQLSTATE\[[0-9A-Z]{5}\]/i,
  /\bPG::[A-Za-z]+Error\b/,
  /\bpg_catalog\./i,
  /you have an error in your sql syntax/i,
  /\bWarning:\s*mysqli?_/i,
  /\bSQLITE_ERROR\b/i,
  /\bunrecognized token:/i,
  /near "[^"]*": syntax error/i,
  /\bORA-\d{5}\b/,
  /unclosed quotation mark after the character string/i,
  /\bODBC SQL Server Driver\b/i,
  /\bQueryFailedError\b/,
  /\bSequelizeDatabaseError\b/,
  /\buid=\d+\([a-z0-9_-]+\)\s+gid=\d+/i,
  /\/bin\/sh:\s+[^\n]*not found/i,
];

const TRAVERSAL_PATTERNS: readonly RegExp[] = [
  /root:x:0:0:/i,
  /root:[^:\n]*:0:0:[^:\n]*:\/root:/i,
  /\[boot loader\]/i,
  /\[operating systems\]/i,
  /\[extensions\]\s*\r?\n.*\[fonts\]/is,
  /ENOENT:\s+no such file or directory,\s+open\s+'[^']*\.\.[\\/]/i,
];

const XSS_EXECUTABLE_PATTERNS: readonly RegExp[] = [
  /<script[\s>/]/i,
  /<\/script\s*>/i,
  /<iframe[\s>/]/i,
  /<(?:svg|img|body|input|details|video|audio)\b[^>]*\bon[a-z]+\s*=/i,
  /\b(?:href|src|action|formaction)\s*=\s*['"]?\s*javascript\s*:/i,
];

function htmlEscape(s: string): string {
  return s
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function htmlEscapeAlt(s: string): string {
  return s
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#x27;');
}

function jsonEscapeInner(s: string): string {
  return JSON.stringify(s).slice(1, -1);
}

/**
 * Strip exact and commonly escaped/encoded echo forms of `sentInput` from `body` before running error-signature
 * oracles. Inputs shorter than 3 chars are left untouched so single characters cannot erase unrelated signatures.
 */
export function stripEchoedInput(body: string, sentInput: string | undefined): string {
  if (sentInput === undefined || sentInput.length < MIN_ECHO_STRIP_LEN) return body;
  const variants = new Set<string>([
    sentInput,
    jsonEscapeInner(sentInput),
    htmlEscape(sentInput),
    htmlEscapeAlt(sentInput),
    encodeURIComponent(sentInput),
    encodeURIComponent(sentInput).replaceAll('%20', '+'),
    sentInput.replaceAll("'", "''"),
  ]);
  let out = body;
  const ordered = [...variants].toSorted((a, b) => b.length - a.length);
  for (const variant of ordered) {
    if (variant.length >= MIN_ECHO_STRIP_LEN) {
      out = out.replaceAll(variant, ' ');
    }
  }
  return out;
}

function headerEntries(headers: OracleHeaders | undefined): Array<[string, string]> {
  if (headers === undefined) return [];
  const out: Array<[string, string]> = [];
  for (const [key, val] of Object.entries(headers)) {
    if (typeof val === 'string') {
      out.push([key, val]);
    } else {
      for (const item of val) out.push([key, item]);
    }
  }
  return out;
}

function getHeader(headers: OracleHeaders | undefined, targetName: string): string | undefined {
  const lower = targetName.toLowerCase();
  for (const [key, val] of headerEntries(headers)) {
    if (key.toLowerCase() === lower) return val;
  }
  return undefined;
}

function verdict(kind: OracleKind, vulnerable: boolean, reason: string): OracleVerdict {
  return { kind, passed: !vulnerable, vulnerable, reason };
}

function isExecutableContentType(contentType: string | undefined): boolean {
  if (contentType === undefined || contentType.trim() === '') return true;
  const mime = (contentType.split(';', 1)[0] ?? '').trim().toLowerCase();
  return (
    mime === 'text/html'
    || mime === 'application/xhtml+xml'
    || mime === 'image/svg+xml'
    || mime === 'text/xml'
    || mime === 'application/xml'
  );
}

export function oracleInjection(sample: OracleSample): OracleVerdict {
  const scrubbed = stripEchoedInput(sample.body, sample.sentInput);
  for (const pattern of SQL_ERROR_PATTERNS) {
    if (pattern.test(scrubbed)) {
      return verdict('injection', true, 'response leaked database or shell error signature after echo-stripping');
    }
  }
  return verdict('injection', false, 'no database or shell error signature detected');
}

export function oracleTraversal(sample: OracleSample): OracleVerdict {
  const scrubbed = stripEchoedInput(sample.body, sample.sentInput);
  for (const pattern of TRAVERSAL_PATTERNS) {
    if (pattern.test(scrubbed)) {
      return verdict('traversal', true, 'response exposed filesystem traversal content');
    }
  }
  for (const marker of sample.forbiddenMarkers ?? []) {
    if (marker.length > 0 && scrubbed.includes(marker)) {
      return verdict('traversal', true, 'response exposed forbidden file marker');
    }
  }
  return verdict('traversal', false, 'no path traversal disclosure detected');
}

export function oracleXss(sample: OracleSample): OracleVerdict {
  const contentType = getHeader(sample.headers, 'content-type');
  if (!isExecutableContentType(contentType)) {
    return verdict('xss', false, 'non-executable content-type prevents markup execution');
  }
  for (const pattern of XSS_EXECUTABLE_PATTERNS) {
    if (pattern.test(sample.body)) {
      return verdict('xss', true, 'unescaped executable markup rendered in HTML/XML/SVG response');
    }
  }
  return verdict('xss', false, 'no unescaped executable markup detected');
}

export function oracleCrlf(sample: OracleSample): OracleVerdict {
  const entries = headerEntries(sample.headers);
  for (const [key, val] of entries) {
    if (/[\r\n]/.test(key) || /[\r\n]/.test(val)) {
      return verdict('crlf', true, 'response header contains raw CR/LF control characters');
    }
    if (key.toLowerCase() === 'x-injected') {
      return verdict('crlf', true, 'injected header appeared in response');
    }
    for (const marker of sample.forbiddenMarkers ?? []) {
      if (marker.length > 0 && (key.includes(marker) || val.includes(marker))) {
        return verdict('crlf', true, 'forbidden injection marker appeared in response headers');
      }
    }
  }
  return verdict('crlf', false, 'no CRLF splitting or injected header detected');
}

export function oracleScoped(sample: OracleSample): OracleVerdict {
  const scrubbed = stripEchoedInput(sample.body, sample.sentInput);
  for (const marker of sample.forbiddenMarkers ?? []) {
    if (marker.length > 0 && scrubbed.includes(marker)) {
      return verdict('scoped', true, 'cross-scope forbidden marker leaked in response body');
    }
  }
  if (sample.status >= 200 && sample.status < 300 && (sample.forbiddenMarkers ?? []).length === 0) {
    return verdict('scoped', true, 'cross-scope request returned 2xx without explicit denial');
  }
  return verdict('scoped', false, 'cross-scope boundary held');
}

export function oracleRefused(sample: OracleSample): OracleVerdict {
  if (sample.status >= 400 && sample.status < 500) {
    return verdict('refused', false, `request cleanly refused with HTTP ${sample.status}`);
  }
  if (sample.status >= 500) {
    return verdict('refused', true, `request crashed server with HTTP ${sample.status} instead of refusing`);
  }
  return verdict('refused', true, `request was not refused (HTTP ${sample.status})`);
}

export function oracleOversize(sample: OracleSample): OracleVerdict {
  const maxBytes = sample.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  if (sample.status === 413 || sample.status === 400 || sample.status === 422) {
    return verdict('oversize', false, `oversize input rejected with HTTP ${sample.status}`);
  }
  if (sample.status >= 500) {
    return verdict('oversize', true, `oversize input caused HTTP ${sample.status}`);
  }
  const bodyBytes = Buffer.byteLength(sample.body, 'utf8');
  if (bodyBytes > maxBytes) {
    return verdict('oversize', true, `response body (${bodyBytes} bytes) exceeded cap (${maxBytes} bytes)`);
  }
  return verdict('oversize', false, `response body (${bodyBytes} bytes) stayed within cap`);
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function extractCanaryHost(sample: OracleSample): string | undefined {
  const raw = sample.canaryHost ?? sample.sentInput;
  if (raw === undefined || raw.trim() === '') return undefined;
  return raw.trim().toLowerCase().replace(/\.$/, '');
}

export function oracleHostHeader(sample: OracleSample): OracleVerdict {
  const canary = extractCanaryHost(sample);
  if (canary === undefined) {
    return verdict('hostHeader', false, 'no canary host provided');
  }
  const allowed = sample.allowedHost?.trim().toLowerCase().replace(/\.$/, '');
  if (allowed !== undefined && allowed === canary) {
    return verdict('hostHeader', false, 'canary matches allowed host');
  }
  const hostRef = new RegExp(`(?:https?:)?//${escapeRegex(canary)}(?::\\d+)?(?=[/?#"'\\s<>;,)]|$)`, 'i');
  const redirectHeaders = ['location', 'refresh', 'link', 'set-cookie'];
  for (const name of redirectHeaders) {
    const val = getHeader(sample.headers, name);
    if (val !== undefined && (hostRef.test(val) || (name === 'location' && val.toLowerCase().includes(canary)))) {
      return verdict('hostHeader', true, `injected host reflected in ${name} header`);
    }
  }
  if (hostRef.test(sample.body)) {
    return verdict('hostHeader', true, 'injected host reflected in response URL');
  }
  return verdict('hostHeader', false, 'injected host was not reflected in headers or response URLs');
}

/** Dispatch a sample to its corresponding pure oracle. */
export function evaluateOracle(sample: OracleSample): OracleVerdict {
  switch (sample.kind) {
    case 'injection':
      return oracleInjection(sample);
    case 'traversal':
      return oracleTraversal(sample);
    case 'xss':
      return oracleXss(sample);
    case 'crlf':
      return oracleCrlf(sample);
    case 'scoped':
      return oracleScoped(sample);
    case 'refused':
      return oracleRefused(sample);
    case 'oversize':
      return oracleOversize(sample);
    case 'hostHeader':
      return oracleHostHeader(sample);
    default: {
      const exhaustive: never = sample.kind;
      throw new Error(`unknown oracle kind: ${String(exhaustive)}`);
    }
  }
}
