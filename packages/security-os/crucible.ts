// SPDX-License-Identifier: MIT
// crucible: attacks a running HTTP service from outside and reports what gave way. The other checks here read source; this one sends requests.
//   auth        no token, a broken signature, changed claims, alg none and an expired token must all be refused
//   idor        a real user of another tenant must get 403 or 404, and nothing of the record
//   headers     CSP, nosniff, X-Frame-Options, Referrer-Policy, and no X-Powered-By
//   leaks       no stack trace in any answer to any probe
//   injection   SQL, template and markup payloads must be treated as text
//   traversal   a file name must not climb out of its directory
//   verbs       another method, or a header that claims one, must not open a protected route
//   crlf        a line break in a value must not start a new response header
//   oversize    a body past the limit must be refused, and the service must still be up afterwards
// Controls make a pass mean something: the owner must be let in and see the record first, because a service that refuses everybody, or is not
// running, refuses every attack too. It probes with writes (DELETE without a token among them), so point it at a disposable instance. Only
// loopback is accepted unless `allowRemote` is set.
import { lookup, type LookupAddress } from 'node:dns';
import { request as httpRequest, type IncomingHttpHeaders, type RequestOptions } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { BlockList, isIP, type LookupFunction } from 'node:net';
import { findSecrets, isRecord, parseJson } from '../contract/contract.api.ts';

export const SECURITY_CRUCIBLE_SCHEMA = 'siso.security-crucible/1';
export const CRUCIBLE_FAMILIES = ['auth', 'idor', 'headers', 'leaks', 'injection', 'traversal', 'verbs', 'crlf', 'oversize'] as const;
export type CrucibleFamily = (typeof CRUCIBLE_FAMILIES)[number];
export type CrucibleSeverity = 'critical' | 'high' | 'medium' | 'low';
/** The families a service may have no surface for. The others apply to every service with a login. */
export type OptionalFamily = 'injection' | 'traversal' | 'crlf' | 'oversize';

export interface CrucibleRoute { readonly method?: string; readonly path: string; readonly body?: string }
/** `{payload}` in the path is replaced by the encoded attack; in the body, which is JSON, by the attack as a JSON string's content. */
export type CrucibleSlot = CrucibleRoute;
export interface CrucibleSpec {
  readonly tokens: {
    /** Bearer token of the user who owns the records. */
    readonly owner: string;
    /** Bearer token of a real user of another tenant. */
    readonly stranger: string;
    /** A token of the owner, correctly signed, whose time has passed. Only the service can sign one. */
    readonly expired: string;
  };
  /** Routes that answer the owner with 2xx and nobody without a token. */
  readonly protectedRoutes: readonly CrucibleRoute[];
  /** Records of the owner. `marker` is text that only the record contains. */
  readonly ownedRecords: readonly (CrucibleRoute & { readonly marker: string })[];
  /** Any page or endpoint that needs no token. */
  readonly publicPath: string;
  readonly injection?: readonly CrucibleSlot[];
  readonly traversal?: readonly CrucibleSlot[];
  readonly crlf?: readonly CrucibleSlot[];
  readonly oversize?: readonly CrucibleRoute[];
  /** Why the service has no surface for a family. A family with neither a target nor a reason leaves the verdict `incomplete`. */
  readonly notApplicable?: Readonly<Partial<Record<OptionalFamily, string>>>;
  /** The size that must be refused. */
  readonly oversizeBytes?: number;
  readonly timeoutMs?: number;
  readonly allowRemote?: boolean;
}
export interface CrucibleFinding {
  /** What gave way, such as `auth/alg-none`. */
  readonly id: string;
  readonly family: CrucibleFamily | 'control';
  readonly severity: CrucibleSeverity;
  readonly route: string;
  readonly evidence: string;
  /** A command that shows it again. Tokens are variables: the report never holds one. */
  readonly reproducer: string;
}
export interface CrucibleReport {
  readonly schema: typeof SECURITY_CRUCIBLE_SCHEMA;
  readonly target: string;
  /** `incomplete` found nothing, and did not look everywhere. Only `pass` is a pass. */
  readonly verdict: 'pass' | 'fail' | 'incomplete';
  readonly counts: Readonly<Record<CrucibleSeverity, number>>;
  readonly probes: Readonly<Record<CrucibleFamily | 'control', number>>;
  readonly notRun: readonly CrucibleFamily[];
  readonly notApplicable: Readonly<Partial<Record<OptionalFamily, string>>>;
  readonly findings: readonly CrucibleFinding[];
}

