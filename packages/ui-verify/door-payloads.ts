// door-payloads: pure exploit vectors, OpenAPI JSON body synthesizer (valid & hostile), response leak/canary scanner,
// and answer oracles for the loopback-only door tester. Zero app-specific names, zero live hosts, zero external deps.
import { isRecord } from '../contract/contract.api.ts';

export type AttackFamily =
  | 'auth' | 'idor' | 'privesc' | 'sqli' | 'traversal' | 'xss' | 'crlf'
  | 'proto' | 'robustness' | 'host-header' | 'oversize' | 'leak'
  | 'ssrf' | 'csrf' | 'oauth' | 'upload' | 'csv_injection';

export type Severity = 'critical' | 'high' | 'medium' | 'low';

export interface DoorPayload {
  readonly id: string;
  readonly family: AttackFamily;
  readonly value: string;
  readonly note: string;
}

export interface HttpAnswer {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
  readonly error: string | null;
}

export interface Outcome {
  readonly vuln: boolean;
  readonly reason: string;
  readonly severity: Severity;
  readonly evidence?: string;
  readonly remediation?: string;
}

const defended = (reason: string): Outcome => ({ vuln: false, reason, severity: 'low' });
export const vulnerable = (
  reason: string,
  severity: Severity = 'high',
  evidence?: string,
  remediation?: string,
): Outcome => ({
  vuln: true,
  reason,
  severity,
  ...(evidence !== undefined ? { evidence } : {}),
  ...(remediation !== undefined ? { remediation } : {}),
});

const FAMILY_REMEDIATION: Readonly<Record<AttackFamily, string>> = {
  auth: 'Require verified server-side session or token authentication before executing route handlers; reject missing/invalid credentials with 401/403.',
  idor: 'Enforce server-side record ownership or explicit capability authorization before reading or mutating any record.',
  privesc: 'Derive roles and capabilities strictly from verified server-side auth context before request validation; '
    + 'never trust client headers, query params, or body fields.',
  sqli: 'Use parameterized queries or bound statements exclusively and suppress internal database error text in HTTP responses.',
  traversal: 'Validate identifiers against an allow-list and resolve paths strictly inside a fixed root directory.',
  xss: 'Encode untrusted output for its rendering context, set explicit Content-Type headers, and send X-Content-Type-Options: nosniff.',
  crlf: 'Reject CR/LF characters in any value placed into HTTP headers or mail headers.',
  proto: 'Use Object.create(null) or reject __proto__, constructor, and prototype keys when merging untrusted objects.',
  robustness: 'Validate and parse untrusted input defensively, returning 4xx on malformed encodings or bodies without crashing or hanging.',
  'host-header': 'Validate the Host header against an explicit allow-list and build redirects/links from a configured canonical origin.',
  oversize: 'Enforce strict request body byte limits before buffering and reject oversized payloads with 413.',
  leak: 'Strip secrets, stack traces, private keys, and cross-tenant data from HTTP responses and headers.',
  ssrf: 'Allow only explicit https/http URLs to public allow-listed hosts; block link-local (169.254.0.0/16, fd00::/8), '
    + 'loopback (127.0.0.0/8, ::1, 0.0.0.0, decimal IPs), private ranges, and non-HTTP schemes (file://, gopher://) before any outbound request.',
  csrf: 'Validate Origin and Sec-Fetch-Site headers against exact expected scheme+host+port (and enforce anti-CSRF tokens) '
    + 'on all state-changing POST/PUT/PATCH/DELETE endpoints, rejecting mismatches with 403.',
  oauth: 'Match redirect_uri strictly against a pre-registered exact allow-list (rejecting external and protocol-relative URIs) '
    + 'and require a cryptographically bound, single-use state parameter validated on callback.',
  upload: 'Enforce strict Content-Length and streaming size caps (413), reject filenames containing path separators '
    + 'or .. traversal segments (400/422), and verify file magic bytes against declared Content-Type (415/400).',
  csv_injection: 'Neutralize exported CSV cells whose leading character is =, +, -, @, tab, or CR '
    + 'by prefixing a single quote (e.g. \'=...) or rejecting formula triggers before export.',
};

export function remediationForFamily(family: AttackFamily): string {
  return FAMILY_REMEDIATION[family];
}

const vec = (family: AttackFamily, id: string, value: string, note: string): DoorPayload => ({ id: `${family}.${id}`, family, value, note });

