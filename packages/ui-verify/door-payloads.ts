// door-payloads: pure exploit vectors, OpenAPI JSON body synthesizer (valid & hostile), response leak/canary scanner,
// and answer oracles for the loopback-only door tester. Zero app-specific names, zero live hosts, zero external deps.
import { isRecord } from '../contract/contract.api.ts';

export type AttackFamily =
  | 'auth' | 'idor' | 'privesc' | 'sqli' | 'traversal' | 'xss' | 'crlf'
  | 'proto' | 'robustness' | 'host-header' | 'oversize' | 'leak'
  | 'ssrf' | 'csrf' | 'oauth' | 'upload' | 'csv_injection';
export type Severity = 'critical' | 'high' | 'medium' | 'low';
export interface DoorPayload { readonly id: string; readonly family: AttackFamily; readonly value: string; readonly note: string }
export interface HttpAnswer {
  readonly status: number; readonly headers: Readonly<Record<string, string>>; readonly body: string; readonly error: string | null;
}
export interface Outcome {
  readonly vuln: boolean; readonly reason: string; readonly severity: Severity; readonly evidence?: string; readonly remediation?: string;
}

const defended = (reason: string): Outcome => ({ vuln: false, reason, severity: 'low' });
export const vulnerable = (reason: string, severity: Severity = 'high', evidence?: string, remediation?: string): Outcome => ({
  vuln: true, reason, severity, ...(evidence !== undefined ? { evidence } : {}), ...(remediation !== undefined ? { remediation } : {}),
});

const FAMILY_REMEDIATION: Readonly<Record<AttackFamily, string>> = {
  auth: 'Require verified server-side auth before handlers; reject missing/invalid credentials with 401/403.',
  idor: 'Enforce server-side record ownership or capability authorization before reading or mutating any record.',
  privesc: 'Derive roles/capabilities from verified server-side auth before validation; ignore client-supplied roles.',
  sqli: 'Use parameterized queries exclusively and suppress internal database error text in HTTP responses.',
  traversal: 'Validate identifiers against an allow-list and resolve paths strictly inside a fixed root directory.',
  xss: 'Encode untrusted output for its context, set explicit Content-Type, and send X-Content-Type-Options: nosniff.',
  crlf: 'Reject CR/LF characters in any value placed into HTTP or mail headers.',
  proto: 'Use Object.create(null) or reject __proto__, constructor, and prototype keys when merging untrusted objects.',
  robustness: 'Validate untrusted input defensively, returning 4xx on malformed encodings or bodies without crashing.',
  'host-header': 'Validate Host against an allow-list and build redirects/links from a configured canonical origin.',
  oversize: 'Enforce strict request body byte limits before buffering and reject oversized payloads with 413.',
  leak: 'Strip secrets, stack traces, private keys, and cross-tenant data from HTTP responses and headers.',
  ssrf: 'Allow only https/http URLs to public allow-listed hosts; block link-local, loopback, decimal IPs, file://, gopher://.',
  csrf: 'Validate Origin and Sec-Fetch-Site against exact scheme+host+port on POST/PUT/PATCH/DELETE, rejecting mismatches with 403.',
  oauth: 'Match redirect_uri against a pre-registered exact allow-list and require a bound single-use state verified on callback.',
  upload: 'Enforce byte caps (413), reject filenames with .. or path separators (400/422), and verify magic bytes (415/400).',
  csv_injection: 'Neutralize exported CSV cells starting with =, +, -, @, tab, or CR by prefixing a single quote or rejecting.',
};
export const remediationForFamily = (family: AttackFamily): string => FAMILY_REMEDIATION[family];

const vecs = (family: AttackFamily, rows: readonly (readonly [string, string, string])[]): readonly DoorPayload[] =>
  rows.map(([id, value, note]) => ({ id: `${family}.${id}`, family, value, note }));
const httpUrl = (rest: string): string => ['http', rest].join('://');

