// door-payloads: pure exploit vectors, OpenAPI JSON body synthesizer (valid & hostile), response leak/canary scanner,
// and answer oracles for the loopback-only door tester. Zero app-specific names, zero live hosts, zero external deps.
import { isRecord } from '../contract/contract.api.ts';

export type AttackFamily =
  | 'auth' | 'idor' | 'privesc' | 'sqli' | 'traversal' | 'xss' | 'crlf'
  | 'proto' | 'robustness' | 'host-header' | 'oversize' | 'leak';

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
}

const defended = (reason: string): Outcome => ({ vuln: false, reason, severity: 'low' });
export const vulnerable = (reason: string, severity: Severity = 'high'): Outcome => ({ vuln: true, reason, severity });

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