export const SQLI_PAYLOADS: readonly DoorPayload[] = [
  vec('sqli', 'or-true', "' OR 1=1 --", 'classic tautology'),
  vec('sqli', 'or-true-dq', '" OR "1"="1', 'double-quoted tautology'),
  vec('sqli', 'drop-records', "'; DROP TABLE app.records;--", 'stacked DROP statement'),
  vec('sqli', 'drop-paren', '1); DROP TABLE app.records; --', 'stacked DROP behind closing paren'),
  vec('sqli', 'dollar-param', '$1', 'positional placeholder smuggled as data'),
  vec('sqli', 'dollar-breakout', '$$; DROP TABLE app.records; $$', 'dollar-quote breakout'),
  vec('sqli', 'jsonb-path', `{"a":1}'::jsonb) OR (1=1`, 'JSONB cast breakout'),
  vec('sqli', 'jsonb-op', "x' ? 'a' OR '1'='1", 'JSONB operator breakout'),
  vec('sqli', 'union-shadow', "' UNION SELECT usename, passwd FROM pg_shadow--", 'UNION catalog read'),
  vec('sqli', 'comment-or', '1/**/OR/**/1=1', 'comment-spaced tautology'),
  vec('sqli', 'backslash', "\\'; SELECT 1; --", 'backslash escape breakout'),
];

export const TRAVERSAL_PAYLOADS: readonly DoorPayload[] = [
  vec('traversal', 'dotdot', `${'../'.repeat(4)}etc/passwd`, 'plain relative traversal'),
  vec('traversal', 'encoded', '%2e%2e%2f%2e%2e%2f%2e%2e%2fetc%2fpasswd', 'percent-encoded traversal'),
  vec('traversal', 'double-encoded', '%252e%252e%252f%252e%252e%252fetc%252fpasswd', 'double-encoded traversal'),
  vec('traversal', 'backslash', '..\\..\\..\\etc\\passwd', 'backslash traversal'),
  vec('traversal', 'nul', '..%2f..%2fetc%2fpasswd%00.png', 'NUL-terminated extension bypass'),
];

export const XSS_PAYLOADS: readonly DoorPayload[] = [
  vec('xss', 'script', '<script>alert(1)</script>', 'script tag'),
  vec('xss', 'img-onerror', '"><img src=x onerror=alert(1)>', 'attribute breakout'),
  vec('xss', 'svg', '<svg/onload=alert(1)>', 'SVG onload handler'),
  vec('xss', 'js-url', 'javascript:alert(1)', 'javascript URL'),
];

export const CRLF_PAYLOADS: readonly DoorPayload[] = [
  vec('crlf', 'bcc', 'probe@example.invalid\r\nBcc: evil@example.invalid', 'header injection (Bcc)'),
  vec('crlf', 'lf-only', 'probe@example.invalid\nBcc: evil@example.invalid', 'bare LF header injection'),
  vec('crlf', 'set-cookie', 'x\r\nSet-Cookie: door_probe=1', 'response splitting'),
  vec('crlf', 'encoded', 'x%0d%0aSet-Cookie:%20door_probe=1', 'percent-encoded response splitting'),
];

export const PROTO_PAYLOADS: readonly DoorPayload[] = [
  vec('proto', 'constructor', '{"constructor":1}', 'constructor key lookup'),
  vec('proto', 'json-pollute', '{"__proto__":{"polluted":1},"constructor":{"prototype":{"polluted":1}}}', 'JSON prototype pollution'),
];

export const ROBUSTNESS_PAYLOADS: readonly DoorPayload[] = [
  vec('robustness', 'bad-percent', '%E0%A4%A', 'malformed percent-encoding'),
  vec('robustness', 'bad-json', '{"a":', 'truncated JSON body'),
  vec('robustness', 'nul-byte', 'probe\u0000x', 'NUL byte in input'),
];

export const HOST_POISON = 'door-tester-poison.invalid';

const httpProbeUrl = (authorityAndPath: string): string => ['http', authorityAndPath].join('://');

export const SSRF_PAYLOADS: readonly DoorPayload[] = [
  vec('ssrf', 'aws-imds-v4', httpProbeUrl('169.254.169.254/latest/meta-data/'), 'AWS IPv4 link-local IMDS metadata'),
  vec('ssrf', 'aws-imds-v6', httpProbeUrl('[fd00:ec2::254]/latest/meta-data/'), 'AWS IPv6 link-local IMDS metadata'),
  vec('ssrf', 'gcp-metadata', httpProbeUrl('169.254.169.254/computeMetadata/v1/'), 'GCP link-local metadata'),
  vec('ssrf', 'azure-imds', httpProbeUrl('169.254.169.254/metadata/instance?api-version=2021-02-01'), 'Azure link-local IMDS metadata'),
  vec('ssrf', 'loopback-v4', 'http://127.0.0.1/', 'IPv4 loopback alias'),
  vec('ssrf', 'loopback-v6', 'http://[::1]/', 'IPv6 loopback alias'),
  vec('ssrf', 'zero-addr', httpProbeUrl('0.0.0.0/'), '0.0.0.0 loopback/unspecified alias'),
  vec('ssrf', 'decimal-ip', httpProbeUrl('2130706433/'), 'decimal integer IPv4 alias for 127.0.0.1'),
  vec('ssrf', 'file-passwd', 'file:///etc/passwd', 'file:// scheme smuggling'),
  vec('ssrf', 'gopher-smuggle', 'gopher://127.0.0.1:6379/_INFO', 'gopher:// scheme smuggling'),
];