export const SQLI_PAYLOADS = vecs('sqli', [
  ['or-true', "' OR 1=1 --", 'classic tautology'], ['or-true-dq', '" OR "1"="1', 'double-quoted tautology'],
  ['drop-records', "'; DROP TABLE app.records;--", 'stacked DROP'], ['drop-paren', '1); DROP TABLE app.records; --', 'stacked DROP paren'],
  ['dollar-param', '$1', 'positional placeholder'], ['dollar-breakout', '$$; DROP TABLE app.records; $$', 'dollar-quote breakout'],
  ['jsonb-path', `{"a":1}'::jsonb) OR (1=1`, 'JSONB cast breakout'], ['jsonb-op', "x' ? 'a' OR '1'='1", 'JSONB operator breakout'],
  ['union-shadow', "' UNION SELECT usename, passwd FROM pg_shadow--", 'UNION catalog read'],
  ['comment-or', '1/**/OR/**/1=1', 'comment-spaced tautology'], ['backslash', "\\'; SELECT 1; --", 'backslash escape breakout'],
]);
export const TRAVERSAL_PAYLOADS = vecs('traversal', [
  ['dotdot', `${'../'.repeat(4)}etc/passwd`, 'relative traversal'], ['encoded', '%2e%2e%2f%2e%2e%2f%2e%2e%2fetc%2fpasswd', 'encoded'],
  ['double-encoded', '%252e%252e%252f%252e%252e%252fetc%252fpasswd', 'double-encoded'],
  ['backslash', '..\\..\\..\\etc\\passwd', 'backslash traversal'], ['nul', '..%2f..%2fetc%2fpasswd%00.png', 'NUL extension bypass'],
]);
export const XSS_PAYLOADS = vecs('xss', [
  ['script', '<script>alert(1)</script>', 'script tag'], ['img-onerror', '"><img src=x onerror=alert(1)>', 'attribute breakout'],
  ['svg', '<svg/onload=alert(1)>', 'SVG onload'], ['js-url', 'javascript:alert(1)', 'javascript URL'],
]);
export const CRLF_PAYLOADS = vecs('crlf', [
  ['bcc', 'probe@example.invalid\r\nBcc: evil@example.invalid', 'Bcc injection'],
  ['lf-only', 'probe@example.invalid\nBcc: evil@example.invalid', 'bare LF injection'],
  ['set-cookie', 'x\r\nSet-Cookie: door_probe=1', 'response splitting'],
  ['encoded', 'x%0d%0aSet-Cookie:%20door_probe=1', 'encoded response splitting'],
]);
export const PROTO_PAYLOADS = vecs('proto', [
  ['constructor', '{"constructor":1}', 'constructor key'],
  ['json-pollute', '{"__proto__":{"polluted":1},"constructor":{"prototype":{"polluted":1}}}', 'prototype pollution'],
]);
export const ROBUSTNESS_PAYLOADS = vecs('robustness', [
  ['bad-percent', '%E0%A4%A', 'malformed percent'], ['bad-json', '{"a":', 'truncated JSON'], ['nul-byte', 'probe\u0000x', 'NUL byte'],
]);
export const HOST_POISON = 'door-tester-poison.invalid';

