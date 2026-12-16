// route-har-replay: record an exchange once, replay it forever, deterministically, with no secret ever on disk.
//   HarRecorder   performs fetches (loopback / dev origins only: dev-fuzz-guard) and stores them as HAR 1.2, SANITIZED AT
//                 RECORD TIME by NAME, not by list: any header, query, form, JSON (any depth) or HTML field whose name, lower-
//                 cased with '-' and '_' removed, contains auth|token|key|secret|session|cookie|signature|credential|password|
//                 csrf|jwt|code|sig|bearer|pass is redacted; Cookie/Set-Cookie/Authorization are never written; the generic
//                 secret detector (contract secret-patterns) runs over every header value, URL path segment and text body;
//                 Location URLs, Basic/Bearer credentials and base64 bodies are scrubbed the same way; every timestamp is
//                 pinned to one frozen ISO instant so a recording is byte-stable.
//   HarReplay     serves those entries as a fetch-like function (or as Playwright routes) with no network at all. It REFUSES to
//                 load a HAR that still carries a secret, so a hand-edited or third-party recording cannot smuggle one in.
//   diffAria      line diff of two ARIA snapshots (siso-ui.ts snapshot output): what a change did to the user's surface.
// Zero dependencies: node:* and the sibling guard only.
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { entropy, findSecrets } from '../contract/contract.api.ts';
import { assertDrillOrigin, classifyOrigin } from './dev-fuzz-guard.ts';

export const FROZEN_ISO = '2026-01-01T00:00:00.000Z';
/** Header names that never reach a HAR at all. Compared lower-case. */
const STRIPPED_HEADERS = ['authorization', 'proxy-authorization', 'cookie', 'set-cookie', 'x-api-key', 'x-auth-token', 'x-csrf-token'] as const;
const REDACTED = '[REDACTED]';
const SECRET_NAME = /auth|token|key|secret|session|cookie|signature|credential|password|csrf|jwt|code|sig|bearer|pass/;
/** A field name that names a credential: lower-cased, '-' and '_' dropped, so accessToken, x-amz-security-token and api_key all match. */
/** Short one-time codes are named by a whole word (x-otp, otpCode, mfa_code), so "footprint" is not one. */
const SECRET_WORD = /(?:^|-)(?:otp|totp|hotp|mfa|passcode)(?:-|$|code)/;
export const isSecretName = (name: string): boolean =>
  SECRET_NAME.test(name.toLowerCase().replace(/[-_]/g, '')) || SECRET_WORD.test(name.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase().replace(/[_.\s]/g, '-'));
/** A field that carries whatever it is given ("value", "data"): a long high-entropy string in it is treated as a credential. */
const CARRIER = /^(?:value|val|v|data|payload|blob|content)$/i;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** 128+ bits of hex is a token however its digits fall: 32 random hex characters measure under 3.5 bits about one draw in
 * five and under 3 about one in 8,000 (some are all digits), so an entropy floor alone let real tokens through. */
const HEX_TOKEN = /^[0-9a-f]{32,}$/i;
/** Letters with digits, or both cases (a base64url token has no digit about one draw in 35). */
const mixedRun = (v: string): boolean => /[a-z]/i.test(v) && (/\d/.test(v) || (/[a-z]/.test(v) && /[A-Z]/.test(v)));
const highEntropy = (v: string): boolean => v.length >= 20 && !UUID.test(v) && !/\s/.test(v) && (HEX_TOKEN.test(v) || (mixedRun(v) && entropy(v) >= 3));