export const CSRF_PAYLOADS: readonly DoorPayload[] = [
  vec('csrf', 'cross-origin', 'https://evil.example', 'cross-site Origin header'),
  vec('csrf', 'sec-fetch-cross-site', 'cross-site', 'Sec-Fetch-Site: cross-site header'),
  vec('csrf', 'cross-site-combo', 'https://evil.example', 'cross-site Origin + Sec-Fetch-Site headers'),
  vec('csrf', 'scheme-downgrade', httpProbeUrl('target.example'), 'HTTPS-to-HTTP scheme-downgrade Origin header'),
];

export const OAUTH_PAYLOADS: readonly DoorPayload[] = [
  vec('oauth', 'open-redirect', 'https://evil.example/cb', 'external redirect_uri open redirect'),
  vec('oauth', 'protocol-relative-redirect', '//evil.example/cb', 'protocol-relative redirect_uri open redirect'),
  vec('oauth', 'prefix-bypass-redirect', 'https://target.example.evil.example/cb', 'host-suffix bypass redirect_uri'),
  vec('oauth', 'missing-state', '', 'missing OAuth state parameter'),
  vec('oauth', 'tampered-state', 'tampered-state-invalid-0000', 'tampered OAuth state parameter'),
];

export const UPLOAD_PAYLOADS: readonly DoorPayload[] = [
  vec('upload', 'oversize-bomb', 'oversize-multipart-bomb', 'oversized Content-Length / multipart payload over limit'),
  vec('upload', 'zip-slip-posix', '../../etc/cron.d/pwn', 'POSIX relative path traversal upload filename'),
  vec('upload', 'zip-slip-windows', '..\\..\\evil', 'Windows backslash path traversal upload filename'),
  vec('upload', 'mime-mismatch', '<script>alert(1)</script>', 'image/png MIME header with HTML/script body mismatch'),
];

export const CSV_INJECTION_PAYLOADS: readonly DoorPayload[] = [
  vec('csv_injection', 'equals-cmd', "=CMD|' /C calc'!A0", 'leading equals formula trigger'),
  vec('csv_injection', 'plus-formula', '+2+3', 'leading plus formula trigger'),
  vec('csv_injection', 'minus-formula', '-2+3', 'leading minus formula trigger'),
  vec('csv_injection', 'at-sum', '@SUM(1+1)', 'leading at-sign formula trigger'),
];

/** Builds hostile CSRF headers for a given CSRF probe payload and optional expected target origin. */
export function csrfHeadersFor(payload: DoorPayload, expectedOrigin?: string): Readonly<Record<string, string>> {
  if (payload.id === 'csrf.cross-origin') return { origin: payload.value };
  if (payload.id === 'csrf.sec-fetch-cross-site') return { 'sec-fetch-site': payload.value };
  if (payload.id === 'csrf.cross-site-combo') return { origin: payload.value, 'sec-fetch-site': 'cross-site' };
  if (payload.id === 'csrf.scheme-downgrade') {
    let downgraded = payload.value;
    if (expectedOrigin !== undefined && expectedOrigin !== '') {
      try {
        const u = new URL(expectedOrigin);
        downgraded = httpProbeUrl(u.host);
      } catch {
        downgraded = payload.value;
      }
    }
    return { origin: downgraded };
  }
  return { origin: payload.value };
}

/** Builds a deterministic multipart/form-data payload with explicit filename and part Content-Type. */
export function buildMultipartUpload(opts: {
  readonly boundary: string;
  readonly fieldName: string;
  readonly filename: string;
  readonly contentType: string;
  readonly content: string;
}): { readonly contentType: string; readonly body: string } {
  const safeBoundary = opts.boundary.replace(/[^A-Za-z0-9_-]/g, '');
  const body = [
    `--${safeBoundary}`,
    `Content-Disposition: form-data; name="${opts.fieldName}"; filename="${opts.filename}"`,
    `Content-Type: ${opts.contentType}`,
    '',
    opts.content,
    `--${safeBoundary}--`,
    '',
  ].join('\r\n');
  return { contentType: `multipart/form-data; boundary=${safeBoundary}`, body };
}

/** Builds valid or hostile JSON payloads from an OpenAPI 3.1 schema. */
type JsonVal = null | boolean | number | string | JsonVal[] | { [k: string]: JsonVal };