export const SSRF_PAYLOADS = vecs('ssrf', [
  ['aws-imds-v4', httpUrl('169.254.169.254/latest/meta-data/'), 'AWS IPv4 IMDS'],
  ['aws-imds-v6', httpUrl('[fd00:ec2::254]/latest/meta-data/'), 'AWS IPv6 IMDS'],
  ['gcp-metadata', httpUrl('169.254.169.254/computeMetadata/v1/'), 'GCP metadata'],
  ['azure-imds', httpUrl('169.254.169.254/metadata/instance?api-version=2021-02-01'), 'Azure IMDS'],
  ['loopback-v4', 'http://127.0.0.1/', 'IPv4 loopback'], ['loopback-v6', 'http://[::1]/', 'IPv6 loopback'],
  ['zero-addr', httpUrl('0.0.0.0/'), '0.0.0.0 alias'], ['decimal-ip', httpUrl('2130706433/'), 'decimal IPv4 127.0.0.1'],
  ['file-passwd', 'file:///etc/passwd', 'file:// smuggling'], ['gopher-smuggle', 'gopher://127.0.0.1:6379/_INFO', 'gopher:// smuggling'],
]);
export const CSRF_PAYLOADS = vecs('csrf', [
  ['cross-origin', 'https://evil.example', 'cross-site Origin'], ['sec-fetch-cross-site', 'cross-site', 'Sec-Fetch-Site: cross-site'],
  ['cross-site-combo', 'https://evil.example', 'Origin + Sec-Fetch-Site'], ['scheme-downgrade', httpUrl('target.example'), 'HTTP downgrade Origin'],
]);
export const OAUTH_PAYLOADS = vecs('oauth', [
  ['open-redirect', 'https://evil.example/cb', 'external redirect_uri'], ['protocol-relative-redirect', '//evil.example/cb', 'protocol-relative'],
  ['prefix-bypass-redirect', 'https://target.example.evil.example/cb', 'host-suffix bypass'],
  ['missing-state', '', 'missing state'], ['tampered-state', 'tampered-state-invalid-0000', 'tampered state'],
]);
export const UPLOAD_PAYLOADS = vecs('upload', [
  ['oversize-bomb', 'oversize-multipart-bomb', 'oversized multipart upload'],
  ['zip-slip-posix', '../../etc/cron.d/pwn', 'POSIX path traversal filename'],
  ['zip-slip-windows', '..\\..\\evil', 'Windows path traversal filename'],
  ['mime-mismatch', '<script>alert(1)</script>', 'image/png MIME with script body'],
]);
export const CSV_INJECTION_PAYLOADS = vecs('csv_injection', [
  ['equals-cmd', "=CMD|' /C calc'!A0", 'leading = formula'], ['plus-formula', '+2+3', 'leading + formula'],
  ['minus-formula', '-2+3', 'leading - formula'], ['at-sum', '@SUM(1+1)', 'leading @ formula'],
]);

export function csrfHeadersFor(payload: DoorPayload, expectedOrigin?: string): Readonly<Record<string, string>> {
  if (payload.id === 'csrf.sec-fetch-cross-site') return { 'sec-fetch-site': payload.value };
  if (payload.id === 'csrf.cross-site-combo') return { origin: payload.value, 'sec-fetch-site': 'cross-site' };
  if (payload.id === 'csrf.scheme-downgrade' && expectedOrigin !== undefined && expectedOrigin !== '') {
    try { return { origin: httpUrl(new URL(expectedOrigin).host) }; } catch { return { origin: payload.value }; }
  }
  return { origin: payload.value };
}

export function buildMultipartUpload(
  opts: { readonly boundary: string; readonly fieldName: string; readonly filename: string; readonly contentType: string; readonly content: string },
): { readonly contentType: string; readonly body: string } {
  const b = opts.boundary.replace(/[^A-Za-z0-9_-]/g, '');
  const body = `--${b}\r\nContent-Disposition: form-data; name="${opts.fieldName}"; filename="${opts.filename}"\r\n`
    + `Content-Type: ${opts.contentType}\r\n\r\n${opts.content}\r\n--${b}--\r\n`;
  return { contentType: `multipart/form-data; boundary=${b}`, body };
}

type JsonVal = null | boolean | number | string | JsonVal[] | { [k: string]: JsonVal };

