// SPDX-License-Identifier: MIT
// SSRF & egress gate: refuses private/loopback/link-local/metadata URLs at runtime, and catches unvalidated user-controlled fetches statically.
import type { Finding, Repo, Source } from './source.ts';
import { closing, parts } from './source.ts';

export interface SafeEgressOptions {
  readonly allowHosts?: readonly string[];
  readonly allowHttp?: boolean;
  readonly allowPorts?: readonly number[];
}

export interface SsrfCheckResult {
  readonly check: 'ssrf-egress-gate';
  readonly seen: number;
  readonly findings: readonly Finding[];
}

const BLOCKED_HOSTS = new Set([
  'localhost',
  'ip6-localhost',
  'ip6-loopback',
  'localhost.localdomain',
  'metadata',
  'metadata.goog',
  'metadata.google.internal',
  'metadata.azure.internal',
  'metadata.tencentyun.com',
  'instance-data',
]);

const BLOCKED_SUFFIXES = ['.localhost', '.local', '.localdomain', '.internal', '.arpa', '.home.arpa'] as const;

const SCHEME_RE = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//;
const RAW_AUTH_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/([^/?#]*)/;
const DECIMAL_OR_HEX_HOST = /^(?:0x[0-9a-f]+|0[0-7]+|\d+)$/i;
const OCTAL_OR_HEX_LABEL = /^(?:0x[0-9a-f]+|0[0-7]+)$/i;

/** Checks if 4 IPv4 octets fall in any non-public / private / loopback / link-local / metadata / CGNAT / multicast range. */
function isBlockedIpv4(a: number, b: number, c: number, d: number): boolean {
  if (a < 0 || a > 255 || b < 0 || b > 255 || c < 0 || c > 255 || d < 0 || d > 255) return true;
  if (a === 0) return true; // RFC 1122 this-host /8
  if (a === 10) return true; // RFC 1918 private /8
  if (a === 100 && b >= 64 && b <= 127) return true; // RFC 6598 shared CGNAT /10
  if (a === 127) return true; // RFC 1122 loopback /8
  if (a === 169 && b === 254) return true; // RFC 3927 link-local & cloud metadata /16
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC 1918 private /12
  if (a === 192 && b === 0 && c === 0) return true; // RFC 6890 IETF protocol /24
  if (a === 192 && b === 0 && c === 2) return true; // RFC 5737 TEST-NET-1 /24
  if (a === 192 && b === 168) return true; // RFC 1918 private /16
  if (a === 198 && (b === 18 || b === 19)) return true; // RFC 2544 benchmarking /15
  if (a === 198 && b === 51 && c === 100) return true; // RFC 5737 TEST-NET-2 /24
  if (a === 203 && b === 0 && c === 113) return true; // RFC 5737 TEST-NET-3 /24
  if (a >= 224) return true; // RFC 5771 multicast + reserved/broadcast
  return false;
}

/** Parses canonical dotted-quad IPv4 (`a.b.c.d`) or returns null. */
function parseIpv4Dotted(host: string): readonly [number, number, number, number] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return null;
  const a = Number(m[1]), b = Number(m[2]), c = Number(m[3]), d = Number(m[4]);
  if (a > 255 || b > 255 || c > 255 || d > 255) return null;
  return [a, b, c, d];
}

/** Parses numeric IPv4 in decimal/hex/octal or shorthand (`127.1`, `0x7f000001`, `0177.0.0.1`, `2130706433`). */
function hasNonCanonicalNumericIpv4(rawHost: string): boolean {
  const clean = rawHost.toLowerCase().replace(/\.+$/, '');
  if (clean === '' || clean.startsWith('[')) return false;
  if (DECIMAL_OR_HEX_HOST.test(clean)) return true;
  const segs = clean.split('.');
  if (segs.length >= 2 && segs.length <= 4 && segs.every((s) => /^(?:0x[0-9a-f]+|\d+)$/i.test(s))) {
    if (segs.length < 4) return true;
    return segs.some((s) => OCTAL_OR_HEX_LABEL.test(s));
  }
  return false;
}

/** Parses an IPv6 literal (without brackets) into 8 x 16-bit groups, supporting `::` and dotted IPv4 tail. */
function parseIpv6(raw: string): readonly number[] | null {
  const lower = raw.toLowerCase();
  let text = lower;
  const lastColon = lower.lastIndexOf(':');
  if (lastColon !== -1 && lower.slice(lastColon + 1).includes('.')) {
    const v4 = parseIpv4Dotted(lower.slice(lastColon + 1));
    if (!v4) return null;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    text = `${lower.slice(0, lastColon)}:${hi}:${lo}`;
  }
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const parsePart = (part: string): number[] | null => {
    if (part === '') return [];
    const out: number[] = [];
    for (const seg of part.split(':')) {
      if (!/^[0-9a-f]{1,4}$/.test(seg)) return null;
      out.push(Number.parseInt(seg, 16));
    }
    return out;
  };
  const left = parsePart(halves[0] ?? '');
  const right = halves.length === 2 ? parsePart(halves[1] ?? '') : [];
  if (left === null || right === null) return null;
  if (halves.length === 1) return left.length === 8 ? left : null;
  const fill = 8 - left.length - right.length;
  if (fill < 1) return null;
  return [...left, ...Array.from({ length: fill }, () => 0), ...right];
}

/** Returns true if an IPv6 address (8 x 16-bit groups) is non-public, loopback, link-local, ULA, or maps a blocked IPv4. */
function isBlockedIpv6(g: readonly number[]): boolean {
  const g0 = g[0] ?? 0, g1 = g[1] ?? 0, g2 = g[2] ?? 0, g3 = g[3] ?? 0;
  const g4 = g[4] ?? 0, g5 = g[5] ?? 0, g6 = g[6] ?? 0, g7 = g[7] ?? 0;
  const allZeroPrefix = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0;
  if (allZeroPrefix && g5 === 0 && g6 === 0 && (g7 === 0 || g7 === 1)) return true; // :: and ::1
  if (allZeroPrefix && (g5 === 0xffff || g5 === 0)) {
    // ::ffff:0:0/96 (IPv4-mapped) or ::/96 (IPv4-compatible)
    return isBlockedIpv4(g6 >> 8, g6 & 0xff, g7 >> 8, g7 & 0xff);
  }
  if (g0 === 0x0064 && g1 === 0xff9b && (g2 === 0 || g2 === 1)) {
    // 64:ff9b::/96 & 64:ff9b:1::/48 NAT64
    return isBlockedIpv4(g6 >> 8, g6 & 0xff, g7 >> 8, g7 & 0xff);
  }
  if (g0 === 0x2002) {
    // 2002::/16 6to4 carries IPv4 in groups 1..2
    return isBlockedIpv4(g1 >> 8, g1 & 0xff, g2 >> 8, g2 & 0xff);
  }
  if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return true; // 100::/64 discard
  if (g0 === 0x2001 && g1 === 0x0db8) return true; // 2001:db8::/32 documentation
  if ((g0 & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA (includes fd00:ec2::254 AWS IPv6 IMDS)
  if ((g0 & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((g0 & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  return false;
}

function hostMatchesAllowlist(host: string, allowHosts: readonly string[]): boolean {
  for (const rawEntry of allowHosts) {
    const entry = rawEntry.trim().toLowerCase().replace(/\.+$/, '');
    if (entry === '') continue;
    if (entry.startsWith('*.')) {
      const suffix = entry.slice(1); // includes leading dot
      if (host.endsWith(suffix) && host.length > suffix.length) return true;
    } else if (host === entry) {
      return true;
    }
  }
  return false;
}

function extractRawHost(rawUrl: string): string {
  const auth = RAW_AUTH_RE.exec(rawUrl)?.[1] ?? '';
  if (auth.includes('@')) throw new Error('SSRF blocked: URL must not contain embedded credentials');
  if (auth.startsWith('[')) {
    const end = auth.indexOf(']');
    return end === -1 ? auth : auth.slice(0, end + 1);
  }
  const colon = auth.indexOf(':');
  return colon === -1 ? auth : auth.slice(0, colon);
}

function hasUnsafeUrlChar(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f || code === 0x5c || code === 0x20 || code === 0x09) return true;
  }
  return false;
}

/**
 * Pure fail-closed egress URL validator. Refuses private/loopback/link-local/metadata IPs, IPv4-mapped IPv6,
 * decimal/octal/hex IP encodings, non-https schemes, embedded credentials, and unallowlisted hosts.
 */
export function assertSafeEgressUrl(rawUrl: string, opts: SafeEgressOptions = {}): URL {
  if (typeof rawUrl !== 'string' || rawUrl.trim() === '') throw new Error('SSRF blocked: empty URL');
  const trimmed = rawUrl.trim();
  if (hasUnsafeUrlChar(trimmed)) throw new Error('SSRF blocked: URL contains control characters, whitespace, or backslash');
  const scheme = SCHEME_RE.exec(trimmed)?.[1]?.toLowerCase() ?? '';
  const allowedSchemes = opts.allowHttp === true ? new Set(['https', 'http']) : new Set(['https']);
  if (!allowedSchemes.has(scheme)) throw new Error(`SSRF blocked: scheme "${scheme || 'missing'}" is not allowed`);

  const rawHost = extractRawHost(trimmed);
  if (rawHost.includes('%')) throw new Error('SSRF blocked: percent-encoded or zone-scoped hostnames are forbidden');
  if (hasNonCanonicalNumericIpv4(rawHost)) throw new Error(`SSRF blocked: non-canonical numeric IP encoding "${rawHost}" is forbidden`);

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('SSRF blocked: malformed URL');
  }
  if (parsed.username !== '' || parsed.password !== '') throw new Error('SSRF blocked: URL must not contain embedded credentials');
  if (!allowedSchemes.has(parsed.protocol.replace(/:$/, ''))) throw new Error(`SSRF blocked: protocol "${parsed.protocol}" is not allowed`);

  const host = parsed.hostname.toLowerCase().replace(/\.+$/, '');
  if (host === '') throw new Error('SSRF blocked: missing hostname');
  if (BLOCKED_HOSTS.has(host) || BLOCKED_SUFFIXES.some((s) => host.endsWith(s))) {
    throw new Error(`SSRF blocked: internal or metadata host "${host}" is forbidden`);
  }

  if (host.startsWith('[') && host.endsWith(']')) {
    const groups = parseIpv6(host.slice(1, -1));
    if (!groups || isBlockedIpv6(groups)) throw new Error(`SSRF blocked: non-public IPv6 address "${host}" is forbidden`);
  } else {
    const v4 = parseIpv4Dotted(host);
    if (v4 && isBlockedIpv4(v4[0], v4[1], v4[2], v4[3])) {
      throw new Error(`SSRF blocked: non-public IPv4 address "${host}" is forbidden`);
    }
  }

  if (opts.allowPorts !== undefined) {
    const port = parsed.port === '' ? (parsed.protocol === 'http:' ? 80 : 443) : Number(parsed.port);
    if (!opts.allowPorts.includes(port)) throw new Error(`SSRF blocked: port ${String(port)} is not in allowPorts`);
  }
  if (opts.allowHosts !== undefined) {
    if (opts.allowHosts.length === 0 || !hostMatchesAllowlist(host, opts.allowHosts)) {
      throw new Error(`SSRF blocked: host "${host}" is not in allowHosts`);
    }
  }
  return parsed;
}

const ABOUT = new RegExp(
  String.raw`(?:\bfetch\s*\(|\baxios\b|\bgot\b|\bundici\.request\b|\bhttps?\.(?:request|get)\s*\(|` +
    String.raw`169\.254\.169\.254|metadata\.google\.internal|metadata\.goog|169\.254\.170\.2)`,
);
const METADATA_URL = /https?:\/\/(?:169\.254\.169\.254|169\.254\.170\.2|metadata\.google\.internal|metadata\.goog|\[fd00:ec2::254\])/gi;
const SINK_CALL = new RegExp(
  String.raw`(?<![\w$.])(?:fetch|axios(?:\.(?:get|post|put|patch|delete|head|request))?|` +
    String.raw`got(?:\.(?:get|post|put|patch|delete|head|stream))?|https?\.(?:request|get)|undici\.request)\s*\(`,
  'g',
);
const USER_INPUT = new RegExp(
  String.raw`\b(?:req|request)\.(?:body|query|params)\b|\bc\.req\.(?:query|param|json|valid|parseBody)\s*\(|` +
    String.raw`\bsearchParams\.get\s*\(|\b(?:input|args|params|payload|body|query)\.` +
    String.raw`(?:url|uri|href|endpoint|webhookUrl|callbackUrl|targetUrl|imageUrl|redirectUrl)\b`,
);
const TAINT_ASSIGN = new RegExp(
  String.raw`\b(?:const|let|var)\s+(?:\{([^}]+)\}|([\w$]+))\s*=\s*(?:await\s+)?([^;\n]*` +
    String.raw`(?:(?:req|request)\.(?:body|query|params)|c\.req\.(?:query|param|json|valid|parseBody)|searchParams\.get|` +
    String.raw`(?:input|args|params|payload|body|query)\.(?:url|uri|href|endpoint|webhookUrl|callbackUrl|targetUrl))[^;\n]*)`,
  'g',
);
const SAFE_VALIDATOR =
  /\b(?:assertSafeEgressUrl|validateEgressUrl|assertSafeUrl|isSafeEgressUrl|isSafeUrl|checkEgressUrl|safeFetch|validateWebhookUrl)\s*\(/;
const MANUAL_GUARD =
  /(?:allowHosts|allowedHosts|ALLOWED_HOSTS|allowlist|HOST_ALLOWLIST|isPrivateIp|isBlockedIp|169\.254\.169\.254)/i;
const PROTO_GUARD = /['"]https:['"]/;

function taintedVars(src: Source): ReadonlySet<string> {
  const vars = new Set<string>();
  for (const m of src.code.matchAll(TAINT_ASSIGN)) {
    if (m[2]) {
      vars.add(m[2]);
    } else if (m[1]) {
      for (const part of m[1].split(',')) {
        const clean = part.trim().split('=')[0]?.trim() ?? '';
        const alias = clean.split(':').at(-1)?.trim() ?? '';
        if (/^[\w$]+$/.test(alias) && /(?:url|uri|href|endpoint|target|webhook|callback|link|dest)/i.test(alias)) {
          vars.add(alias);
        }
      }
    }
  }
  return vars;
}

function hasGuard(src: Source, at: number): boolean {
  const windowText = src.said.slice(Math.max(0, at - 1200), at + 200);
  if (SAFE_VALIDATOR.test(windowText)) return true;
  return MANUAL_GUARD.test(windowText) && PROTO_GUARD.test(windowText);
}

function argUsesTaintedVar(argCode: string, tainted: ReadonlySet<string>): string | null {
  if (USER_INPUT.test(argCode)) return 'user-controlled URL';
  for (const name of tainted) {
    for (const tok of argCode.matchAll(/\b[\w$]+\b/g)) {
      if (tok[0] === name) return `user-controlled variable \`${name}\``;
    }
  }
  return null;
}

/** Static SSRF & cloud-metadata scanner across all shipped source files. */
export function checkSsrfEgress(all: Repo): SsrfCheckResult {
  const findings: Finding[] = [];
  let seen = 0;

  for (const src of all.sources(ABOUT)) {
    if (src.path === 'packages/security-os/ssrf-egress-gate.ts') continue;

    for (const m of src.said.matchAll(METADATA_URL)) {
      seen++;
      findings.push({
        rule: 'ssrf-cloud-metadata-url',
        file: src.path,
        line: src.lineOf(m.index),
        message: `hardcoded cloud metadata URL (${m[0]}) in shipped code`,
        fix: 'Remove direct cloud metadata URLs from application code or route through an explicit audited egress proxy.',
      });
    }

    const tainted = taintedVars(src);
    for (const m of src.code.matchAll(SINK_CALL)) {
      const open = m.index + m[0].length - 1;
      const args = parts(src.code, open);
      const first = args.list[0];
      if (!first) continue;
      seen++;
      const firstCode = src.code.slice(first.from, first.to);
      const second = args.list[1];
      const targetCode = second ? `${firstCode} ${src.code.slice(second.from, second.to)}` : firstCode;
      const hit = argUsesTaintedVar(firstCode, tainted) ?? (/\burl\s*:/.test(targetCode) ? argUsesTaintedVar(targetCode, tainted) : null);
      if (hit === null) continue;
      if (hasGuard(src, m.index)) continue;
      const end = closing(src.code, open);
      if (end > open && SAFE_VALIDATOR.test(src.code.slice(open, end))) continue;
      findings.push({
        rule: 'ssrf-unvalidated-user-url',
        file: src.path,
        line: src.lineOf(m.index),
        message: `outbound request receives ${hit} without host allowlist, private-IP/metadata block, and https: check`,
        fix: 'Validate the URL with `assertSafeEgressUrl(url, { allowHosts })` before calling fetch/http/axios.',
      });
    }
  }

  return { check: 'ssrf-egress-gate', seen, findings };
}