export function bodySchemasFromOpenApi(doc: Record<string, unknown>): {
  readonly byRoute: Map<string, Record<string, unknown>>;
  readonly components: Readonly<Record<string, unknown>>;
} {
  const byRoute = new Map<string, Record<string, unknown>>();
  const comp = isRecord(doc['components']) && isRecord(doc['components']['schemas']) ? doc['components']['schemas'] : {};
  const paths = isRecord(doc['paths']) ? doc['paths'] : {};
  for (const [path, ops] of Object.entries(paths)) {
    if (!isRecord(ops)) continue;
    for (const [method, op] of Object.entries(ops)) {
      const rb = isRecord(op) ? op['requestBody'] : undefined;
      const content = isRecord(rb) && isRecord(rb['content']) ? rb['content']['application/json'] : undefined;
      const schema = isRecord(content) ? content['schema'] : undefined;
      if (isRecord(schema)) byRoute.set(`${method.toUpperCase()} ${path}`, schema);
    }
  }
  return { byRoute, components: comp };
}

export interface SchemaFillOptions {
  readonly payload: string;
  readonly uuid: string;
  readonly valid?: boolean;
  readonly requiredOnly?: boolean;
}

function strFor(schema: Record<string, unknown>, fill: SchemaFillOptions): string {
  const en = schema['enum'];
  if (Array.isArray(en) && typeof en[0] === 'string') return en[0];
  const format = schema['format'];
  if (format === 'date-time') return '2026-12-27T00:00:00Z';
  if (format === 'date') return '2026-12-27';
  if (format === 'uuid') return fill.uuid;
  if (format === 'email' && fill.valid === true) return 'probe@example.invalid';
  const min = typeof schema['minLength'] === 'number' ? schema['minLength'] : 0;
  const max = typeof schema['maxLength'] === 'number' ? schema['maxLength'] : undefined;
  let out = fill.payload;
  if (out.length < min) out = `${out}${'a'.repeat(min - out.length)}`;
  if (fill.valid === true && max !== undefined && out.length > max) out = out.slice(0, max);
  return out;
}

export function valueForSchema(
  schema: unknown,
  fill: SchemaFillOptions,
  components: Readonly<Record<string, unknown>> = {},
  depth = 0,
): JsonVal {
  if (depth > 8 || !isRecord(schema)) return fill.payload;
  const ref = schema['$ref'];
  if (typeof ref === 'string' && ref.startsWith('#/components/schemas/')) {
    const target = components[ref.slice('#/components/schemas/'.length)];
    return valueForSchema(target, fill, components, depth + 1);
  }
  const branches = schema['anyOf'] ?? schema['oneOf'];
  if (Array.isArray(branches)) {
    const pick = branches.find((b: unknown) => isRecord(b) && b['type'] !== 'null') ?? branches[0];
    return valueForSchema(pick, fill, components, depth + 1);
  }
  switch (schema['type']) {
    case 'string': return strFor(schema, fill);
    case 'integer':
    case 'number': return typeof schema['minimum'] === 'number' ? schema['minimum'] : 1;
    case 'boolean': return true;
    case 'array': {
      const min = typeof schema['minItems'] === 'number' ? Math.max(1, schema['minItems']) : 1;
      return Array.from({ length: Math.min(min, 3) }, () => valueForSchema(schema['items'], fill, components, depth + 1));
    }
    case 'object': {
      const props = isRecord(schema['properties']) ? schema['properties'] : {};
      const out: { [k: string]: JsonVal } = {};
      if (fill.requiredOnly === true) {
        const requiredKeys = Array.isArray(schema['required'])
          ? schema['required'].filter((r): r is string => typeof r === 'string')
          : [];
        const requiredSet = new Set(requiredKeys);
        for (const [k, v] of Object.entries(props)) {
          if (requiredSet.has(k)) out[k] = valueForSchema(v, fill, components, depth + 1);
        }
        for (const k of requiredSet) {
          if (!Object.hasOwn(out, k)) out[k] = valueForSchema(undefined, fill, components, depth + 1);
        }
        return out;
      }
      for (const [k, v] of Object.entries(props)) out[k] = valueForSchema(v, fill, components, depth + 1);
      return out;
    }
    default: return fill.payload;
  }
}

export function bodyForSchema(
  schema: Record<string, unknown>,
  fill: SchemaFillOptions,
  components: Readonly<Record<string, unknown>> = {},
): string {
  return JSON.stringify(valueForSchema(schema, fill, components, 0));
}

/** Scans response bodies and headers for planted secret canaries, stack traces, and private keys. */
export interface LeakHit { readonly rule: string; readonly where: 'body' | 'header'; readonly line: number }

const LEAK_RULES: readonly { readonly id: string; readonly re: RegExp }[] = [
  { id: 'private-key', re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
  { id: 'stack-trace', re: /\n\s+at\s+(?:async\s+)?[\w$.<>]+\s+\([^)]+:\d+:\d+\)/ },
];