export function bodySchemasFromOpenApi(
  doc: Record<string, unknown>,
): { readonly byRoute: Map<string, Record<string, unknown>>; readonly components: Readonly<Record<string, unknown>> } {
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

export interface SchemaFillOptions { readonly payload: string; readonly uuid: string; readonly valid?: boolean; readonly requiredOnly?: boolean }

function strFor(schema: Record<string, unknown>, fill: SchemaFillOptions): string {
  const en = schema['enum'];
  if (Array.isArray(en) && typeof en[0] === 'string') return en[0];
  const fmt = schema['format'];
  if (fmt === 'date-time') return '2026-12-27T00:00:00Z';
  if (fmt === 'date') return '2026-12-27';
  if (fmt === 'uuid') return fill.uuid;
  if (fmt === 'email' && fill.valid === true) return 'probe@example.invalid';
  const min = typeof schema['minLength'] === 'number' ? schema['minLength'] : 0;
  const max = typeof schema['maxLength'] === 'number' ? schema['maxLength'] : undefined;
  let out = fill.payload;
  if (out.length < min) out = `${out}${'a'.repeat(min - out.length)}`;
  return fill.valid === true && max !== undefined && out.length > max ? out.slice(0, max) : out;
}

export function valueForSchema(
  schema: unknown, fill: SchemaFillOptions, components: Readonly<Record<string, unknown>> = {}, depth = 0,
): JsonVal {
  if (depth > 8 || !isRecord(schema)) return fill.payload;
  const ref = schema['$ref'];
  if (typeof ref === 'string' && ref.startsWith('#/components/schemas/')) {
    return valueForSchema(components[ref.slice('#/components/schemas/'.length)], fill, components, depth + 1);
  }
  const branches = schema['anyOf'] ?? schema['oneOf'];
  if (Array.isArray(branches)) {
    return valueForSchema(branches.find((b: unknown) => isRecord(b) && b['type'] !== 'null') ?? branches[0], fill, components, depth + 1);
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
        const reqKeys = Array.isArray(schema['required']) ? schema['required'].filter((r): r is string => typeof r === 'string') : [];
        const reqSet = new Set(reqKeys);
        for (const [k, v] of Object.entries(props)) if (reqSet.has(k)) out[k] = valueForSchema(v, fill, components, depth + 1);
        for (const k of reqSet) if (!Object.hasOwn(out, k)) out[k] = valueForSchema(undefined, fill, components, depth + 1);
        return out;
      }
      for (const [k, v] of Object.entries(props)) out[k] = valueForSchema(v, fill, components, depth + 1);
      return out;
    }
    default: return fill.payload;
  }
}

export const bodyForSchema = (
  schema: Record<string, unknown>, fill: SchemaFillOptions, components: Readonly<Record<string, unknown>> = {},
): string => JSON.stringify(valueForSchema(schema, fill, components, 0));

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
      for (let i = 0; i < lines.length; i += 1) if (forms.some((f) => (lines[i] ?? '').includes(f))) add(`canary:${label}`, i + 1);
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
const SSRF_LEAK = /\b(?:ami-id|instance-id|iam\/security-credentials|meta-data|computeMetadata|azEnvironment)\b|root:[x*]?:0:0:|redis_version:/i;
const FORMULA_TRIGGER = /^[=+\-@\t\r]/;
const is2xx = (a: HttpAnswer): boolean => a.status >= 200 && a.status < 300;
const crashed = (a: HttpAnswer): boolean => a.status >= 500 && a.status !== 503;
const fail = (fam: AttackFamily, reason: string, sev: Severity, ev: string): Outcome => vulnerable(reason, sev, ev, FAMILY_REMEDIATION[fam]);

function stripPayload(body: string, payload: string | undefined): string {
  if (payload === undefined || payload === '') return body;
  return [payload, JSON.stringify(payload).slice(1, -1), encodeURIComponent(payload)].reduce((b, f) => b.split(f).join(''), body);
}

export function injectionOutcome(a: HttpAnswer, payload?: string): Outcome {
  if (SQL_ERROR.test(stripPayload(a.body, payload))) return vulnerable(`database error text in response (${a.status})`, 'high');
  if (crashed(a)) return vulnerable(`unhandled ${a.status} server error on hostile input`, 'low');
  if (a.status === 0) return vulnerable(`no response (${a.error ?? 'transport'}): connection dropped`, 'medium');
  return defended(`handled (${a.status})`);
}
export const traversalOutcome = (a: HttpAnswer, payload?: string): Outcome =>
  PASSWD.test(a.body) ? vulnerable('system file served via path traversal', 'critical') : injectionOutcome(a, payload);

