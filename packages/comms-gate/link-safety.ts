// Pure, fail-closed outbound link-safety guard for client-facing communications.
// Refuses:
//   (a) internal, private, loopback, RFC1918, tailnet/CGNAT, link-local, and internal staging hosts,
//   (b) credential or token parameters in URL query strings, fragments, or embedded userinfo,
//   (c) sign-in, magic-link, OAuth, SSO, and password-reset URLs.
// Finding messages redact query values so tokens or secrets never leak into logs.
import { findSecrets } from '../contract/contract.api.ts';
import { finding } from './finding.ts';
import type { Finding } from './finding.ts';

export interface LinkSafetyPolicy {
  /** Optional allowlist of explicitly approved public hostnames (never bypasses loopback/RFC1918/tailnet or credential checks). */
  readonly allowedHosts?: readonly string[];
  /** When true, sign-in URLs are allowed (default: false, fail-closed). */
  readonly allowSignInLinks?: boolean;
}

export const DEFAULT_LINK_SAFETY_POLICY: LinkSafetyPolicy = {
  allowSignInLinks: false,
};

const URL_CANDIDATE = /\b(?:https?|wss?):\/\/[^\s<>'"`]+/gi;
const TRAILING_PUNCT = /[.,;:!?'"`>}\]]+$/;
const JWT_VALUE = /^eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}$/;

const CREDENTIAL_PARAM_EXACT = new Set([
  'token', 'accesstoken', 'idtoken', 'refreshtoken', 'authtoken', 'sessiontoken',
  'csrftoken', 'xsrftoken', 'magictoken', 'onetime', 'onetimetoken', 'ott',
  'invitetoken', 'resettoken', 'verifytoken', 'jwt', 'bearer', 'auth', 'authorization',
  'apikey', 'accesskey', 'secretkey', 'privatekey', 'clientsecret', 'secret',
  'password', 'passwd', 'pwd', 'pass', 'passcode', 'otp', 'authcode', 'oauthcode',
  'session', 'sessionid', 'sid', 'cookie', 'credential', 'credentials',
  'signature', 'sig', 'xamzsignature', 'xamzsecuritytoken', 'xamzcredential',
  'xgoogsignature', 'xgoogcredential',
]);

const CREDENTIAL_PARAM_SUFFIX = /(?:token|secret|password|passwd|apikey|accesskey|privatekey|credential|credentials|sessionid)$/;

const SIGNIN_PATH_SEGMENTS = new Set([
  'login', 'log-in', 'signin', 'sign-in', 'auth', 'oauth', 'oauth2', 'sso', 'saml', 'oidc',
  'magic-link', 'magiclink', 'password-reset', 'reset-password', 'forgot-password',
  'verify-email', 'confirm-login', 'one-time-login', 'impersonate', 'otp',
]);

const SIGNIN_HOST_PREFIXES = new Set(['login', 'signin', 'sign-in', 'auth', 'sso', 'oauth', 'idp']);

const INTERNAL_SUFFIXES = [
  '.localhost', '.internal', '.local', '.lan', '.home', '.home.arpa', '.corp',
  '.intranet', '.private', '.svc', '.cluster.local', '.localdomain',
  '.ts.net', '.tailscale.net', '.nip.io', '.sslip.io', '.xip.io',
] as const;

const INTERNAL_SUBDOMAIN_EXACT = new Set([
  'staging', 'stg', 'stage', 'preprod', 'pre-prod', 'dev', 'devel',
  'internal', 'intranet', 'private', 'local', 'qa', 'uat',
  'bastion', 'vpn', 'k8s', 'cluster',
]);

const INTERNAL_SUBDOMAIN_COMPOUND = /^(?:staging|stg|internal|preprod|dev|ops|admin|preview|sandbox)-|-(?:staging|stg|internal|preprod|dev|private)$/;

function stripTrailingPunct(raw: string): string {
  let out = raw.replace(TRAILING_PUNCT, '');
  while (out.endsWith(')')) {
    const opens = (out.match(/\(/g) ?? []).length;
    const closes = (out.match(/\)/g) ?? []).length;
    if (closes > opens) out = out.slice(0, -1);
    else break;
  }
  return out;
}

/** Extract http(s) and ws(s) URLs from message text. */
export function extractUrls(text: string): readonly string[] {
  const out: string[] = [];
  for (const match of text.matchAll(URL_CANDIDATE)) {
    const cleaned = stripTrailingPunct(match[0]);
    if (cleaned.length > 0) out.push(cleaned);
  }
  return out;
}

function parseIpv4(host: string): readonly [number, number, number, number] | null {
  const parts = host.split('.');
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    nums.push(n);
  }
  return [nums[0] ?? 0, nums[1] ?? 0, nums[2] ?? 0, nums[3] ?? 0];
}