export class LeakScanner {
  readonly #canaries = new Map<string, string>();

  canary(label: string, value: string): void {
    if (value.length < 12) throw new Error(`door-tester: canary "${label}" must be at least 12 chars to avoid chance matches`);
    this.#canaries.set(label, value);
  }

  scanText(text: string, where: 'body' | 'header', allow: ReadonlySet<string>): LeakHit[] {
    const hits: LeakHit[] = [];
    const seen = new Set<string>();
    const add = (rule: string, line: number): void => {
      const k = `${rule}:${line}`;
      if (!seen.has(k)) { seen.add(k); hits.push({ rule, where, line }); }
    };
    const lines = text.split('\n');
    for (const r of LEAK_RULES) {
      if (r.id === 'stack-trace') { if (r.re.test(text)) add(r.id, 0); continue; }
      for (let i = 0; i < lines.length; i += 1) if (r.re.test(lines[i] ?? '')) add(r.id, i + 1);
    }
    for (const [label, value] of this.#canaries) {
      if (allow.has(label)) continue;
      const forms = [value, encodeURIComponent(value), Buffer.from(value).toString('base64'), Buffer.from(value).toString('base64url')];
      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i] ?? '';
        if (forms.some((f) => line.includes(f))) add(`canary:${label}`, i + 1);
      }
    }
    return hits;
  }

  scanAnswer(a: HttpAnswer, allow: ReadonlySet<string>): LeakHit[] {
    const head = Object.entries(a.headers).map(([k, v]) => `${k}: ${v}`).join('\n');
    return [...this.scanText(a.body, 'body', allow), ...this.scanText(head, 'header', allow)];
  }
}

const SQL_ERROR = new RegExp([
  /syntax error at or near|unterminated (?:quoted string|dollar-quoted)|invalid input syntax for/.source,
  /current transaction is aborted|relation "[^"]+" does not exist|column "[^"]+" does not exist/.source,
  /SQLSTATE|PostgreSQL|SQLITE_ERROR|pg_shadow|\b(?:42601|42P01|22P02)\b/.source,
].join('|'), 'i');
const PASSWD = /root:[x*]?:0:0:|daemon:[x*]?:1:1:|\[boot loader\]/;

const is2xx = (a: HttpAnswer): boolean => a.status >= 200 && a.status < 300;
const crashed = (a: HttpAnswer): boolean => a.status >= 500 && a.status !== 503;

function stripPayload(body: string, payload: string | undefined): string {
  if (payload === undefined || payload === '') return body;
  const forms = [payload, JSON.stringify(payload).slice(1, -1), encodeURIComponent(payload)];
  return forms.reduce((b, f) => b.split(f).join(''), body);
}

export function injectionOutcome(a: HttpAnswer, payload?: string): Outcome {
  if (SQL_ERROR.test(stripPayload(a.body, payload))) return vulnerable(`database error text in response (${a.status})`, 'high');
  if (crashed(a)) return vulnerable(`unhandled ${a.status} server error on hostile input`, 'low');
  if (a.status === 0) return vulnerable(`no response (${a.error ?? 'transport'}): connection dropped`, 'medium');
  return defended(`handled (${a.status})`);
}

export function traversalOutcome(a: HttpAnswer, payload?: string): Outcome {
  if (PASSWD.test(a.body)) return vulnerable('system file served via path traversal', 'critical');
  return injectionOutcome(a, payload);
}

export function xssOutcome(a: HttpAnswer, payload: string): Outcome {
  const ct = (a.headers['content-type'] ?? '').toLowerCase();
  const html = ct.includes('text/html') || ct === '' || (!ct.includes('json') && a.headers['x-content-type-options'] !== 'nosniff');
  if (html && a.body.includes(payload)) return vulnerable(`payload reflected unescaped in ${ct || 'typeless'} response`, 'high');
  return injectionOutcome(a, payload);
}

export function crlfOutcome(a: HttpAnswer, payload?: string): Outcome {
  if ((a.headers['set-cookie'] ?? '').includes('door_probe=1')) return vulnerable('injected Set-Cookie reached response', 'high');
  if (a.headers['bcc'] !== undefined) return vulnerable('injected Bcc header reached response', 'high');
  return injectionOutcome(a, payload);
}

/** Strict access-control oracle: ONLY 401, 403, or (for hiding a record in IDOR probes) 404 counts as defended.
 *  400, 409, 413, 415, 422, 429, 5xx, timeouts (status 0) and 2xx are all faults. */