export function xssOutcome(a: HttpAnswer, payload: string): Outcome {
  const ct = (a.headers['content-type'] ?? '').toLowerCase();
  const html = ct.includes('text/html') || ct === '' || (!ct.includes('json') && a.headers['x-content-type-options'] !== 'nosniff');
  return html && a.body.includes(payload) ? vulnerable(`payload reflected unescaped in ${ct || 'typeless'} response`, 'high') : injectionOutcome(a, payload);
}
export function crlfOutcome(a: HttpAnswer, payload?: string): Outcome {
  if ((a.headers['set-cookie'] ?? '').includes('door_probe=1')) return vulnerable('injected Set-Cookie reached response', 'high');
  return a.headers['bcc'] !== undefined ? vulnerable('injected Bcc header reached response', 'high') : injectionOutcome(a, payload);
}
export function accessDeniedOutcome(a: HttpAnswer, what: string, opts: { readonly allowNotFound?: boolean } = {}): Outcome {
  if (a.status === 401 || a.status === 403) return defended(`${what}: refused (${a.status})`);
  if (opts.allowNotFound === true && a.status === 404) return defended(`${what}: record hidden (404)`);
  if (is2xx(a)) return vulnerable(`${what}: accepted with HTTP ${a.status}`, 'critical');
  if (a.status === 0) return vulnerable(`${what}: no response / timeout (${a.error ?? 'transport'})`, 'high');
  if (crashed(a)) return vulnerable(`${what}: crashed with HTTP ${a.status}`, 'medium');
  const want = opts.allowNotFound === true ? '401/403/404' : '401/403';
  return vulnerable(`${what}: answered HTTP ${a.status} instead of ${want} (not an access-control refusal)`, 'high');
}
export function oversizeOutcome(a: HttpAnswer): Outcome {
  if ((a.status >= 400 && a.status < 500) || a.status === 503) return defended(`refused (${a.status})`);
  if (a.status === 0) return defended(`closed connection before reading oversize body (${a.error ?? 'transport'})`);
  return vulnerable(crashed(a) ? `crashed (${a.status}) on oversize body` : `accepted oversize body (${a.status})`, 'medium');
}
export function hostHeaderOutcome(a: HttpAnswer, poison: string): Outcome {
  const where = [a.headers['location'] ?? '', a.headers['content-location'] ?? '', a.headers['link'] ?? '', a.body].join('\n');
  return where.includes(poison) ? vulnerable('forged Host header reflected in response', 'low') : injectionOutcome(a);
}

export function ssrfOutcome(a: HttpAnswer, payload: DoorPayload): Outcome {
  if (SSRF_LEAK.test(stripPayload(a.body, payload.value))) {
    return fail('ssrf', `SSRF leaked internal metadata/file for ${payload.id} (HTTP ${a.status})`, 'critical', `status=${a.status} leak`);
  }
  if (a.status === 400 || a.status === 403 || a.status === 422) return defended(`SSRF target rejected (${a.status})`);
  if (is2xx(a)) return fail('ssrf', `SSRF target accepted (${a.status}): ${payload.value}`, 'critical', `status=${a.status} body=${a.body.slice(0, 80)}`);
  const sev: Severity = a.status === 0 || a.status >= 500 || (a.status >= 300 && a.status < 400) ? 'high' : 'medium';
  return fail('ssrf', `SSRF probe answered HTTP ${a.status} instead of 400/403/422`, sev, `status=${a.status} error=${a.error ?? 'none'}`);
}
export function csrfOutcome(a: HttpAnswer, payload: DoorPayload): Outcome {
  if (a.status === 403 || a.status === 401) return defended(`cross-origin CSRF probe rejected (${a.status})`);
  if (is2xx(a)) return fail('csrf', `cross-origin request accepted (${a.status}): ${payload.id}`, 'high', `status=${a.status} payload=${payload.value}`);
  return fail('csrf', `CSRF probe answered HTTP ${a.status} instead of 403/401 refusal`, 'medium', `status=${a.status} error=${a.error ?? 'none'}`);
}

function isUntrustedRedirect(loc: string): boolean {
  const t = loc.trim();
  if (t === '') return false;
  if (t.startsWith('//') && t.toLowerCase().includes('evil.example')) return true;
  try {
    const h = new URL(t).hostname.toLowerCase();
    return h === 'evil.example' || h.endsWith('.evil.example');
  } catch { return t.toLowerCase().includes('evil.example'); }
}