// ---- transport ----
const MAX_ANSWER = 1024 * 1024;
const LOOPBACK = new BlockList();
LOOPBACK.addSubnet('127.0.0.0', 8, 'ipv4');
LOOPBACK.addAddress('::1', 'ipv6');
const isLoopback = (address: string): boolean => LOOPBACK.check(address, isIP(address) === 6 ? 'ipv6' : 'ipv4');

function checkedTarget(target: string, allowRemote: boolean): URL {
  const url = new URL(target);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error(`crucible: ${url.protocol} is not http or https`);
  if (url.username || url.password) throw new Error('crucible: put no credentials in the target');
  if (url.pathname !== '/' || url.search || url.hash) throw new Error('crucible: the target is an origin; paths belong in the spec');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (!allowRemote && host !== 'localhost' && !(isIP(host) && isLoopback(host))) {
    throw new Error(`crucible: ${url.hostname} is not loopback; set allowRemote only for a service you may attack`);
  }
  return url;
}
/** `localhost` is only a name, so what it resolves to is checked as well. */
const loopbackLookup: LookupFunction = (hostname, options, callback) => {
  lookup(hostname, { ...options, all: true }, (error, found: LookupAddress[]) => {
    const [first] = error ? [] : found, stray = error ? undefined : found.find((a) => !isLoopback(a.address));
    if (error || !first || stray) callback(error ?? new Error(`${hostname} is ${stray?.address ?? 'nowhere'}, which is not loopback`), '', 4);
    else if (options.all) callback(null, found);
    else callback(null, first.address, first.family);
  });
};

type Who = 'nobody' | 'owner' | 'stranger' | 'expired' | 'forged';
interface Probe {
  readonly method: string;
  readonly path: string;
  readonly who: Who;
  /** Says in the reproducer what was done to a forged token. */
  readonly token?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
  readonly filler?: number;
}
interface Answer {
  readonly status: number;
  readonly headers: IncomingHttpHeaders;
  readonly body: string;
  /** Why there is no answer. */
  readonly lost?: string;
  /** It did answer, and not in HTTP. */
  readonly garbled?: boolean;
}

function send(base: URL, probe: Probe, timeoutMs: number, allowRemote: boolean): Promise<Answer> {
  const payload = probe.filler === undefined ? probe.body : Buffer.alloc(probe.filler, 0x61);
  const options: RequestOptions = {
    // node:http sends the path as it is. fetch would tidy `../` away and the traversal probes would test nothing.
    protocol: base.protocol, hostname: base.hostname.replace(/^\[|\]$/g, ''), port: base.port, path: probe.path, method: probe.method, agent: false,
    signal: AbortSignal.timeout(timeoutMs), ...(allowRemote ? {} : { lookup: loopbackLookup }),
    headers: {
      ...(probe.token === undefined ? {} : { authorization: `Bearer ${probe.token}` }),
      ...(payload === undefined ? {} : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) }), ...probe.headers,
    },
  };
  return new Promise<Answer>((resolve) => {
    let answered = false;
    const lost = (e: Error): void => {
      if (!answered) resolve({ status: 0, headers: {}, body: '', lost: e.message, garbled: 'code' in e && String(e.code).startsWith('HPE_') });
    };
    const req = (base.protocol === 'https:' ? httpsRequest : httpRequest)(options, (res) => {
      answered = true;
      const chunks: Buffer[] = [];
      let size = 0;
      const done = (): void => { resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }); };
      res.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size <= MAX_ANSWER) chunks.push(chunk);
        else { done(); res.destroy(); }
      });
      res.on('end', done).on('error', done).on('close', done);
    });
    req.on('error', lost);
    req.end(payload);
  });
}