function classifyIpv4(octets: readonly [number, number, number, number]): string | null {
  const [a, b] = octets;
  if (a === 127 || a === 0) return 'loopback IPv4 address';
  if (a === 10) return 'RFC1918 private IPv4 (10.0.0.0/8)';
  if (a === 172 && b >= 16 && b <= 31) return 'RFC1918 private IPv4 (172.16.0.0/12)';
  if (a === 192 && b === 168) return 'RFC1918 private IPv4 (192.168.0.0/16)';
  if (a === 100 && b >= 64 && b <= 127) return 'tailnet/CGNAT IPv4 (100.64.0.0/10)';
  if (a === 169 && b === 254) return 'link-local/metadata IPv4 (169.254.0.0/16)';
  return null;
}

function classifyIpv6(rawHost: string): string | null {
  const inner = rawHost.startsWith('[') && rawHost.endsWith(']') ? rawHost.slice(1, -1).toLowerCase() : rawHost.toLowerCase();
  if (inner === '::1' || inner === '::' || inner === '0:0:0:0:0:0:0:1' || inner === '0:0:0:0:0:0:0:0') {
    return 'loopback IPv6 address';
  }
  const mappedDotted = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(inner)?.[1];
  if (mappedDotted !== undefined) {
    const octets = parseIpv4(mappedDotted);
    return octets === null ? null : classifyIpv4(octets);
  }
  const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(inner);
  if (mappedHex !== null) {
    const hi = parseInt(mappedHex[1] ?? '0', 16);
    const lo = parseInt(mappedHex[2] ?? '0', 16);
    return classifyIpv4([(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff]);
  }
  const firstHextet = inner.split(':')[0] ?? '';
  if (/^f[cd][0-9a-f]{2}$/.test(firstHextet)) return 'private IPv6 ULA (fc00::/7)';
  if (/^fe[89ab][0-9a-f]$/.test(firstHextet)) return 'link-local IPv6 (fe80::/10)';
  return null;
}

/** Return the reason a hostname is internal/private/staging, or null if it appears to be a public host. */
export function classifyInternalHost(hostname: string, allowedHosts: readonly string[] = []): string | null {
  const normalized = hostname.trim().toLowerCase().replace(/\.+$/, '');
  if (normalized.length === 0) return 'empty hostname';
  if (normalized === 'localhost') return 'loopback hostname (localhost)';
  if (normalized.includes(':')) return classifyIpv6(normalized);

  const ipv4 = parseIpv4(normalized);
  if (ipv4 !== null) return classifyIpv4(ipv4);

  for (const suffix of INTERNAL_SUFFIXES) {
    if (normalized.endsWith(suffix)) {
      if (suffix === '.ts.net' || suffix === '.tailscale.net') return `tailnet domain (${suffix})`;
      return `internal/private domain suffix (${suffix})`;
    }
  }

  const labels = normalized.split('.');
  if (labels.length < 2) return 'unqualified internal hostname';

  const allowedSet = new Set(allowedHosts.map((h) => h.trim().toLowerCase().replace(/\.+$/, '')));
  if (allowedSet.has(normalized)) return null;

  // Inspect subdomain labels (excluding the final TLD label so public TLDs like `web.dev` stay clean).
  for (const label of labels.slice(0, -1)) {
    if (INTERNAL_SUBDOMAIN_EXACT.has(label) || INTERNAL_SUBDOMAIN_COMPOUND.test(label)) {
      return `internal/staging subdomain label "${label}"`;
    }
  }
  return null;
}

function isCredentialParamKey(key: string): boolean {
  const norm = key.trim().toLowerCase().replaceAll(/[-_]/g, '');
  return CREDENTIAL_PARAM_EXACT.has(norm) || CREDENTIAL_PARAM_SUFFIX.test(norm);
}

function isSecretParamValue(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed.length === 0) return false;
  return JWT_VALUE.test(trimmed) || findSecrets(trimmed).length > 0;
}