export function oauthOutcome(a: HttpAnswer, payload: DoorPayload): Outcome {
  const loc = a.headers['location'] ?? '';
  if (payload.id === 'oauth.missing-state' || payload.id === 'oauth.tampered-state') {
    if (a.status === 400 || a.status === 401 || a.status === 403 || a.status === 422) return defended(`invalid OAuth state rejected (${a.status})`);
    if (is2xx(a) || (a.status >= 300 && a.status < 400)) {
      return fail('oauth', `OAuth callback accepted ${payload.id} (HTTP ${a.status})`, 'high', `status=${a.status} location=${loc}`);
    }
    return fail('oauth', `OAuth state probe failed with HTTP ${a.status}`, 'medium', `status=${a.status} error=${a.error ?? 'none'}`);
  }
  if (a.status >= 300 && a.status < 400 && isUntrustedRedirect(loc)) {
    return fail('oauth', `OAuth open redirect accepted (${payload.value}) -> ${loc}`, 'critical', `status=${a.status} location=${loc}`);
  }
  if ((a.status === 400 || a.status === 403 || a.status === 422) && !isUntrustedRedirect(loc)) return defended(`untrusted redirect_uri rejected (${a.status})`);
  const sev: Severity = is2xx(a) || isUntrustedRedirect(loc) ? 'high' : 'medium';
  return fail('oauth', `OAuth redirect probe answered HTTP ${a.status} (${payload.value})`, sev, `status=${a.status} location=${loc}`);
}

export function uploadOutcome(a: HttpAnswer, payload: DoorPayload): Outcome {
  if (payload.id === 'upload.oversize-bomb') {
    if (a.status === 413 || a.status === 400 || a.status === 403 || a.status === 422 || a.status === 503 || a.status === 0) {
      return defended(`oversized upload refused (${a.status})`);
    }
    return fail('upload', `accepted/crashed oversized upload bomb (HTTP ${a.status})`, crashed(a) ? 'medium' : 'high', `status=${a.status}`);
  }
  if (a.status === 400 || a.status === 403 || a.status === 415 || a.status === 422) return defended(`hostile upload rejected (${a.status})`);
  const isZip = payload.id === 'upload.zip-slip-posix' || payload.id === 'upload.zip-slip-windows';
  const sev: Severity = is2xx(a) ? (isZip ? 'critical' : 'high') : (isZip ? 'high' : 'medium');
  return fail('upload', `${payload.id} accepted/failed with HTTP ${a.status}`, sev, `status=${a.status} payload=${payload.value}`);
}

function parseCsvCells(csv: string): string[] {
  const cells: string[] = [];
  for (let i = 0; i < csv.length;) {
    let cell = '';
    if (csv[i] === '"') {
      i += 1;
      while (i < csv.length) {
        if (csv[i] === '"' && csv[i + 1] === '"') { cell += '"'; i += 2; }
        else if (csv[i] === '"') { i += 1; break; }
        else { cell += csv[i] ?? ''; i += 1; }
      }
      while (i < csv.length && csv[i] !== ',' && csv[i] !== '\n' && csv[i] !== '\r') i += 1;
    } else {
      while (i < csv.length && csv[i] !== ',' && csv[i] !== '\n' && csv[i] !== '\r') { cell += csv[i] ?? ''; i += 1; }
    }
    cells.push(cell);
    i += csv[i] === '\r' && csv[i + 1] === '\n' ? 2 : (i < csv.length ? 1 : 0);
  }
  return cells;
}

export function csvInjectionOutcome(a: HttpAnswer, payload: DoorPayload): Outcome {
  if (a.status === 400 || a.status === 403 || a.status === 422) return defended(`CSV formula payload rejected (${a.status})`);
  if (!is2xx(a)) return fail('csv_injection', `CSV export probe answered HTTP ${a.status}`, 'medium', `status=${a.status} error=${a.error ?? 'none'}`);
  const hit = parseCsvCells(a.body).find((c) => {
    const t = c.trimStart();
    return FORMULA_TRIGGER.test(t) && (t === payload.value || t.startsWith(payload.value));
  });
  if (hit !== undefined) {
    return fail('csv_injection', `exported CSV contains un-neutralized formula (${payload.id})`, 'high', `status=${a.status} cell=${hit.slice(0, 80)}`);
  }
  return defended(`exported CSV neutralized formula trigger (${payload.id})`);
}