export interface HarHeader { name: string; value: string }
export interface HarContent { size: number; mimeType: string; text?: string; encoding?: 'base64' }
export interface HarEntry {
  startedDateTime: string;
  time: number;
  request: { method: string; url: string; httpVersion: string; headers: HarHeader[]; queryString: HarHeader[]; cookies: []; headersSize: -1; bodySize: number; postData?: { mimeType: string; text: string } };
  response: { status: number; statusText: string; httpVersion: string; headers: HarHeader[]; cookies: []; content: HarContent; redirectURL: string; headersSize: -1; bodySize: number };
  cache: Record<string, never>;
  timings: { send: 0; wait: 0; receive: 0 };
}
export interface Har { log: { version: '1.2'; creator: { name: string; version: string }; entries: HarEntry[] } }

// ---- sanitizing (one set of functions: entryFrom writes with them, findHarSecrets checks with them) -------------------
const isStripped = (name: string): boolean => (STRIPPED_HEADERS as readonly string[]).includes(name.toLowerCase());
const CREDENTIAL = /\b(Bearer|Basic)\s+(?!\[REDACTED\])([A-Za-z0-9._~+/=-]{6,})/gi;
/** `Basic <b64>` is a credential only when it decodes to printable `user:password`; `Bearer <token>` always is. */
function isCredential(scheme: string, value: string): boolean {
  if (scheme.toLowerCase() === 'bearer') return true;
  try { const t = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(value, 'base64')); return t.includes(':') && Array.from(t).every((c) => c >= ' '); } catch { return false; }
}
const scrubCredentials = (t: string): string => t.replace(CREDENTIAL, (m, scheme: string, v: string) => (isCredential(scheme, v) ? `${scheme} ${REDACTED}` : m));
const SEGMENT_MARK = /^REDACTED-[0-9a-f]{8}$/;
const decodeSafe = (s: string): string => { try { return decodeURIComponent(s); } catch { return s; } };
const hash8 = (s: string): string => createHash('sha256').update(s).digest('hex').slice(0, 8);
/** A value that is a credential whatever its field is called: a known token shape, a JWT, or a Basic/Bearer pair. */
const secretValue = (v: string): boolean => v !== REDACTED && (findSecrets(v).length > 0 || scrubCredentials(v) !== v);
/** A URL path segment that is a token: a known shape, a long high-entropy run, or an id-like run right after a secret-named segment. */
function secretSegment(seg: string, prev: string): boolean {
  if (seg === '' || SEGMENT_MARK.test(seg)) return false;
  if (secretValue(seg)) return true;
  const mixed = /\d/.test(seg) && /[a-z]/i.test(seg);
  // A 32-hex token can dip under 3.5 bits, even under 3, so hex goes by length; other long runs get the lower floor.
  return HEX_TOKEN.test(seg) || (mixed && seg.length >= 16 && entropy(seg) >= 3.5) || (seg.length >= 20 && mixedRun(seg) && entropy(seg) >= 3)
    || (isSecretName(prev) && seg.length >= 8 && /\d/.test(seg));
}
/** One name=value pair: REDACTED when the name or the value is a credential; a nested URL or JSON/XML/form value is scrubbed inside. */
function scrubPair(k: string, v: string): string {
  if (v === REDACTED) return v;
  if (isSecretName(k) || secretValue(v) || (CARRIER.test(k) && highEntropy(v))) return REDACTED;
  if (/^(?:https?:)?\/\/\S+$|^\/\S*\?\S*=/.test(v)) return scrubUrl(v);
  return /[={<]/.test(v) ? scrubText(v) : v;
}
const pairText = (pairs: ReadonlyArray<readonly [string, string]>): string => pairs.map(([k, v]) => `${encodeURIComponent(k)}=${v === REDACTED ? REDACTED : encodeURIComponent(v)}`).join('&');
const RELATIVE_BASE = 'https://relative.invalid';

/** A URL (absolute or relative) with secret path segments, query values, fragment params and userinfo redacted. `sorted` also sorts the
 *  query and drops the fragment: the key a recording is stored and looked up under. Idempotent. */
export function scrubUrl(raw: string, sorted = false): string {
  const abs = /^[a-z][a-z0-9+.-]*:/i.test(raw);
  let u: URL;
  try { u = new URL(raw, RELATIVE_BASE); } catch { return scrubText(raw); }
  if (u.password !== '') u.password = 'REDACTED';
  if (u.username !== '' && (secretValue(u.username) || u.password !== '')) u.username = 'REDACTED';
  let prev = '';
  u.pathname = u.pathname.split('/').map((s) => { const d = decodeSafe(s); const out = secretSegment(d, prev) ? `REDACTED-${hash8(d)}` : s; prev = d; return out; }).join('/');
  let pairs = [...u.searchParams.entries()].map(([k, v]) => [k, scrubPair(k, v)] as const);
  if (sorted) pairs = pairs.toSorted(([a, av], [b, bv]) => (a === b ? (av < bv ? -1 : 1) : a < b ? -1 : 1));
  const frag = u.hash.slice(1);
  const hash = sorted || frag === '' ? '' : frag.includes('=') ? `#${pairText([...new URLSearchParams(frag).entries()].map(([k, v]) => [k, scrubPair(k, v)] as const))}` : `#${scrubText(frag)}`;
  u.search = '';
  u.hash = '';
  const base = abs ? u.href : u.href.slice(RELATIVE_BASE.length);
  return `${base}${pairs.length === 0 ? '' : `?${pairText(pairs)}`}${hash}`;
}
const normalizeUrl = (raw: string): string => scrubUrl(raw, true);

const JSON_FIELD = /"((?:[^"\\]|\\.)*)"(\s*:\s*)("(?:[^"\\]|\\.)*"|-?\d[\d.eE+-]*)/g;
const HTML_FIELD = /(<(?:input|meta)\b[^>]*?\bname\s*=\s*["']([^"']*)["'][^>]*?\b(?:value|content)\s*=\s*["'])([^"']*)(["'])/gi;
const HTML_FIELD_REV = /(<(?:input|meta)\b[^>]*?\b(?:value|content)\s*=\s*["'])([^"']*)(["'][^>]*?\bname\s*=\s*["']([^"']*)["'])/gi;
const MULTIPART_PART = /(Content-Disposition:[^\r\n]*?\bname="([^"]*)"[^\r\n]*(?:\r?\n[^\r\n]+)*\r?\n\r?\n)([^\r\n]+)/gi;
const XML_FIELD = /<([A-Za-z][\w.-]*:)?([A-Za-z][\w.-]*)(\s[^>]*)?>([^<]+)<\/\1\2>/g;
/** HTML elements whose names look secret ("code") but whose text is page content, not a field. */
const HTML_TEXT = new Set(['code', 'pre', 'kbd', 'samp', 'var', 'label', 'title', 'option', 'span', 'div', 'p', 'a', 'b', 'i', 'em', 'strong', 'td', 'th', 'li', 'small', 'button', 'script', 'style']);
const ASSIGNED = /\b([A-Za-z][\w-]*)(\s*[:=]\s*)(["']?)(?!\[REDACTED\])([^\s"'&<>,;]{4,})/g;
const FORM = /^[^\s=&]+=[^\s&]*(?:&[^\s=&]+=[^\s&]*)*$/;
const BASE64_RUN = /[A-Za-z0-9+/_-]{16,}={0,2}/g;
/** UTF-8 text a base64 run decodes to, or null when it is not mostly printable text. */
function base64Text(run: string): string | null {
  const bytes = Buffer.from(run.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
  if (bytes.length < 8) return null;
  let text: string;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { return null; }
  const printable = Array.from(text).filter((c) => c >= ' ' || c === '\n' || c === '\t').length;
  return printable / Array.from(text).length >= 0.95 ? text : null;
}
/** Every secret-named JSON leaf at any depth, and every leaf under a secret-named object, redacted (used when the line regex cannot reach). */
function redactJson(v: unknown, under: boolean): unknown {
  if (Array.isArray(v)) return v.map((x) => redactJson(x, under));
  if (typeof v === 'object' && v !== null) {
    // {name, value} pairs (cookie lists, form-field arrays, GraphQL variables): the name says what the value is.
    const pairName = 'value' in v && typeof (v as { name?: unknown }).name === 'string' ? String((v as { name?: unknown }).name) : null;
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, redactJson(x, under || isSecretName(k) || (k === 'value' && pairName !== null && isSecretName(pairName)))]));
  }
  if (under && (typeof v === 'string' || typeof v === 'number') && v !== REDACTED) return REDACTED;
  return v;
}