/** Return parameter names carrying credentials or tokens in query string, fragment, or URL userinfo. */
export function findCredentialQueryParams(url: URL): readonly string[] {
  const flagged = new Set<string>();
  if (url.username !== '' || url.password !== '') flagged.add('userinfo');
  for (const [key, value] of url.searchParams.entries()) {
    if (isCredentialParamKey(key) || isSecretParamValue(value)) flagged.add(key);
  }
  const hashBody = url.hash.startsWith('#') ? url.hash.slice(1) : url.hash;
  if (hashBody.includes('=')) {
    const hashParams = new URLSearchParams(hashBody.startsWith('?') ? hashBody.slice(1) : hashBody);
    for (const [key, value] of hashParams.entries()) {
      if (isCredentialParamKey(key) || isSecretParamValue(value)) flagged.add(`#${key}`);
    }
  }
  return [...flagged].toSorted();
}

/** True when a URL targets a sign-in, magic-link, OAuth, SSO, or password-reset endpoint. */
export function isSignInUrl(url: URL): boolean {
  const firstLabel = url.hostname.trim().toLowerCase().split('.')[0] ?? '';
  if (SIGNIN_HOST_PREFIXES.has(firstLabel)) return true;
  const segments = url.pathname.toLowerCase().split('/').filter((s) => s.length > 0);
  return segments.some((seg) => SIGNIN_PATH_SEGMENTS.has(seg));
}

function safeOriginPath(url: URL): string {
  return `${url.protocol}//${url.host}${url.pathname}`;
}

/** Check all URLs in outbound message text against internal-host, credential-param, and sign-in-link walls. */
export function checkOutboundLinkSafety(
  text: string,
  at: string,
  policy: LinkSafetyPolicy = DEFAULT_LINK_SAFETY_POLICY,
): Finding[] {
  const out: Finding[] = [];
  const urls = extractUrls(text);
  for (const raw of urls) {
    let parsed: URL;
    try {
      parsed = new URL(raw);
    } catch {
      out.push(
        finding(
          'comms/link-malformed-url',
          `${at}.links`,
          'Outbound message contains a malformed URL that could not be safely validated.',
          'Replace with a valid public HTTPS URL.',
        ),
      );
      continue;
    }

    const hostReason = classifyInternalHost(parsed.hostname, policy.allowedHosts);
    if (hostReason !== null) {
      out.push(
        finding(
          'comms/link-internal-host',
          `${at}.links`,
          `Outbound link targets internal/private host "${parsed.hostname}" (${hostReason}).`,
          'Replace with a public production URL before sending to external recipients.',
        ),
      );
    }

    const credParams = findCredentialQueryParams(parsed);
    if (credParams.length > 0) {
      out.push(
        finding(
          'comms/link-credential-query',
          `${at}.links`,
          `Outbound link to "${safeOriginPath(parsed)}" carries credential/token parameters (${credParams.join(', ')}).`,
          'Strip tokens, credentials, and embedded userinfo from outbound URLs; authenticate inside the portal session instead.',
        ),
      );
    }

    if (policy.allowSignInLinks !== true && isSignInUrl(parsed)) {
      out.push(
        finding(
          'comms/link-signin-url',
          `${at}.links`,
          `Outbound link "${safeOriginPath(parsed)}" is a sign-in or authentication URL, which is disallowed in outbound client messages.`,
          'Link to a public landing or portal resource page instead of sending sign-in or magic-link URLs.',
        ),
      );
    }
  }
  return out;
}