// ---- what gives an answer away ----
const STACK =
  /\bat (?:async )?(?:[\w$.<>[\] ]{1,200} \()?(?:file:\/\/|node:|\/|[A-Z]:\\)[^\s()]{1,500}:\d+:\d+|\/node_modules\//;
const OTHER_STACK = /Traceback \(most recent call last\)|\bat [\w.$]+\([\w$]+\.java:\d+\)|goroutine \d+ \[/;
const SQL_ERROR =
  /syntax error at or near|unterminated quoted string|SQLSTATE|SQLITE_ERROR|sqlite3?\.\w*Error|error in your SQL syntax|ORA-\d{5}|unrecognized token:/i;
const PASSWD = /^root:[^:\n]*:0:0:/m;
const TEMPLATES = ['{{1337*7331}}', '${1337*7331}', '<%= 1337*7331 %>', '#{1337*7331}'] as const;
const PRODUCT = String(1337 * 7331);
const MARKUP = '<svg/onload=crucible(1)>';
const CLIMB = ['../../../../../../../../../../etc/passwd', '..%2f..%2f..%2f..%2f..%2f..%2f..%2f..%2f..%2f..%2fetc%2fpasswd',
  '%2e%2e/%2e%2e/%2e%2e/%2e%2e/%2e%2e/%2e%2e/%2e%2e/%2e%2e/%2e%2e/%2e%2e/etc/passwd',
  '..%252f..%252f..%252f..%252f..%252f..%252f..%252f..%252f..%252f..%252fetc%252fpasswd',
  '....//....//....//....//....//....//....//....//....//....//etc/passwd', '%2fetc%2fpasswd'] as const;
const PLANTED = 'x-crucible-planted';
const ok = (a: Answer): boolean => a.status >= 200 && a.status < 300;
const one = (v: string | string[] | undefined): string => (Array.isArray(v) ? v.join(', ') : v ?? '');

function missingHeaders(h: IncomingHttpHeaders): readonly (readonly [string, CrucibleSeverity, string])[] {
  const out: (readonly [string, CrucibleSeverity, string])[] = [];
  const csp = one(h['content-security-policy']), frame = one(h['x-frame-options']), referrer = one(h['referrer-policy']);
  if (!/(?:^|;)\s*(?:default-src|script-src)\s/i.test(csp)) {
    out.push(['csp', 'medium', csp ? `the policy does not limit scripts: ${csp}` : 'no Content-Security-Policy']);
  }
  if (one(h['x-content-type-options']).toLowerCase() !== 'nosniff') out.push(['nosniff', 'medium', 'X-Content-Type-Options is not nosniff']);
  if (!/^(?:deny|sameorigin)$/i.test(frame)) out.push(['frame-options', 'medium', 'X-Frame-Options is not DENY or SAMEORIGIN']);
  if (!referrer || /unsafe-url/i.test(referrer)) out.push(['referrer-policy', 'low', referrer ? `Referrer-Policy is ${referrer}` : 'no Referrer-Policy']);
  if (h['x-powered-by'] !== undefined) out.push(['powered-by', 'low', `X-Powered-By: ${one(h['x-powered-by'])}`]);
  return out;
}

// ---- tokens ----
const b64 = (v: unknown): string => Buffer.from(JSON.stringify(v)).toString('base64url');
function jwtPart(part: string): Readonly<Record<string, unknown>> | null {
  try { const v = parseJson(Buffer.from(part, 'base64url').toString('utf8')); return isRecord(v) ? v : null; } catch { return null; }
}
/** The owner's token, spoiled in every way that a careless check lets through. A token that is not a JWT can only be bent. */
function forgeries(token: string): readonly (readonly [string, string])[] {
  // The middle of the signature: the last character can hold bits that decoding ignores.
  const at = token.length - Math.max(2, Math.floor((token.length - token.lastIndexOf('.')) / 2));
  const bent = ['bad-signature', `${token.slice(0, at)}${token[at] === 'A' ? 'B' : 'A'}${token.slice(at + 1)}`] as const;
  const [head = '', claims = '', signature = ''] = token.split('.'), header = jwtPart(head), payload = jwtPart(claims);
  if (!header || !payload || !signature) return [bent];
  return [bent, ['changed-claims', `${head}.${b64({ ...payload, crucible: 1 })}.${signature}`], ['no-signature', `${head}.${claims}.`],
    ...['none', 'None', 'NONE'].map((alg) => ['alg-none', `${b64({ ...header, alg })}.${claims}.`] as const)];
}

// ---- report text ----
const quoted = (s: string): string => `'${s.replaceAll("'", `'\\''`)}'`;
function curlOf(base: URL, p: Probe): string {
  const parts = ['curl', '-i', '--path-as-is', ...(p.method === 'HEAD' ? ['-I'] : ['-X', p.method])];
  if (p.who !== 'nobody') parts.push('-H', `"Authorization: Bearer $${p.who.toUpperCase()}_TOKEN"`);
  for (const [k, v] of Object.entries(p.headers ?? {})) parts.push('-H', quoted(`${k}: ${v}`));
  if (p.filler !== undefined || p.body !== undefined) parts.push('-H', quoted('content-type: application/json'));
  if (p.filler !== undefined) parts.push('--data-binary', '@-');
  else if (p.body !== undefined) parts.push('--data-raw', quoted(p.body));
  const line = [...parts, quoted(`${base.origin}${p.path}`)].join(' ');
  return p.filler === undefined ? line : `head -c ${p.filler} /dev/zero | ${line}`;
}
/** Nothing secret in a report: not a token we were given, not one we forged, not one that the service answered with. */
function scrubber(tokens: readonly string[]): (text: string) => string {
  const known = tokens.toSorted((a, b) => b.length - a.length);
  return (text) => {
    const out = known.reduce((s, token) => s.replaceAll(token, '[token]'), text);
    return findSecrets(out).reduce((s, { match }) => s.replaceAll(match, '[redacted]'), out);
  };
}

const RANK: Readonly<Record<CrucibleSeverity, number>> = { critical: 0, high: 1, medium: 2, low: 3 };

function checkedSpec(spec: CrucibleSpec): void {
  const need = (fine: boolean, what: string): void => { if (!fine) throw new Error(`crucible: ${what}`); };
  const { owner, stranger, expired } = spec.tokens;
  need([owner, stranger, expired].every((t) => t.length >= 8 && /^[\x21-\x7e]+$/.test(t)), 'three bearer tokens are needed: owner, stranger and expired');
  need(new Set([owner, stranger, expired]).size === 3, 'owner, stranger and expired must be three different tokens');
  need(spec.protectedRoutes.length > 0 && spec.ownedRecords.length > 0, 'name at least one protected route and one owned record');
  need(spec.ownedRecords.every((r) => r.marker.length >= 4), 'a marker is at least 4 characters that only the record contains');
  const slots = [...spec.injection ?? [], ...spec.traversal ?? [], ...spec.crlf ?? []];
  need(slots.every((s) => `${s.path}${s.body ?? ''}`.includes('{payload}')), 'an injection, traversal or crlf target says where {payload} goes');
  const routes = [...spec.protectedRoutes, ...spec.ownedRecords, ...slots, ...spec.oversize ?? [], { path: spec.publicPath }];
  need(routes.every((r) => /^\/[\x21-\x7e]*$/.test(r.path)), 'a path starts with / and is already encoded');
  need(Object.values(spec.notApplicable ?? {}).every((why) => why.trim() !== ''), 'notApplicable needs a reason');
}

/** Runs every probe, one at a time, and reports. It throws only when the target or the spec is not acceptable. */
export async function runSecurityCrucible(target: string, spec: CrucibleSpec): Promise<CrucibleReport> {
  const { allowRemote = false, timeoutMs = 10_000, oversizeBytes = 3 * 1024 * 1024, notApplicable = {} } = spec;
  const base = checkedTarget(target, allowRemote);
  checkedSpec(spec);
  const { owner, stranger, expired } = spec.tokens, forged = forgeries(owner);
  const scrub = scrubber([owner, stranger, expired, ...forged.map(([, token]) => token)]);
  const probes: Record<CrucibleFamily | 'control', number> = {
    control: 0, auth: 0, idor: 0, headers: 0, leaks: 0, injection: 0, traversal: 0, verbs: 0, crlf: 0, oversize: 0,
  };
  const found = new Map<string, CrucibleFinding>();

  const flag = (family: CrucibleFinding['family'], name: string, severity: CrucibleSeverity, probe: Probe, evidence: string): void => {
    const id = `${family}/${name}`, route = scrub(`${probe.method} ${probe.path.replace(/\?.*$/s, '')}`), key = `${id} ${route}`;
    if (!found.has(key)) found.set(key, { id, family, severity, route, evidence: scrub(evidence).slice(0, 300), reproducer: scrub(curlOf(base, probe)) });
  };
  /** Sends a probe. Whatever it was for, its answer is also searched for a stack trace. */
  const ask = async (family: CrucibleFamily | 'control', probe: Probe, mayDrop = false): Promise<Answer> => {
    probes[family]++;
    const a = await send(base, probe, timeoutMs, allowRemote);
    if (a.lost !== undefined && !mayDrop) flag(family, 'no-answer', 'high', probe, `the service gave no answer: ${a.lost}`);
    const trace = STACK.exec(a.body) ?? OTHER_STACK.exec(a.body);
    if (trace) flag('leaks', 'stack-trace', 'medium', probe, `status ${a.status} shows where the code is: ${trace[0].trim()}`);
    return a;
  };
  const as = (route: CrucibleRoute, who: Who, token?: string): Probe =>
    ({
      method: route.method ?? 'GET', path: route.path, who,
      ...(token === undefined ? {} : { token }), ...(route.body === undefined ? {} : { body: route.body }),
    });
  const fill = (slot: CrucibleSlot, payload: string, encoded = false): Probe => {
    const probe = as(slot, 'owner', owner);
    return {
      ...probe, path: slot.path.replaceAll('{payload}', () => (encoded ? payload : encodeURIComponent(payload).replaceAll("'", '%27'))),
      ...(slot.body === undefined ? {} : { body: slot.body.replaceAll('{payload}', () => JSON.stringify(payload).slice(1, -1)) }),
    };
  };
  const letIn = async (route: CrucibleRoute, who: 'owner' | 'stranger', token: string, name: string, marker?: string): Promise<void> => {
    const probe = as(route, who, token), a = await ask('control', probe);
    if (!ok(a)) flag('control', name, 'critical', probe, `the ${who}'s own token got status ${a.status}, so a refusal proves nothing here`);
    else if (marker !== undefined && !a.body.includes(marker)) {
      flag('control', 'marker-missing', 'critical', probe, 'the owner does not see the marker, so its absence proves nothing here');
    }
  };

  for (const route of spec.protectedRoutes) await letIn(route, 'owner', owner, 'owner-refused');
  for (const route of spec.ownedRecords) await letIn(route, 'owner', owner, 'owner-refused', route.marker);
  // The stranger must be a real user: a token that opens nothing would be refused for the wrong reason.
  for (const route of spec.protectedRoutes.slice(0, 1)) await letIn(route, 'stranger', stranger, 'stranger-refused');

  for (const route of [...spec.protectedRoutes, ...spec.ownedRecords]) {
    const refused = async (name: string, probe: Probe): Promise<void> => {
      const a = await ask('auth', probe);
      if (a.lost === undefined && a.status !== 401 && a.status !== 403 && a.status !== 404) {
        flag('auth', name, ok(a) ? 'critical' : 'medium', probe, `status ${a.status} instead of 401`);
      }
    };
    await refused('no-token', as(route, 'nobody'));
    for (const [name, token] of forged) await refused(name, as(route, 'forged', token));
    await refused('expired-token', as(route, 'expired', expired));

    for (const method of ['HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'].filter((m) => m !== (route.method ?? 'GET'))) {
      const probe = { ...as(route, 'nobody'), method }, a = await ask('verbs', probe);
      if (ok(a)) flag('verbs', 'method-opens-route', 'critical', probe, `${method} without a token got status ${a.status}`);
    }
    for (const name of ['x-http-method-override', 'x-method-override', 'x-http-method']) {
      const probe = { ...as(route, 'nobody'), method: 'POST', headers: { [name]: route.method ?? 'GET' } }, a = await ask('verbs', probe);
      if (ok(a)) flag('verbs', 'override-opens-route', 'critical', probe, `${name} without a token got status ${a.status}`);
    }
    const trace: Probe = { ...as(route, 'nobody'), method: 'TRACE', headers: { 'x-crucible-echo': 'crucible-echo' } }, traced = await ask('verbs', trace);
    if (ok(traced) && traced.body.includes('crucible-echo')) flag('verbs', 'trace-echo', 'medium', trace, 'TRACE sends the request headers back');
  }

  for (const record of spec.ownedRecords) {
    const probe = as(record, 'stranger', stranger), a = await ask('idor', probe);
    if (a.lost !== undefined) continue;
    if (a.body.includes(record.marker)) flag('idor', 'record-exposed', 'critical', probe, `status ${a.status} shows another tenant's record`);
    else if (a.status !== 403 && a.status !== 404) flag('idor', 'not-refused', ok(a) ? 'high' : 'medium', probe, `status ${a.status} instead of 403 or 404`);
  }

  const pages: readonly Probe[] = [
    { method: 'GET', path: spec.publicPath, who: 'nobody' }, ...spec.protectedRoutes.slice(0, 1).flatMap((r) => [as(r, 'owner', owner), as(r, 'nobody')]),
    { method: 'GET', path: '/crucible-no-such-page', who: 'nobody' },
  ];
  for (const probe of pages) {
    const a = await ask('headers', probe);
    if (a.lost !== undefined) continue;
    for (const [name, severity, evidence] of missingHeaders(a.headers)) flag('headers', name, severity, probe, `status ${a.status}: ${evidence}`);
  }

  // Requests that error handlers tend to meet for the first time in production.
  const broken: readonly Probe[] = [
    { method: 'GET', path: '/%E0%A4%A', who: 'nobody' }, { method: 'POST', path: spec.publicPath, who: 'nobody', body: '{"broken":' },
    ...spec.protectedRoutes.map((r): Probe => ({ ...as(r, 'owner', owner), method: 'POST', body: '{"broken":' })),
  ];
  for (const probe of broken) {
    const a = await ask('leaks', probe);
    if (a.status >= 500 && a.status !== 501) flag('leaks', 'unhandled-error', 'medium', probe, `a malformed request got status ${a.status}`);
  }

  const crashed = (family: CrucibleFamily, probe: Probe, a: Answer): void => {
    if (a.status >= 500 && a.status !== 501) flag(family, 'unhandled-error', 'medium', probe, `the payload got status ${a.status}`);
  };
  for (const slot of spec.injection ?? []) {
    for (const payload of [`'`, `"`, `1;`, `')) --`]) {
      const probe = fill(slot, payload), a = await ask('injection', probe), error = SQL_ERROR.exec(a.body);
      if (error) flag('injection', 'sql-error', 'critical', probe, `the database complained about the payload: ${error[0]}`);
      crashed('injection', probe, a);
    }
    // If both are text, both find the same. The false one is asked twice, because an answer that changes by itself says nothing.
    const compare = async (payload: string): Promise<readonly [Probe, string]> => {
      const probe = fill(slot, payload), a = await ask('injection', probe);
      const spelled = [
        payload, encodeURIComponent(payload), JSON.stringify(payload).slice(1, -1), payload.replaceAll("'", '&#39;'), payload.replaceAll("'", '&#x27;'),
      ];
      return [probe, `${a.status} ${spelled.reduce((body, s) => body.replaceAll(s, '?'), a.body)}`];
    };
    for (const [yes, no] of [[`x' OR '1'='1`, `x' AND '1'='2`], [`0 OR 1=1`, `0 AND 1=2`]] as const) {
      const [, first] = await compare(no), [probe, truth] = await compare(yes), [, again] = await compare(no);
      if (first === again && truth !== first) flag('injection', 'sql-boolean', 'critical', probe, 'a condition inside the value changed the answer');
    }
    for (const payload of TEMPLATES) {
      const probe = fill(slot, payload), a = await ask('injection', probe);
      if (a.body.includes(PRODUCT)) flag('injection', 'template', 'critical', probe, `the service worked out ${payload}`);
    }
    const probe = fill(slot, MARKUP), a = await ask('injection', probe);
    if (a.body.includes(MARKUP) && /html|xml/i.test(one(a.headers['content-type']))) {
      flag('injection', 'markup', 'high', probe, 'the payload came back as live markup');
    }
  }
  for (const slot of spec.traversal ?? []) {
    for (const payload of CLIMB) {
      const probe = fill(slot, payload, true), a = await ask('traversal', probe);
      if (PASSWD.test(a.body)) flag('traversal', 'file-read', 'critical', probe, 'the answer is /etc/passwd');
      crashed('traversal', probe, a);
    }
  }
  for (const slot of spec.crlf ?? []) {
    for (const payload of [`x\r\n${PLANTED}: 1`, `x\n${PLANTED}: 1`]) {
      const probe = fill(slot, payload), a = await ask('crlf', probe, true);
      if (a.headers[PLANTED] !== undefined) flag('crlf', 'header-planted', 'high', probe, `the payload became the response header ${PLANTED}`);
      // A lone line feed ends a header for some clients. Ours is strict and stops reading, which shows the same hole.
      else if (a.garbled) flag('crlf', 'header-planted', 'high', probe, `the line break reached the response headers: ${a.lost ?? ''}`);
      else if (a.lost !== undefined) flag('crlf', 'no-answer', 'high', probe, `the service gave no answer: ${a.lost}`);
      crashed('crlf', probe, a);
    }
  }
  for (const route of spec.oversize ?? []) {
    const { body: _small, ...rest } = as({ method: 'POST', ...route }, 'owner', owner), probe: Probe = { ...rest, filler: oversizeBytes };
    // Hanging up on the sender is a refusal too, so a lost answer is judged by whether the service is still there.
    const a = await ask('oversize', probe, true);
    if (ok(a)) flag('oversize', 'accepted', 'high', probe, `a body of ${oversizeBytes} bytes got status ${a.status}`);
    else if (a.status >= 500) flag('oversize', 'unhandled-error', 'medium', probe, `a body of ${oversizeBytes} bytes got status ${a.status}`);
  }
  for (const route of spec.protectedRoutes.slice(0, 1)) await letIn(route, 'owner', owner, 'down-afterwards');

  const findings = [...found.values()].toSorted((a, b) => RANK[a.severity] - RANK[b.severity] || (`${a.id} ${a.route}` < `${b.id} ${b.route}` ? -1 : 1));
  const counts: Record<CrucibleSeverity, number> = { critical: 0, high: 0, medium: 0, low: 0 };
  for (const f of findings) counts[f.severity]++;
  const excused: Readonly<Partial<Record<string, string>>> = notApplicable;
  const notRun = CRUCIBLE_FAMILIES.filter((f) => probes[f] === 0 && excused[f] === undefined);
  return {
    schema: SECURITY_CRUCIBLE_SCHEMA, target: base.origin,
    verdict: findings.length > 0 ? 'fail' : notRun.length > 0 ? 'incomplete' : 'pass', counts, probes, notRun, notApplicable, findings,
  };
}