/** One text body (or header value) with every credential redacted. Idempotent: scrubText(scrubText(x)) === scrubText(x). */
export function scrubText(text: string, depth = 0): string {
  let t = scrubCredentials(text);
  t = t.replace(JSON_FIELD, (m, k: string, sep: string, v: string) => {
    if (v === `"${REDACTED}"`) return m;
    const raw = v.startsWith('"') ? v.slice(1, -1) : v;
    if (isSecretName(k) || (CARRIER.test(k) && highEntropy(raw))) return `"${k}"${sep}"${REDACTED}"`;
    return v.startsWith('"') && /^(?:https?:)?\/\/\S+\?\S*=/.test(raw) && scrubUrl(raw) !== raw ? `"${k}"${sep}${JSON.stringify(scrubUrl(raw))}` : m;
  });
  t = t.replace(MULTIPART_PART, (m, head: string, name: string, v: string) => (isSecretName(name) && v !== REDACTED ? `${head}${REDACTED}` : m));
  t = t.replace(XML_FIELD, (m, ns: string | undefined, name: string, attrs: string | undefined, v: string) =>
    (isSecretName(name) && !HTML_TEXT.has(name.toLowerCase()) && v.trim() !== REDACTED ? `<${ns ?? ''}${name}${attrs ?? ''}>${REDACTED}</${ns ?? ''}${name}>` : m));
  t = t.replace(HTML_FIELD, (m, pre: string, name: string, _v: string, q: string) => (isSecretName(name) && _v !== REDACTED ? `${pre}${REDACTED}${q}` : m));
  t = t.replace(HTML_FIELD_REV, (m, pre: string, v: string, post: string, name: string) => (isSecretName(name) && v !== REDACTED ? `${pre}${REDACTED}${post}` : m));
  if (FORM.test(t.trim())) {
    t = t.trim().split('&').map((p) => {
      const i = p.indexOf('=');
      const k = p.slice(0, i), v = p.slice(i + 1), dv = decodeSafe(v.replace(/\+/g, ' '));
      const s = scrubPair(decodeSafe(k.replace(/\+/g, ' ')), dv);
      return s === dv ? p : `${k}=${s === REDACTED ? REDACTED : encodeURIComponent(s)}`;
    }).join('&');
  }
  else t = t.replace(ASSIGNED, (m, k: string, sep: string, q: string) => (isSecretName(k) ? `${k}${sep}${q}${REDACTED}` : m));
  for (const hit of findSecrets(t)) t = t.split(hit.match).join(REDACTED);
  if (depth < 2) t = t.replace(BASE64_RUN, (run) => { const d = base64Text(run); return d !== null && scrubText(d, depth + 1) !== d ? REDACTED : run; });
  if (/^\s*[[{]/.test(t)) {
    try { const parsed: unknown = JSON.parse(t); const clean = JSON.stringify(redactJson(parsed, false)); if (clean !== JSON.stringify(parsed)) t = clean; } catch { return t; } // not JSON: the text scrub above stands
  }
  return t;
}

/** A header value with credentials redacted: a secret-named header loses its value; a URL-valued one is scrubbed as a URL. */
function scrubHeader(name: string, value: string): string {
  if (isSecretName(name)) return value === REDACTED ? value : REDACTED;
  const n = name.toLowerCase();
  const urlish = n === 'location' || n === 'content-location' || n === 'refresh' || /^(?:https?:\/\/|\/)\S*$/.test(value);
  return scrubText(urlish && n !== 'refresh' ? scrubUrl(value) : value);
}

/** Headers as HAR pairs, stripped and scrubbed, sorted by name so the recording does not depend on wire order. `Date` is pinned. */
function sanitizeHeaders(headers: Iterable<readonly [string, string]>, clockIso = FROZEN_ISO): HarHeader[] {
  const out: HarHeader[] = [];
  for (const [name, value] of headers) {
    if (isStripped(name)) continue;
    const n = name.toLowerCase();
    out.push({ name: n, value: n === 'date' ? new Date(clockIso).toUTCString() : scrubHeader(n, value) });
  }
  return out.toSorted((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.value < b.value ? -1 : 1));
}

const TEXTUAL = /^(?:text\/|application\/(?:json|xml|javascript|x-www-form-urlencoded|[\w.+-]*\+(?:json|xml)))/i;
const NO_BODY = new Set([101, 204, 205, 304]);
/** A binary body as base64; when it is really UTF-8 text that carries a credential, the scrubbed text is stored instead. */
function binaryContent(body: Uint8Array): string {
  const b64 = Buffer.from(body).toString('base64');
  const text = body.byteLength >= 8 ? base64Text(b64) : null;
  if (text === null) return b64;
  const clean = scrubText(text);
  return clean === text ? b64 : Buffer.from(clean).toString('base64');
}

export interface Exchange { method: string; url: string; requestHeaders: Iterable<readonly [string, string]>; requestBody?: string | undefined; status: number; statusText: string; responseHeaders: Iterable<readonly [string, string]>; body: Uint8Array }

/** Build one sanitized entry. This is the only place a request/response becomes a HAR entry. */
export function entryFrom(x: Exchange, clockIso = FROZEN_ISO): HarEntry {
  const url = normalizeUrl(x.url);
  const respHeaders = sanitizeHeaders(x.responseHeaders, clockIso);
  const mimeType = respHeaders.find((h) => h.name === 'content-type')?.value ?? 'application/octet-stream';
  const textual = TEXTUAL.test(mimeType);
  const content: HarContent = textual
    ? { size: x.body.byteLength, mimeType, text: scrubText(Buffer.from(x.body).toString('utf8')) }
    : { size: x.body.byteLength, mimeType, text: binaryContent(x.body), encoding: 'base64' };
  const reqHeaders = sanitizeHeaders(x.requestHeaders, clockIso);
  const reqMime = reqHeaders.find((h) => h.name === 'content-type')?.value ?? 'text/plain';
  return {
    startedDateTime: clockIso,
    time: 0,
    request: {
      method: x.method.toUpperCase(), url, httpVersion: 'HTTP/1.1', headers: reqHeaders,
      queryString: [...new URL(url).searchParams.entries()].map(([name, value]) => ({ name, value })),
      cookies: [], headersSize: -1, bodySize: x.requestBody === undefined ? 0 : Buffer.byteLength(x.requestBody),
      ...(x.requestBody === undefined ? {} : { postData: { mimeType: reqMime, text: scrubText(x.requestBody) } }),
    },
    response: { status: x.status, statusText: x.statusText, httpVersion: 'HTTP/1.1', headers: respHeaders, cookies: [], content, redirectURL: respHeaders.find((h) => h.name === 'location')?.value ?? '', headersSize: -1, bodySize: x.body.byteLength },
    cache: {},
    timings: { send: 0, wait: 0, receive: 0 },
  };
}

interface LooseEntry {
  request?: { headers?: Array<{ name?: unknown; value?: unknown }>; cookies?: unknown[]; url?: unknown; postData?: { text?: unknown } };
  response?: { headers?: Array<{ name?: unknown; value?: unknown }>; cookies?: unknown[]; redirectURL?: unknown; content?: { text?: unknown; encoding?: unknown } };
}
/** Every secret still in a HAR, as human-readable findings (empty = clean): the writer's own scrubbers, asked whether they would change anything. */
export function findHarSecrets(har: unknown): string[] {
  const out: string[] = [];
  const entries = (har as { log?: { entries?: unknown } } | null)?.log?.entries;
  if (!Array.isArray(entries)) return ['not a HAR: log.entries is missing'];
  for (const [i, e] of entries.entries()) {
    const en = e as LooseEntry;
    for (const side of ['request', 'response'] as const) {
      for (const h of en[side]?.headers ?? []) {
        const name = String(h.name), value = String(h.value);
        if (isStripped(name)) out.push(`entry ${i} ${side} header "${name}"`);
        else if (name.toLowerCase() !== 'date' && scrubHeader(name.toLowerCase(), value) !== value) out.push(`entry ${i} ${side} header "${name}" carries a secret`);
      }
      if ((en[side]?.cookies ?? []).length > 0) out.push(`entry ${i} ${side} carries cookies`);
    }
    const url = String(en.request?.url);
    try { if (urlSecret(url)) out.push(`entry ${i} url carries a secret`); } catch { out.push(`entry ${i} has an invalid url`); }
    const redirect = typeof en.response?.redirectURL === 'string' ? en.response.redirectURL : '';
    if (redirect !== '' && scrubUrl(redirect) !== redirect) out.push(`entry ${i} redirectURL carries a secret`);
    const post = en.request?.postData?.text;
    if (typeof post === 'string' && scrubText(post) !== post) out.push(`entry ${i} request body carries a secret`);
    const text = en.response?.content?.text;
    if (typeof text === 'string') {
      const body = en.response?.content?.encoding === 'base64' ? base64Text(text) : text;
      if (body !== null && scrubText(body) !== body) out.push(`entry ${i} response body carries a secret`);
    }
  }
  if (scrubCredentials(JSON.stringify(har)) !== JSON.stringify(har)) out.push('a bearer token appears in the text');
  return out;
}
/** True when scrubbing the URL would redact a path segment, query value, fragment param or userinfo it still carries. */
function urlSecret(url: string): boolean {
  const u = new URL(url);
  if (u.password !== '' && u.password !== 'REDACTED') return true;
  let prev = '';
  for (const s of u.pathname.split('/')) { const d = decodeSafe(s); if (secretSegment(d, prev)) return true; prev = d; }
  return [...u.searchParams.entries()].some(([k, v]) => scrubPair(k, v) !== v);
}

// ---- recording --------------------------------------------------------------------------------------------------------
export type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;
/** A recording request carries a deadline: a hung DEV server fails the recording instead of hanging it. */
const FETCH_TIMEOUT_MS = 15_000;

export class HarRecorder {
  readonly #entries: HarEntry[] = [];
  readonly #fetch: FetchFn;
  readonly #clock: string;
  constructor(opts: { fetch?: FetchFn; clockIso?: string } = {}) {
    this.#fetch = opts.fetch ?? fetch;
    this.#clock = opts.clockIso ?? FROZEN_ISO;
  }
  /** Fetch (loopback / dev only, no redirect following) and record the sanitized exchange. Returns the live response, rebuilt. */
  async fetch(url: string, init: RequestInit = {}): Promise<Response> {
    assertDrillOrigin(url);
    const deadline = AbortSignal.timeout(FETCH_TIMEOUT_MS);
    const signal = init.signal ? AbortSignal.any([init.signal, deadline]) : deadline;
    const res = await this.#fetch(url, { ...init, redirect: 'manual', signal });
    const body = new Uint8Array(await res.arrayBuffer());
    const headers = new Headers(init.headers);
    const requestBody = typeof init.body === 'string' ? init.body : undefined;
    this.#entries.push(entryFrom({ method: init.method ?? 'GET', url, requestHeaders: headers.entries(), requestBody, status: res.status, statusText: res.statusText, responseHeaders: res.headers.entries(), body }, this.#clock));
    return new Response(NO_BODY.has(res.status) ? null : body, { status: res.status, statusText: res.statusText, headers: res.headers });
  }
  toHar(): Har { return { log: { version: '1.2', creator: { name: 'siso-ui', version: '1.1.1' }, entries: [...this.#entries] } }; }
  /** Pretty, key-stable JSON; refuses to write if anything slipped through. */
  save(path: string): void {
    const har = this.toHar();
    const bad = findHarSecrets(har);
    if (bad.length > 0) throw new Error(`HAR not written: secrets survived sanitizing: ${bad.join('; ')}`);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${JSON.stringify(har, null, 2)}\n`);
  }
}

// ---- replay -----------------------------------------------------------------------------------------------------------
const isObj = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
/** The shape replay reads: every entry has a request method/url, a response status and a content object. */
function isHar(x: unknown): x is Har {
  const log = isObj(x) ? x['log'] : undefined;
  const entries = isObj(log) ? log['entries'] : undefined;
  return Array.isArray(entries) && entries.every((e: unknown) => {
    const req = isObj(e) ? e['request'] : undefined;
    const res = isObj(e) ? e['response'] : undefined;
    return isObj(req) && typeof req['method'] === 'string' && typeof req['url'] === 'string' && Array.isArray(req['headers'])
      && isObj(res) && typeof res['status'] === 'number' && Array.isArray(res['headers']) && isObj(res['content']);
  });
}

export class HarMissError extends Error {
  readonly method: string;
  readonly url: string;
  constructor(method: string, url: string) { super(`har-replay: no recorded ${method} ${url}`); this.name = 'HarMissError'; this.method = method; this.url = url; }
}

const bodyKey = (method: string, body: string | undefined): string => (method === 'GET' || method === 'HEAD' || body === undefined ? '' : `#${createHash('sha256').update(scrubText(body)).digest('hex').slice(0, 12)}`);

export class HarReplay {
  readonly #byKey = new Map<string, HarEntry[]>();
  readonly #served = new Map<string, number>();
  readonly misses: string[] = [];
  constructor(har: Har) {
    const bad = findHarSecrets(har);
    if (bad.length > 0) throw new Error(`har-replay: REFUSED to load a HAR that carries secrets: ${bad.join('; ')}`);
    for (const e of har.log.entries) {
      const k = `${e.request.method} ${normalizeUrl(e.request.url)}${bodyKey(e.request.method, e.request.postData?.text)}`;
      this.#byKey.set(k, [...(this.#byKey.get(k) ?? []), e]);
    }
  }
  static fromFile(path: string): HarReplay {
    const raw: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (!isHar(raw)) throw new Error(`har-replay: ${path} is not a HAR 1.2 file (log.entries with request.method/url and response.status/content)`);
    return new HarReplay(raw);
  }

  /** The next recorded entry for this request (repeated requests walk the recording in order, then repeat the last). */
  lookup(method: string, url: string, body?: string): HarEntry {
    const k = `${method.toUpperCase()} ${normalizeUrl(url)}${bodyKey(method.toUpperCase(), body)}`;
    const list = this.#byKey.get(k);
    if (list === undefined) { this.misses.push(k); throw new HarMissError(method.toUpperCase(), url); }
    const n = this.#served.get(k) ?? 0;
    this.#served.set(k, n + 1);
    return list[Math.min(n, list.length - 1)] as HarEntry;
  }

  /** A fetch-like function that never touches the network. */
  readonly fetch: FetchFn = (input, init = {}) => {
    try { return Promise.resolve(responseOf(this.lookup(init.method ?? 'GET', input, typeof init.body === 'string' ? init.body : undefined))); } catch (e) { return Promise.reject(e instanceof Error ? e : new Error(String(e))); }
  };
}

export function responseOf(e: HarEntry): Response {
  const c = e.response.content;
  const body: Uint8Array | null = NO_BODY.has(e.response.status) ? null : c.encoding === 'base64' ? Buffer.from(c.text ?? '', 'base64') : Buffer.from(c.text ?? '', 'utf8');
  const headers = new Headers();
  for (const h of e.response.headers) if (h.name !== 'content-length' && h.name !== 'content-encoding' && h.name !== 'transfer-encoding') headers.append(h.name, h.value);
  return new Response(body, { status: e.response.status, statusText: e.response.statusText, headers });
}

// ---- Playwright hooks (structural types: no playwright import here) -------------------------------------------------------
export interface RouteLike { request(): { url(): string; method(): string; postData?(): string | null }; fulfill(o: { status: number; headers: Record<string, string>; body: Buffer }): Promise<void>; abort(code?: string): Promise<void> }
export interface RoutablePage { route(url: string, handler: (route: RouteLike) => Promise<void>): Promise<void>; addInitScript(script: string): Promise<void> }

/** Serve every request the page makes from the HAR; anything unrecorded or off-origin is aborted (and logged in replay.misses). */
export async function routeFromHar(page: RoutablePage, replay: HarReplay, clockIso: string = FROZEN_ISO): Promise<void> {
  await page.addInitScript(frozenClockScript(clockIso));
  await page.route('**/*', async (route) => {
    const req = route.request();
    if (!classifyOrigin(req.url()).allowed) { await route.abort('blockedbyclient'); return; }
    try {
      const e = replay.lookup(req.method(), req.url(), req.postData?.() ?? undefined);
      const c = e.response.content;
      await route.fulfill({ status: e.response.status, headers: Object.fromEntries(e.response.headers.filter((h) => h.name !== 'content-length' && h.name !== 'content-encoding').map((h) => [h.name, h.value])), body: c.encoding === 'base64' ? Buffer.from(c.text ?? '', 'base64') : Buffer.from(c.text ?? '', 'utf8') });
    } catch (err) {
      if (!(err instanceof HarMissError)) throw err;
      await route.abort('failed');
    }
  });
}

/** An init script that pins Date.now() / new Date() to one instant; install with page.addInitScript. */
export const frozenClockScript = (iso: string = FROZEN_ISO): string => {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) throw new Error(`frozenClockScript: "${iso}" is not an ISO instant`);
  return `(() => { const T = ${t}; const R = Date; class F extends R { constructor(...a) { if (a.length === 0) super(T); else super(...a); } static now() { return T; } } globalThis.Date = F; })();`;
};

// ---- ARIA snapshot diff -------------------------------------------------------------------------------------------------
export interface AriaDiff { same: boolean; added: string[]; removed: string[]; text: string }

/** Line diff (LCS) of two ARIA YAML snapshots: `< ` is gone, `> ` is new, unchanged lines are summarized, not printed. */
export function diffAria(before: string, after: string): AriaDiff {
  const a = before.split('\n').filter((l) => l !== '');
  const b = after.split('\n').filter((l) => l !== '');
  const dp: number[][] = Array.from({ length: a.length + 1 }, () => Array.from({ length: b.length + 1 }, () => 0));
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) (dp[i] as number[])[j] = a[i] === b[j] ? ((dp[i + 1] as number[])[j + 1] as number) + 1 : Math.max((dp[i + 1] as number[])[j] as number, (dp[i] as number[])[j + 1] as number);
  const added: string[] = [];
  const removed: string[] = [];
  const lines: string[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) { i++; j++; } else if (j < b.length && (i === a.length || ((dp[i] as number[])[j + 1] as number) >= ((dp[i + 1] as number[])[j] as number))) { added.push(b[j] as string); lines.push(`> ${b[j]}`); j++; } else { removed.push(a[i] as string); lines.push(`< ${a[i]}`); i++; }
  }
  return { same: added.length === 0 && removed.length === 0, added, removed, text: lines.join('\n') };
}
