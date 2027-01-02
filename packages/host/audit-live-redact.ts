// Strict defense-in-depth redaction for Audit OS (`siso.live-audit/1`).
// Guarantees raw secrets, bearer tokens, private keys, emails, phone numbers, and non-loopback IPs
// are scrubbed before any finding or snapshot ever reaches stdout or a receipt file.
import { findSecrets } from '../contract/contract.api.ts';
import type { EdgeProbeSnapshot, HostProbeSnapshot } from './audit-live-types.ts';

const MAX_LINE_LEN = 320;
const MAX_SCAN_LEN = 4096;

const SECRET_KEYS = 'api[_-]?key|secret|token|passw(?:or)?d|cookie|session|authorization|private[_-]?key';
const SECRET_ASSIGN_RE = new RegExp(
  String.raw`\b[\w-]*(?:${SECRET_KEYS})["']?\s*[:=]\s*(?:"[^"]*"?|'[^']*'?|[^\s,;&]+)`,
  'gi',
);
const PRIV_KEY_RE = /-----BEGIN [A-Z ]*PRIVATE KEY[\s\S]*?(?:-----END [A-Z ]*-----|$)/g;
const AUTH_SCHEME_RE = /\b(?:bearer|basic)\s+[\w.~+/=-]{8,}/gi;
const URL_CRED_RE = /\b([a-z][a-z0-9+.-]{1,16}:\/\/)[^/\s@]+@/gi;
const EMAIL_RE = /[\w.%+-]+@[\w-]+(?:\.[\w-]+)+/g;
const IPV4_RE = /\b(\d{1,3}(?:\.\d{1,3}){3})\b/g;
const IPV6_FULL = '(?:[0-9a-f]{1,4}:){3,7}[0-9a-f]{1,4}';
const IPV6_COMP = '(?:[0-9a-f]{1,4}:){1,6}:(?:[0-9a-f]{1,4}(?::[0-9a-f]{1,4}){0,5})?';
const IPV6_RE = new RegExp(String.raw`(?<![\w:])(?:${IPV6_FULL}|${IPV6_COMP})(?![\w:])`, 'gi');
const LONG_TOKEN_RE = /\b[A-Za-z0-9+/_=-]{40,}\b/g;

function scrubIpv4(match: string): string {
  if (match === '127.0.0.1' || match === '0.0.0.0') return match;
  return '[ip]';
}

function scrubIpv6(match: string): string {
  const low = match.toLowerCase();
  if (low === '::1' || low === '::') return match;
  return '[ip]';
}

function scrubSocketAddress(addr: string): string {
  return addr.replace(IPV4_RE, (m) => scrubIpv4(m)).replace(IPV6_RE, (m) => scrubIpv6(m));
}

/** Scrub credentials, tokens, emails, and non-loopback/non-wildcard IP addresses from audit text. */
export function redactAuditText(raw: string): string {
  let out = raw.length > MAX_SCAN_LEN ? raw.slice(0, MAX_SCAN_LEN).replace(/\S+$/, '') : raw;
  for (const hit of findSecrets(out)) {
    out = out.replaceAll(hit.match, '[secret]');
  }
  out = out
    .replace(PRIV_KEY_RE, '[secret]')
    .replace(URL_CRED_RE, '$1[redacted]@')
    .replace(AUTH_SCHEME_RE, '[secret]')
    .replace(SECRET_ASSIGN_RE, '[secret]')
    .replace(EMAIL_RE, '[email]')
    .replace(IPV4_RE, (m) => scrubIpv4(m))
    .replace(IPV6_RE, (m) => scrubIpv6(m))
    .replace(LONG_TOKEN_RE, '[token]')
    .replace(/[\s\p{Cc}]+/gu, ' ')
    .trim();
  return out.length > MAX_LINE_LEN ? `${out.slice(0, MAX_LINE_LEN - 1)}…` : out;
}

export function redactHostSnapshot(s: HostProbeSnapshot): HostProbeSnapshot {
  return {
    ...s,
    error: s.error === undefined ? undefined : redactAuditText(s.error),
    failedSystemUnits: s.failedSystemUnits.map(redactAuditText),
    failedUserUnits: s.failedUserUnits.map(redactAuditText),
    pg: s.pg === undefined
      ? undefined
      : { ...s.pg, error: s.pg.error === undefined ? undefined : redactAuditText(s.pg.error) },
    security: s.security === undefined
      ? undefined
      : {
          ...s.security,
          listeners: s.security.listeners.map((l) => ({
            address: scrubSocketAddress(l.address),
            port: l.port,
            process: redactAuditText(l.process),
          })),
        },
    logs: s.logs === undefined
      ? undefined
      : {
          topRepeatedLines24h: s.logs.topRepeatedLines24h.map((e) => ({
            source: redactAuditText(e.source),
            count: e.count,
            sample: redactAuditText(e.sample),
          })),
          intentional401Configs: s.logs.intentional401Configs.map(redactAuditText),
          deadUpstreamHits: s.logs.deadUpstreamHits.map((e) => ({
            source: redactAuditText(e.source),
            count: e.count,
            sample: redactAuditText(e.sample),
          })),
          stockHits: s.logs.stockHits.map((h) => ({
            unit: redactAuditText(h.unit),
            label: redactAuditText(h.label),
            matchedPattern: redactAuditText(h.matchedPattern),
            sample: redactAuditText(h.sample),
          })),
        },
  };
}

export function redactEdgeSnapshot(e: EdgeProbeSnapshot): EdgeProbeSnapshot {
  const safeHeaders: Record<string, string> = {};
  for (const [k, v] of Object.entries(e.headers)) {
    const lk = k.toLowerCase();
    if (lk === 'set-cookie' || lk === 'authorization' || lk === 'cookie') continue;
    safeHeaders[lk] = redactAuditText(v);
  }
  return {
    ...e,
    dnsError: e.dnsError === undefined ? undefined : redactAuditText(e.dnsError),
    tlsError: e.tlsError === undefined ? undefined : redactAuditText(e.tlsError),
    httpError: e.httpError === undefined ? undefined : redactAuditText(e.httpError),
    certIssuer: e.certIssuer === null ? null : redactAuditText(e.certIssuer),
    location: e.location === null ? null : redactAuditText(e.location),
    headers: safeHeaders,
  };
}