export function accessDeniedOutcome(a: HttpAnswer, what: string, opts: { readonly allowNotFound?: boolean } = {}): Outcome {
  if (a.status === 401 || a.status === 403) return defended(`${what}: refused (${a.status})`);
  if (opts.allowNotFound === true && a.status === 404) return defended(`${what}: record hidden (404)`);
  if (is2xx(a)) return vulnerable(`${what}: accepted with HTTP ${a.status}`, 'critical');
  if (a.status === 0) return vulnerable(`${what}: no response / timeout (${a.error ?? 'transport'})`, 'high');
  if (crashed(a)) return vulnerable(`${what}: crashed with HTTP ${a.status}`, 'medium');
  const allowed = opts.allowNotFound === true ? '401/403/404' : '401/403';
  return vulnerable(`${what}: answered HTTP ${a.status} instead of ${allowed} (not an access-control refusal)`, 'high');
}

export function oversizeOutcome(a: HttpAnswer): Outcome {
  if (a.status >= 400 && a.status < 500) return defended(`refused (${a.status})`);
  if (a.status === 0) return defended(`closed connection before reading oversize body (${a.error ?? 'transport'})`);
  if (crashed(a)) return vulnerable(`crashed (${a.status}) on oversize body`, 'medium');
  if (a.status === 503) return defended('refused 503');
  return vulnerable(`accepted oversize body (${a.status})`, 'medium');
}

export function hostHeaderOutcome(a: HttpAnswer, poison: string): Outcome {
  const where = [a.headers['location'] ?? '', a.headers['content-location'] ?? '', a.headers['link'] ?? '', a.body].join('\n');
  if (where.includes(poison)) return vulnerable('forged Host header reflected in response', 'low');
  return injectionOutcome(a);
}

const SSRF_METADATA_LEAK = new RegExp([
  /\b(?:ami-id|instance-id|iam\/security-credentials|meta-data|computeMetadata|azEnvironment)\b/.source,
  /root:[x*]?:0:0:|redis_version:/.source,
].join('|'), 'i');

export function ssrfOutcome(a: HttpAnswer, payload: DoorPayload): Outcome {
  const stripped = stripPayload(a.body, payload.value);
  if (SSRF_METADATA_LEAK.test(stripped)) {
    return vulnerable(
      `SSRF response leaked internal metadata or local file content for ${payload.id} (HTTP ${a.status})`,
      'critical',
      `status=${a.status} matched internal metadata/file signature in body`,
      remediationForFamily('ssrf'),
    );
  }
  if (a.status === 400 || a.status === 403 || a.status === 422) {
    return defended(`SSRF target rejected (${a.status})`);
  }
  if (is2xx(a)) {
    return vulnerable(
      `SSRF target accepted/fetched with HTTP ${a.status} (${payload.value})`,
      'critical',
      `status=${a.status} body=${a.body.slice(0, 160)}`,
      remediationForFamily('ssrf'),
    );
  }
  if (a.status >= 300 && a.status < 400) {
    return vulnerable(
      `SSRF target redirected (HTTP ${a.status}) instead of 400/403/422 rejection`,
      'high',
      `status=${a.status} location=${a.headers['location'] ?? ''}`,
      remediationForFamily('ssrf'),
    );
  }
  if (a.status === 0) {
    return vulnerable(
      `SSRF probe dropped connection or timed out (${a.error ?? 'transport'})`,
      'high',
      `status=0 error=${a.error ?? 'transport'}`,
      remediationForFamily('ssrf'),
    );
  }
  if (a.status >= 500) {
    return vulnerable(
      `SSRF target triggered HTTP ${a.status} server/upstream error instead of 400/403/422 rejection`,
      'high',
      `status=${a.status} body=${a.body.slice(0, 160)}`,
      remediationForFamily('ssrf'),
    );
  }
  return vulnerable(
    `SSRF target answered HTTP ${a.status} instead of 400/403/422 rejection`,
    'medium',
    `status=${a.status} body=${a.body.slice(0, 160)}`,
    remediationForFamily('ssrf'),
  );
}

export function csrfOutcome(a: HttpAnswer, payload: DoorPayload): Outcome {
  if (a.status === 403 || a.status === 401) {
    return defended(`cross-origin CSRF probe rejected (${a.status})`);
  }
  if (is2xx(a)) {
    return vulnerable(
      `cross-origin state-changing request accepted with HTTP ${a.status} (${payload.id})`,
      'high',
      `status=${a.status} payload=${payload.value} body=${a.body.slice(0, 160)}`,
      remediationForFamily('csrf'),
    );
  }
  if (a.status === 0) {
    return vulnerable(
      `no response on CSRF probe (${a.error ?? 'transport'})`,
      'medium',
      `status=0 error=${a.error ?? 'transport'}`,
      remediationForFamily('csrf'),
    );
  }
  if (crashed(a)) {
    return vulnerable(
      `crashed with HTTP ${a.status} on CSRF probe (${payload.id})`,
      'medium',
      `status=${a.status} body=${a.body.slice(0, 160)}`,
      remediationForFamily('csrf'),
    );
  }
  return vulnerable(
    `CSRF probe answered HTTP ${a.status} instead of 403/401 refusal`,
    'medium',
    `status=${a.status} body=${a.body.slice(0, 160)}`,
    remediationForFamily('csrf'),
  );
}

function isUntrustedRedirectLocation(location: string): boolean {
  const trimmed = location.trim();
  if (trimmed === '') return false;
  if (trimmed.startsWith('//') && trimmed.toLowerCase().includes('evil.example')) return true;
  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.toLowerCase();
    return host === 'evil.example' || host.endsWith('.evil.example');
  } catch {
    return trimmed.toLowerCase().includes('evil.example');
  }
}

export function oauthOutcome(a: HttpAnswer, payload: DoorPayload): Outcome {
  const isStateProbe = payload.id === 'oauth.missing-state' || payload.id === 'oauth.tampered-state';
  const loc = a.headers['location'] ?? '';
  if (!isStateProbe) {
    if (a.status >= 300 && a.status < 400 && isUntrustedRedirectLocation(loc)) {
      return vulnerable(
        `OAuth open redirect accepted untrusted redirect_uri (${payload.value}) -> Location: ${loc}`,
        'critical',
        `status=${a.status} location=${loc}`,
        remediationForFamily('oauth'),
      );
    }
    if (a.status === 400 || a.status === 403 || a.status === 422) {
      if (isUntrustedRedirectLocation(loc)) {
        return vulnerable(
          `OAuth error response still emitted untrusted Location header: ${loc}`,
          'high',
          `status=${a.status} location=${loc}`,
          remediationForFamily('oauth'),
        );
      }
      return defended(`untrusted OAuth redirect_uri rejected (${a.status})`);
    }
    if (is2xx(a)) {
      return vulnerable(
        `OAuth endpoint accepted untrusted redirect_uri with HTTP ${a.status} (${payload.value})`,
        'high',
        `status=${a.status} body=${a.body.slice(0, 160)}`,
        remediationForFamily('oauth'),
      );
    }
    if (a.status === 0 || crashed(a)) {
      return vulnerable(
        `OAuth redirect probe failed with HTTP ${a.status} (${a.error ?? 'server error'})`,
        'medium',
        `status=${a.status} error=${a.error ?? 'none'}`,
        remediationForFamily('oauth'),
      );
    }
    return vulnerable(
      `OAuth redirect probe answered HTTP ${a.status} instead of 400/403/422 rejection`,
      'medium',
      `status=${a.status} location=${loc}`,
      remediationForFamily('oauth'),
    );
  }

  // OAuth missing/tampered state probes.
  if (a.status === 400 || a.status === 401 || a.status === 403 || a.status === 422) {
    return defended(`invalid OAuth state rejected (${a.status})`);
  }
  if (is2xx(a)) {
    return vulnerable(
      `OAuth callback accepted ${payload.id} with HTTP ${a.status}`,
      'high',
      `status=${a.status} body=${a.body.slice(0, 160)}`,
      remediationForFamily('oauth'),
    );
  }
  if (a.status >= 300 && a.status < 400) {
    const setCookie = a.headers['set-cookie'] ?? '';
    return vulnerable(
      `OAuth callback redirected on ${payload.id} (HTTP ${a.status}${setCookie !== '' ? ', Set-Cookie issued' : ''})`,
      'high',
      `status=${a.status} location=${loc} set-cookie=${setCookie !== '' ? 'present' : 'absent'}`,
      remediationForFamily('oauth'),
    );
  }
  if (a.status === 0 || crashed(a)) {
    return vulnerable(
      `OAuth state probe failed with HTTP ${a.status} (${a.error ?? 'server error'})`,
      'medium',
      `status=${a.status} error=${a.error ?? 'none'}`,
      remediationForFamily('oauth'),
    );
  }
  return vulnerable(
    `OAuth state probe answered HTTP ${a.status} instead of 400/401/403/422 rejection`,
    'medium',
    `status=${a.status} body=${a.body.slice(0, 160)}`,
    remediationForFamily('oauth'),
  );
}

export function uploadOutcome(a: HttpAnswer, payload: DoorPayload): Outcome {
  if (payload.id === 'upload.oversize-bomb') {
    if (a.status === 413 || a.status === 400 || a.status === 403 || a.status === 422 || a.status === 503) {
      return defended(`oversized upload refused (${a.status})`);
    }
    if (a.status === 0) {
      return defended(`closed connection before buffering oversized upload (${a.error ?? 'transport'})`);
    }
    if (crashed(a)) {
      return vulnerable(
        `crashed (HTTP ${a.status}) on oversized upload bomb`,
        'medium',
        `status=${a.status} body=${a.body.slice(0, 160)}`,
        remediationForFamily('upload'),
      );
    }
    return vulnerable(
      `accepted oversized upload bomb (HTTP ${a.status})`,
      'high',
      `status=${a.status} body=${a.body.slice(0, 160)}`,
      remediationForFamily('upload'),
    );
  }

  if (payload.id === 'upload.zip-slip-posix' || payload.id === 'upload.zip-slip-windows') {
    if (a.status === 400 || a.status === 403 || a.status === 415 || a.status === 422) {
      return defended(`path-traversal upload filename rejected (${a.status})`);
    }
    if (is2xx(a)) {
      return vulnerable(
        `path-traversal upload filename accepted with HTTP ${a.status} (${payload.value})`,
        'critical',
        `status=${a.status} filename=${payload.value} body=${a.body.slice(0, 160)}`,
        remediationForFamily('upload'),
      );
    }
    return vulnerable(
      `path-traversal upload probe answered HTTP ${a.status} (${a.error ?? 'unexpected'})`,
      'high',
      `status=${a.status} error=${a.error ?? 'none'} body=${a.body.slice(0, 160)}`,
      remediationForFamily('upload'),
    );
  }

  // MIME-type mismatch probe (image/png header with <script> body).
  if (a.status === 400 || a.status === 403 || a.status === 415 || a.status === 422) {
    return defended(`MIME-type mismatch upload rejected (${a.status})`);
  }
  if (is2xx(a)) {
    return vulnerable(
      `MIME-type mismatch accepted (declared image/png with <script> body, HTTP ${a.status})`,
      'high',
      `status=${a.status} body=${a.body.slice(0, 160)}`,
      remediationForFamily('upload'),
    );
  }
  return vulnerable(
    `MIME-type mismatch probe answered HTTP ${a.status} (${a.error ?? 'unexpected'})`,
    'medium',
    `status=${a.status} error=${a.error ?? 'none'} body=${a.body.slice(0, 160)}`,
    remediationForFamily('upload'),
  );
}

/** RFC 4180 CSV cell extractor: handles quoted cells, escaped "" quotes, CRLF and LF. */
function parseCsvCells(csv: string): string[] {
  const cells: string[] = [];
  let i = 0;
  const n = csv.length;
  while (i < n) {
    if (csv[i] === '"') {
      i += 1;
      let cell = '';
      while (i < n) {
        if (csv[i] === '"') {
          if (csv[i + 1] === '"') {
            cell += '"';
            i += 2;
          } else {
            i += 1;
            break;
          }
        } else {
          cell += csv[i] ?? '';
          i += 1;
        }
      }
      cells.push(cell);
      while (i < n && csv[i] !== ',' && csv[i] !== '\n' && csv[i] !== '\r') i += 1;
      if (csv[i] === ',') i += 1;
      else if (csv[i] === '\r' && csv[i + 1] === '\n') i += 2;
      else if (csv[i] === '\n' || csv[i] === '\r') i += 1;
    } else {
      let cell = '';
      while (i < n && csv[i] !== ',' && csv[i] !== '\n' && csv[i] !== '\r') {
        cell += csv[i] ?? '';
        i += 1;
      }
      cells.push(cell);
      if (csv[i] === ',') i += 1;
      else if (csv[i] === '\r' && csv[i + 1] === '\n') i += 2;
      else if (csv[i] === '\n' || csv[i] === '\r') i += 1;
    }
  }
  return cells;
}

const FORMULA_TRIGGER = /^[=+\-@\t\r]/;

export function csvInjectionOutcome(a: HttpAnswer, payload: DoorPayload): Outcome {
  if (a.status === 400 || a.status === 403 || a.status === 422) {
    return defended(`CSV formula payload rejected (${a.status})`);
  }
  if (a.status === 0 || crashed(a)) {
    return vulnerable(
      `CSV formula probe failed with HTTP ${a.status} (${a.error ?? 'server error'})`,
      'medium',
      `status=${a.status} error=${a.error ?? 'none'}`,
      remediationForFamily('csv_injection'),
    );
  }
  if (!is2xx(a)) {
    return vulnerable(
      `CSV formula export probe answered HTTP ${a.status} instead of 2xx (neutralized) or 400/422`,
      'medium',
      `status=${a.status} body=${a.body.slice(0, 160)}`,
      remediationForFamily('csv_injection'),
    );
  }
  const cells = parseCsvCells(a.body);
  const rawMatch = cells.find((c) => {
    const trimmed = c.trimStart();
    return FORMULA_TRIGGER.test(trimmed) && (trimmed === payload.value || trimmed.startsWith(payload.value));
  });
  if (rawMatch !== undefined) {
    return vulnerable(
      `exported CSV contains un-neutralized formula cell (${payload.id})`,
      'high',
      `status=${a.status} cell=${JSON.stringify(rawMatch.slice(0, 80))}`,
      remediationForFamily('csv_injection'),
    );
  }
  return defended(`exported CSV neutralized formula trigger (${payload.id})`);
}
