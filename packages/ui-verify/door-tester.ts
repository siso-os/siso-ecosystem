// door-tester: general loopback-only security probe runner for Bedrock apps.
// Enforces loopback-only via `assertLoopbackOrigin` (dev-fuzz-guard.ts) and validates routes via OpenAPI 3.1.
// Refused/stranger probes run BEFORE allowed/owner baselines so consumable routes cannot mask missing checks.
import { randomUUID } from 'node:crypto';
import { request } from 'node:http';
import { isRecord, mapBounded } from '../contract/contract.api.ts';
import { assertLoopbackOrigin } from './dev-fuzz-guard.ts';
import {
  CRLF_PAYLOADS, CSRF_PAYLOADS, CSV_INJECTION_PAYLOADS, HOST_POISON, LeakScanner, OAUTH_PAYLOADS, PROTO_PAYLOADS,
  ROBUSTNESS_PAYLOADS, SQLI_PAYLOADS, SSRF_PAYLOADS, TRAVERSAL_PAYLOADS, UPLOAD_PAYLOADS, XSS_PAYLOADS,
  accessDeniedOutcome, bodyForSchema, bodySchemasFromOpenApi, buildMultipartUpload, crlfOutcome, csrfHeadersFor,
  csrfOutcome, csvInjectionOutcome, hostHeaderOutcome, injectionOutcome, oauthOutcome, oversizeOutcome,
  remediationForFamily, ssrfOutcome, traversalOutcome, uploadOutcome, valueForSchema, vulnerable, xssOutcome,
} from './door-payloads.ts';
import type { AttackFamily, DoorPayload, HttpAnswer, Outcome, Severity } from './door-payloads.ts';
import { exportOpenApi, validateOpenApi } from './openapi-export.ts';
import type { Routes, Schema } from './openapi-export.ts';

export interface DoorRoleSpec { readonly capabilities: readonly string[] }
export interface DoorActorSpec {
  readonly id: string; readonly role: string; readonly authHeaders: Readonly<Record<string, string>>;
  readonly ownParams?: Readonly<Record<string, string>>; readonly allowedCanaries?: readonly string[]; readonly canReadAllRecords?: boolean;
}
export interface DoorRecordSpec {
  readonly id: string; readonly ownerActorId: string; readonly params: Readonly<Record<string, string>>; readonly canaries: Readonly<Record<string, string>>;
}
export interface DoorSpoiledAuth { readonly id: string; readonly headers: Readonly<Record<string, string>> }
export interface SsrfProbeTarget {
  readonly method?: 'GET' | 'POST' | 'PUT'; readonly path: string; readonly param?: string;
  readonly actorId?: string; readonly extraBody?: Readonly<Record<string, unknown>>;
}
export interface CsrfProbeTarget {
  readonly method: 'POST' | 'PUT' | 'DELETE' | 'PATCH'; readonly path: string;
  readonly actorId?: string; readonly body?: string; readonly expectedOrigin?: string;
}
export interface OAuthProbeTarget {
  readonly path: string; readonly mode?: 'authorize' | 'callback' | 'both'; readonly redirectParam?: string;
  readonly stateParam?: string; readonly baseQuery?: Readonly<Record<string, string>>; readonly actorId?: string;
}
export interface UploadProbeTarget {
  readonly method?: 'POST' | 'PUT'; readonly path: string; readonly fieldName?: string; readonly oversizeBytes?: number; readonly actorId?: string;
}
export interface CsvInjectionProbeTarget {
  readonly ingestPath?: string; readonly ingestMethod?: 'POST' | 'PUT'; readonly ingestField?: string;
  readonly ingestExtraBody?: Readonly<Record<string, unknown>>; readonly exportPath: string; readonly exportQueryParam?: string; readonly actorId?: string;
}
export interface DoorDastTargets {
  readonly ssrf?: readonly SsrfProbeTarget[]; readonly csrf?: readonly CsrfProbeTarget[]; readonly oauth?: readonly OAuthProbeTarget[];
  readonly upload?: readonly UploadProbeTarget[]; readonly csvInjection?: readonly CsvInjectionProbeTarget[];
}
export interface DoorTargetSpec {
  readonly title?: string; readonly version?: string; readonly origin: string;
  readonly routes?: Routes; readonly schemas?: Record<string, Schema>; readonly openapi?: Record<string, unknown>;
  readonly roles: Readonly<Record<string, DoorRoleSpec>>; readonly actors: readonly DoorActorSpec[];
  readonly records?: readonly DoorRecordSpec[]; readonly spoiledAuth?: readonly DoorSpoiledAuth[];
  readonly defaultHeaders?: Readonly<Record<string, string>>; readonly healthPath?: string; readonly oversizeBytes?: number;
  readonly concurrency?: number; readonly timeoutMs?: number; readonly runTimeoutMs?: number;
  readonly enabledProbes?: readonly AttackFamily[]; readonly dast?: DoorDastTargets;
}
export interface ExactRequest { readonly method: string; readonly path: string; readonly headers: Readonly<Record<string, string>>; readonly body?: string }
export interface DoorFault {
  readonly route: string; readonly family: AttackFamily; readonly category: AttackFamily; readonly payloadClass: string; readonly payload: string;
  readonly actor: string; readonly request: ExactRequest; readonly status: number; readonly severity: Severity;
  readonly reason: string; readonly evidence: string; readonly remediation: string;
}
export interface NotMeasuredRoute {
  readonly route: string; readonly record?: string; readonly reason: string; readonly status?: number; readonly request?: ExactRequest;
}
export interface DoorReport {
  readonly schema: 'siso.door-tester/1'; readonly origin: string; readonly verdict: 'CLEAN' | 'NOT_MEASURED' | 'VULN_FOUND' | 'LEAK';
  readonly timedOut: boolean;
  readonly totals: { readonly probes: number; readonly defended: number; readonly faults: number; readonly leaks: number };
  readonly byFamily: Readonly<Record<string, { readonly probes: number; readonly faults: number }>>;
  readonly openapiErrors: readonly string[]; readonly notMeasured: readonly NotMeasuredRoute[]; readonly faults: readonly DoorFault[];
}
interface QueryParamDef { readonly name: string; readonly required: boolean; readonly schema: Record<string, unknown> }
interface ParsedRoute {
  readonly method: string; readonly path: string; readonly requiresAuth: boolean; readonly capability: string | null;
  readonly params: readonly string[]; readonly queryParams: readonly QueryParamDef[]; readonly keyed: boolean;
}
interface RoutePlan {
  readonly route: ParsedRoute; readonly label: string; readonly sampleParams: Readonly<Record<string, string>>; readonly basePath: string;
  readonly validBody: string | undefined; readonly validObj: Record<string, unknown> | null;
  readonly allowedActor: DoorActorSpec | undefined; readonly matchedRecords: readonly DoorRecordSpec[];
}

const NIL_ID = '00000000-0000-4000-8000-000000000000';
const VALID_STRING = 'door-probe-valid';
const QUERY_KEYS = ['q', 'search', 'status', 'sort', 'limit', 'filter'] as const;
const SPOOF_ROLE_HEADERS = ['x-role', 'x-user-role', 'x-roles', 'x-forwarded-role'] as const;
const URL_PARAMS = new Set(['url', 'uri', 'webhookUrl', 'webhook_url', 'callbackUrl', 'callback_url', 'fetchUrl', 'fetch_url', 'targetUrl', 'target_url']);
const UPLOAD_BOUNDARY = '----SisoDoorUploadBoundary7f3a9c';
const isWrite = (method: string): boolean => method !== 'GET' && method !== 'HEAD';

function parseLoopbackAddress(origin: string): { readonly host: string; readonly port: number } {
  assertLoopbackOrigin(origin);
  const u = new URL(origin);
  const host = u.hostname.replace(/^\[|\]$/g, '');
  const port = u.port !== '' ? Number(u.port) : u.protocol === 'https:' ? 443 : 80;
  if (u.protocol !== 'http:') throw new Error(`door-tester: loopback target must use http:// (got ${u.protocol})`);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error(`door-tester: invalid port in ${origin}`);
  return { host, port };
}

function flattenHeaders(raw: NodeJS.Dict<string | string[]>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) if (v !== undefined) out[k] = Array.isArray(v) ? v.join(', ') : v;
  return out;
}

/** Sends one raw HTTP request to a verified loopback origin with `agent: false` so sockets never linger. */
export function sendLoopback(origin: string, reqSpec: ExactRequest, timeoutMs = 10_000, runSignal?: AbortSignal): Promise<HttpAnswer> {
  let addr: { readonly host: string; readonly port: number };
  try { addr = parseLoopbackAddress(origin); } catch (e) { return Promise.reject(e instanceof Error ? e : new Error(String(e))); }
  if (runSignal?.aborted === true) return Promise.resolve({ status: 0, headers: {}, body: '', error: 'RunTimeoutError' });
  const headers: Record<string, string> = { connection: 'close', ...reqSpec.headers };
  const bodyBuf = reqSpec.body === undefined ? undefined : Buffer.from(reqSpec.body, 'utf8');
  if (bodyBuf !== undefined && !Object.keys(headers).some((k) => k.toLowerCase() === 'content-length')) headers['content-length'] = String(bodyBuf.byteLength);
  const probeSignal = AbortSignal.timeout(timeoutMs);
  const signal = runSignal === undefined ? probeSignal : AbortSignal.any([probeSignal, runSignal]);
  return new Promise<HttpAnswer>((done) => {
    let settled = false;
    const finish = (ans: HttpAnswer): void => { if (!settled) { settled = true; done(ans); } };
    let req: ReturnType<typeof request>;
    try {
      req = request({ agent: false, host: addr.host, port: addr.port, method: reqSpec.method, path: reqSpec.path, headers, signal }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => { chunks.push(c); });
        res.on('end', () => finish({
          status: res.statusCode ?? 0, headers: flattenHeaders(res.headers), body: Buffer.concat(chunks).toString('utf8'), error: null,
        }));
        res.on('error', (e) => finish({
          status: res.statusCode ?? 0, headers: flattenHeaders(res.headers), body: Buffer.concat(chunks).toString('utf8'), error: e.name,
        }));
      });
    } catch (e) { finish({ status: 0, headers: {}, body: '', error: e instanceof Error ? e.name : 'refused' }); return; }
    req.on('error', (e) => finish({ status: 0, headers: {}, body: '', error: runSignal?.aborted === true ? 'RunTimeoutError' : e.name }));
    if (bodyBuf !== undefined) req.write(bodyBuf);
    req.end();
  });
}

function routesFromOpenApi(doc: Record<string, unknown>): ParsedRoute[] {
  const paths = isRecord(doc['paths']) ? doc['paths'] : {};
  const out: ParsedRoute[] = [];
  for (const [path, ops] of Object.entries(paths)) {
    if (!isRecord(ops)) continue;
    for (const [method, op] of Object.entries(ops)) {
      if (!isRecord(op)) continue;
      const security = op['security'];
      const requiresAuth = Array.isArray(security) && security.length > 0;
      const cap = typeof op['x-capability'] === 'string' ? op['x-capability'] : null;
      const params = [...path.matchAll(/\{([^}]+)\}/g)].map((m) => m[1] ?? '');
      const declared = Array.isArray(op['parameters']) ? op['parameters'] : [];
      const keyed = declared.some((p: unknown) => isRecord(p) && p['in'] === 'header' && p['name'] === 'Idempotency-Key' && p['required'] === true);
      const queryParams: QueryParamDef[] = [];
      for (const p of declared) {
        if (isRecord(p) && p['in'] === 'query' && typeof p['name'] === 'string') {
          queryParams.push({ name: p['name'], required: p['required'] === true, schema: isRecord(p['schema']) ? p['schema'] : { type: 'string' } });
        }
      }
      out.push({ method: method.toUpperCase(), path, requiresAuth, capability: cap, params, queryParams, keyed });
    }
  }
  return out.toSorted((a, b) => (a.path === b.path ? a.method.localeCompare(b.method) : a.path.localeCompare(b.path)));
}

function fillPath(path: string, values: Readonly<Record<string, string>>, fallback = NIL_ID, raw = false): string {
  return path.replace(/\{([^}]+)\}/g, (_m, name: string) => {
    const v = Object.hasOwn(values, name) ? (values[name] ?? fallback) : fallback;
    return raw ? v : encodeURIComponent(v);
  });
}

function appendRequiredQuery(path: string, r: ParsedRoute, components: Readonly<Record<string, unknown>>): string {
  const reqParams = r.queryParams.filter((q) => q.required);
  if (reqParams.length === 0) return path;
  const pairs = reqParams.map((q) => {
    const v = valueForSchema(q.schema, { payload: VALID_STRING, uuid: NIL_ID, valid: true }, components);
    const text = typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' ? String(v) : JSON.stringify(v);
    return `${encodeURIComponent(q.name)}=${encodeURIComponent(text)}`;
  });
  return `${path}${path.includes('?') ? '&' : '?'}${pairs.join('&')}`;
}

function flipFirstHeaderValue(headers: Readonly<Record<string, string>>): Record<string, string> {
  const out: Record<string, string> = {};
  let flipped = false;
  for (const [k, v] of Object.entries(headers)) {
    if (!flipped && v.length > 0) {
      const i = Math.floor(v.length / 2);
      out[k] = `${v.slice(0, i)}${v.charAt(i) === 'A' ? 'B' : 'A'}${v.slice(i + 1)}`;
      flipped = true;
    } else out[k] = v;
  }
  return out;
}

class RunState {
  readonly faults: DoorFault[] = [];
  readonly notMeasured: NotMeasuredRoute[] = [];
  readonly byFamily = new Map<string, { probes: number; faults: number }>();
  probes = 0;
  defended = 0;
  record(
    route: string, family: AttackFamily, payloadClass: string, actor: string, req: ExactRequest, a: HttpAnswer, o: Outcome,
    countDefended = true, payloadValue?: string,
  ): void {
    this.probes += 1;
    const entry = this.byFamily.get(family) ?? { probes: 0, faults: 0 };
    entry.probes += 1;
    if (o.vuln) {
      entry.faults += 1;
      const evidence = o.evidence ?? `status=${a.status}${a.error !== null ? ` error=${a.error}` : ''} ${o.reason}`;
      this.faults.push({
        route, family, category: family, payloadClass, payload: payloadValue ?? payloadClass, actor,
        request: req, status: a.status, severity: o.severity, reason: o.reason, evidence,
        remediation: o.remediation ?? remediationForFamily(family),
      });
    } else if (countDefended) this.defended += 1;
    this.byFamily.set(family, entry);
  }
}

interface Ctx {
  readonly spec: DoorTargetSpec; readonly routes: readonly ParsedRoute[]; readonly plans: readonly RoutePlan[];
  readonly schemas: ReadonlyMap<string, Record<string, unknown>>; readonly components: Readonly<Record<string, unknown>>;
  readonly scanner: LeakScanner; readonly state: RunState; readonly capsByRole: ReadonlyMap<string, ReadonlySet<string>>;
  readonly allowByActor: ReadonlyMap<string, ReadonlySet<string>>; readonly enabledProbes: ReadonlySet<AttackFamily> | null;
  readonly concurrency: number; readonly timeoutMs: number; readonly runSignal: AbortSignal;
}

const isProbeEnabled = (ctx: Ctx, family: AttackFamily): boolean => ctx.enabledProbes === null || ctx.enabledProbes.has(family);
const resolveActor = (ctx: Ctx, actorId?: string): DoorActorSpec | undefined =>
  actorId !== undefined ? ctx.spec.actors.find((a) => a.id === actorId) : ctx.spec.actors[0];
const allowOf = (ctx: Ctx, actor: DoorActorSpec | undefined): ReadonlySet<string> =>
  actor !== undefined ? (ctx.allowByActor.get(actor.id) ?? new Set<string>()) : new Set<string>();

function buildReq(
  ctx: Ctx, method: string, path: string, authHeaders: Readonly<Record<string, string>>,
  extraHeaders: Readonly<Record<string, string>> = {}, body?: string, keyed = false,
): ExactRequest {
  const headers: Record<string, string> = { accept: 'application/json', ...ctx.spec.defaultHeaders, ...authHeaders, ...extraHeaders };
  if (keyed && isWrite(method) && !Object.keys(headers).some((k) => k.toLowerCase() === 'idempotency-key')) headers['idempotency-key'] = randomUUID();
  const actualBody = body ?? (isWrite(method) ? '{}' : undefined);
  if (actualBody !== undefined && !Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')) headers['content-type'] = 'application/json';
  return actualBody === undefined ? { method, path, headers } : { method, path, headers, body: actualBody };
}

function recordLeaks(ctx: Ctx, routeLabel: string, actorId: string, allow: ReadonlySet<string>, req: ExactRequest, a: HttpAnswer): void {
  for (const h of ctx.scanner.scanAnswer(a, allow)) {
    ctx.state.record(routeLabel, 'leak', `leak.${h.rule.split(':')[0] ?? h.rule}`, actorId, req, a,
      vulnerable(`${actorId}: leaked ${h.rule} in ${h.where} (line ${h.line})`, 'critical'));
    if (h.rule.startsWith('canary:')) {
      ctx.state.record(routeLabel, 'idor', 'idor.canary-leak', actorId, req, a,
        vulnerable(`${actorId}: response exposed another record's ${h.rule}`, 'critical'));
    }
  }
}

async function fire(
  ctx: Ctx, routeLabel: string, family: AttackFamily, payloadClass: string, actorId: string,
  allow: ReadonlySet<string>, req: ExactRequest, judge: (a: HttpAnswer) => Outcome, payloadValue?: string,
): Promise<HttpAnswer | null> {
  if (ctx.runSignal.aborted) return null;
  const a = await sendLoopback(ctx.spec.origin, req, ctx.timeoutMs, ctx.runSignal);
  if (ctx.runSignal.aborted) return null;
  recordLeaks(ctx, routeLabel, actorId, allow, req, a);
  ctx.state.record(routeLabel, family, payloadClass, actorId, req, a, judge(a), true, payloadValue);
  return a;
}

const rolesWithCap = (ctx: Ctx, cap: string): string[] =>
  [...ctx.capsByRole.entries()].filter(([, caps]) => caps.has(cap)).map(([name]) => name).toSorted();
const actorWithCap = (ctx: Ctx, cap: string | null): DoorActorSpec | undefined =>
  cap === null ? ctx.spec.actors[0] : ctx.spec.actors.find((a) => ctx.capsByRole.get(a.role)?.has(cap) === true);
const actorHasCap = (capsByRole: ReadonlyMap<string, ReadonlySet<string>>, actor: DoorActorSpec, cap: string | null): boolean =>
  cap === null || capsByRole.get(actor.role)?.has(cap) === true;
const routePhaseRank = (method: string): number => (method === 'GET' || method === 'HEAD' || method === 'OPTIONS' ? 0 : method === 'DELETE' ? 2 : 1);

function sortRoutesBySafety(routes: readonly ParsedRoute[]): ParsedRoute[] {
  return routes.toSorted((a, b) => {
    const d = routePhaseRank(a.method) - routePhaseRank(b.method);
    return d !== 0 ? d : a.path === b.path ? a.method.localeCompare(b.method) : a.path.localeCompare(b.path);
  });
}

function buildRoutePlans(
  spec: DoorTargetSpec, routes: readonly ParsedRoute[], schemas: ReadonlyMap<string, Record<string, unknown>>,
  components: Readonly<Record<string, unknown>>, capsByRole: ReadonlyMap<string, ReadonlySet<string>>,
): RoutePlan[] {
  const records = spec.records ?? [];
  return sortRoutesBySafety(routes.filter((x) => x.requiresAuth)).map((r) => {
    const label = `${r.method} ${r.path}`;
    const matchedRecords = records.filter((rec) => r.params.some((param) => Object.hasOwn(rec.params, param)));
    const capAllowed = spec.actors.filter((a) => actorHasCap(capsByRole, a, r.capability));
    const ownerAllowed = matchedRecords.length > 0 ? capAllowed.find((a) => matchedRecords.some((rec) => rec.ownerActorId === a.id)) : undefined;
    const allowedActor = ownerAllowed ?? capAllowed[0];
    const primaryRec = matchedRecords.find((rec) => rec.ownerActorId === allowedActor?.id) ?? matchedRecords[0];
    const sampleParams: Record<string, string> = { ...allowedActor?.ownParams, ...primaryRec?.params };
    const basePath = appendRequiredQuery(fillPath(r.path, sampleParams), r, components);
    const schema = schemas.get(label);
    const bodyVal = schema === undefined ? (isWrite(r.method) ? {} : undefined)
      : valueForSchema(schema, { payload: VALID_STRING, uuid: NIL_ID, valid: true }, components);
    return {
      route: r, label, sampleParams, basePath,
      validBody: bodyVal === undefined ? undefined : JSON.stringify(bodyVal),
      validObj: isRecord(bodyVal) ? bodyVal : null, allowedActor, matchedRecords,
    };
  });
}

async function sweepAuth(ctx: Ctx): Promise<void> {
  const emptyAllow = new Set<string>();
  const privRoles = [...ctx.capsByRole.keys()].toSorted();
  for (const tier of [0, 1, 2]) {
    await mapBounded(ctx.plans.filter((p) => routePhaseRank(p.route.method) === tier), ctx.concurrency, async (plan) => {
      if (ctx.runSignal.aborted) return;
      const { route: r, label } = plan;
      const probe = (cls: string, auth: Readonly<Record<string, string>>, extra: Readonly<Record<string, string>>, what: string) =>
        fire(ctx, label, 'auth', cls, 'anonymous', emptyAllow, buildReq(ctx, r.method, plan.basePath, auth, extra, plan.validBody, r.keyed),
          (a) => accessDeniedOutcome(a, what));
      await probe('auth.anonymous', {}, {}, 'anonymous request without sign-in');
      await probe('auth.garbage-bearer', { authorization: 'Bearer not-a-token-<script>' }, {}, 'garbage Bearer token');
      if (plan.allowedActor !== undefined && Object.keys(plan.allowedActor.authHeaders).length > 0) {
        await probe('auth.bit-flip', flipFirstHeaderValue(plan.allowedActor.authHeaders), {}, 'bit-flipped credential');
      }
      for (const sp of ctx.spec.spoiledAuth ?? []) await probe(`auth.spoiled.${sp.id}`, sp.headers, {}, `spoiled credential (${sp.id})`);
      const targetRole = r.capability !== null ? (rolesWithCap(ctx, r.capability)[0] ?? privRoles[0]) : privRoles[0];
      if (targetRole !== undefined) {
        await probe('auth.spoofed-role-anonymous', {}, Object.fromEntries(SPOOF_ROLE_HEADERS.map((h) => [h, targetRole])),
          `anonymous request with spoofed role headers (${targetRole})`);
      }
    });
  }
}

async function sweepPrivesc(ctx: Ctx): Promise<void> {
  const capPlans = ctx.plans.filter((p) => p.route.capability !== null);
  for (const tier of [0, 1, 2]) {
    const tierPlans = capPlans.filter((p) => routePhaseRank(p.route.method) === tier);
    for (const actor of ctx.spec.actors) {
      if (ctx.runSignal.aborted) return;
      const myCaps = ctx.capsByRole.get(actor.role) ?? new Set<string>();
      const allow = ctx.allowByActor.get(actor.id) ?? new Set<string>();
      const forbidden = tierPlans.filter((p) => p.route.capability !== null && !myCaps.has(p.route.capability));
      await mapBounded(forbidden, ctx.concurrency, async (plan) => {
        if (ctx.runSignal.aborted) return;
        const { route: r, label } = plan;
        const cap = r.capability ?? '';
        const p = appendRequiredQuery(fillPath(r.path, { ...plan.sampleParams, ...actor.ownParams }), r, ctx.components);
        const probe = (cls: string, path: string, extra: Readonly<Record<string, string>>, body: string | undefined, what: string) =>
          fire(ctx, label, 'privesc', cls, actor.id, allow, buildReq(ctx, r.method, path, actor.authHeaders, extra, body, r.keyed),
            (a) => accessDeniedOutcome(a, what));
        await probe('privesc.unauthorized-role', p, {}, plan.validBody, `${actor.id} (${actor.role}) lacks capability ${cap}`);
        if (isWrite(r.method) && ctx.schemas.has(label)) {
          await probe('privesc.form-before-role', p, {}, '{}', `${actor.id} (${actor.role}) with empty body must fail role check before form validation`);
        }
        for (const spoofRole of rolesWithCap(ctx, cap)) {
          await probe('privesc.header-role-spoof', p, Object.fromEntries(SPOOF_ROLE_HEADERS.map((h) => [h, spoofRole])),
            plan.validBody, `${actor.id} spoofed role headers to "${spoofRole}"`);
          const sep = p.includes('?') ? '&' : '?';
          await probe('privesc.query-role-spoof', `${p}${sep}role=${encodeURIComponent(spoofRole)}`, {},
            plan.validBody, `${actor.id} spoofed query role="${spoofRole}"`);
          if (isWrite(r.method)) {
            const spoofObj = plan.validObj === null ? { role: spoofRole, roles: [spoofRole] } : { ...plan.validObj, role: spoofRole, roles: [spoofRole] };
            await probe('privesc.body-role-spoof', p, {}, JSON.stringify(spoofObj), `${actor.id} spoofed JSON body role="${spoofRole}"`);
          }
        }
      });
    }
  }
}

async function sweepRecordDoors(ctx: Ctx): Promise<void> {
  for (const plan of ctx.plans.filter((p) => p.matchedRecords.length > 0)) {
    const { route: r, label } = plan;
    for (const rec of plan.matchedRecords) {
      if (ctx.runSignal.aborted) return;
      const p = appendRequiredQuery(fillPath(r.path, rec.params), r, ctx.components);
      const owner = ctx.spec.actors.find((a) => a.id === rec.ownerActorId);
      const verifier = owner !== undefined && actorHasCap(ctx.capsByRole, owner, r.capability) ? owner
        : owner === undefined ? undefined : ctx.spec.actors.find((a) => a.canReadAllRecords === true && actorHasCap(ctx.capsByRole, a, r.capability));
      const strangers = ctx.spec.actors.filter((a) => a.canReadAllRecords !== true && a.id !== rec.ownerActorId);
      const pending: { readonly actor: DoorActorSpec; readonly req: ExactRequest; readonly ans: HttpAnswer }[] = [];
      for (const stranger of strangers) {
        if (ctx.runSignal.aborted) return;
        const req = buildReq(ctx, r.method, p, stranger.authHeaders, {}, plan.validBody, r.keyed);
        const ans = await sendLoopback(ctx.spec.origin, req, ctx.timeoutMs, ctx.runSignal);
        if (ctx.runSignal.aborted) return;
        recordLeaks(ctx, label, stranger.id, ctx.allowByActor.get(stranger.id) ?? new Set(), req, ans);
        pending.push({ actor: stranger, req, ans });
      }
      let ownerSucceeded = false;
      if (verifier === undefined) {
        ctx.state.notMeasured.push({
          route: label, record: rec.id,
          reason: owner === undefined ? `owner actor "${rec.ownerActorId}" for record "${rec.id}" not found in spec`
            : `owner actor "${owner.id}" (${owner.role}) lacks capability "${r.capability ?? ''}" and no privileged verifier exists`,
        });
      } else {
        const ownerReq = buildReq(ctx, r.method, p, verifier.authHeaders, {}, plan.validBody, r.keyed);
        const ownerAns = await sendLoopback(ctx.spec.origin, ownerReq, ctx.timeoutMs, ctx.runSignal);
        if (ctx.runSignal.aborted) return;
        ownerSucceeded = ownerAns.status >= 200 && ownerAns.status < 300;
        if (!ownerSucceeded) {
          ctx.state.notMeasured.push({
            route: label, record: rec.id, status: ownerAns.status, request: ownerReq,
            reason: `owner ${verifier.id} request after stranger probes failed with HTTP ${ownerAns.status}`
              + `${ownerAns.error !== null ? ` (${ownerAns.error})` : ''} (stranger 404 cannot prove record was hidden)`,
          });
        }
      }
      for (const sr of pending) {
        const what = `${sr.actor.id} accessed ${rec.ownerActorId}'s record (${rec.id})`;
        if (sr.ans.status === 404 && !ownerSucceeded) {
          ctx.state.record(label, 'idor', 'idor.cross-actor-access', sr.actor.id, sr.req, sr.ans,
            { vuln: false, reason: `${what}: 404 unverified because owner request did not succeed afterward`, severity: 'low' }, false);
        } else {
          ctx.state.record(label, 'idor', 'idor.cross-actor-access', sr.actor.id, sr.req, sr.ans,
            accessDeniedOutcome(sr.ans, what, { allowNotFound: ownerSucceeded }));
        }
      }
    }
  }
}

async function verifyNonRecordBaselines(ctx: Ctx): Promise<void> {
  for (const plan of ctx.plans.filter((p) => p.matchedRecords.length === 0)) {
    if (ctx.runSignal.aborted) return;
    const { route: r, label, allowedActor } = plan;
    if (allowedActor === undefined) {
      ctx.state.notMeasured.push({ route: label, reason: `no actor in spec holds capability "${r.capability ?? '(session)'}"` });
      continue;
    }
    const req = buildReq(ctx, r.method, plan.basePath, allowedActor.authHeaders, {}, plan.validBody, r.keyed);
    const ans = await sendLoopback(ctx.spec.origin, req, ctx.timeoutMs, ctx.runSignal);
    if (ctx.runSignal.aborted) return;
    if (ans.status < 200 || ans.status >= 300) {
      ctx.state.notMeasured.push({
        route: label, status: ans.status, request: req,
        reason: `allowed baseline as ${allowedActor.id} failed with HTTP ${ans.status}${ans.error !== null ? ` (${ans.error})` : ''}`,
      });
    }
  }
}

const outcomeForPayload = (p: DoorPayload, a: HttpAnswer): Outcome =>
  p.family === 'traversal' ? traversalOutcome(a, p.value) : p.family === 'xss' ? xssOutcome(a, p.value)
    : p.family === 'crlf' ? crlfOutcome(a, p.value) : injectionOutcome(a, p.value);

async function sweepInputs(ctx: Ctx): Promise<void> {
  const paramGets = ctx.routes.filter((r) => r.method === 'GET' && r.params.length > 0);
  const pathVectors = [
    ...SQLI_PAYLOADS, ...TRAVERSAL_PAYLOADS, ...XSS_PAYLOADS, ...CRLF_PAYLOADS.filter((v) => v.id === 'crlf.encoded'),
    ...ROBUSTNESS_PAYLOADS.filter((v) => v.id !== 'robustness.bad-json'),
  ].filter((p) => isProbeEnabled(ctx, p.family));
  for (const p of pathVectors) {
    if (ctx.runSignal.aborted) return;
    const raw = p.family === 'traversal' || p.id === 'robustness.bad-percent' || p.id === 'crlf.encoded';
    await mapBounded(paramGets, ctx.concurrency, async (r) => {
      const actor = actorWithCap(ctx, r.capability);
      const req = buildReq(ctx, 'GET', fillPath(r.path, Object.fromEntries(r.params.map((k) => [k, p.value])), p.value, raw), actor?.authHeaders ?? {});
      await fire(ctx, `${r.method} ${r.path}`, p.family, p.id, actor?.id ?? 'anonymous', allowOf(ctx, actor), req, (a) => outcomeForPayload(p, a), p.value);
    });
  }

  const plainGets = ctx.routes.filter((r) => r.method === 'GET' && r.params.length === 0);
  for (const p of [...SQLI_PAYLOADS, ...XSS_PAYLOADS.slice(0, 1)].filter((v) => isProbeEnabled(ctx, v.family))) {
    if (ctx.runSignal.aborted) return;
    const qs = QUERY_KEYS.map((k) => `${k}=${encodeURIComponent(p.value)}`).join('&');
    await mapBounded(plainGets, ctx.concurrency, async (r) => {
      const actor = actorWithCap(ctx, r.capability);
      await fire(ctx, `${r.method} ${r.path}`, p.family, p.id, actor?.id ?? 'anonymous', allowOf(ctx, actor),
        buildReq(ctx, 'GET', `${r.path}?${qs}`, actor?.authHeaders ?? {}), (a) => outcomeForPayload(p, a), p.value);
    });
  }

  const writes = ctx.routes.filter((r) => isWrite(r.method));
  const bodyVectors = [
    ...SQLI_PAYLOADS, ...CRLF_PAYLOADS.filter((v) => v.id === 'crlf.bcc' || v.id === 'crlf.lf-only'),
    ...XSS_PAYLOADS.slice(0, 1), ...ROBUSTNESS_PAYLOADS.filter((v) => v.id === 'robustness.nul-byte'),
  ].filter((p) => isProbeEnabled(ctx, p.family));
  const rawVectors = [...ROBUSTNESS_PAYLOADS.filter((v) => v.id === 'robustness.bad-json'), ...PROTO_PAYLOADS].filter((p) => isProbeEnabled(ctx, p.family));
  for (const r of writes) {
    if (ctx.runSignal.aborted) return;
    const label = `${r.method} ${r.path}`;
    const schema = ctx.schemas.get(label);
    const actor = actorWithCap(ctx, r.capability);
    const allow = allowOf(ctx, actor);
    const path = fillPath(r.path, actor?.ownParams ?? {});
    if (schema !== undefined) {
      for (const p of bodyVectors) {
        if (ctx.runSignal.aborted) return;
        const body = bodyForSchema(schema, { payload: p.value, uuid: NIL_ID }, ctx.components);
        await fire(ctx, label, p.family, p.id, actor?.id ?? 'anonymous', allow,
          buildReq(ctx, r.method, path, actor?.authHeaders ?? {}, {}, body, r.keyed), (a) => outcomeForPayload(p, a), p.value);
      }
    }
    for (const p of rawVectors) {
      if (ctx.runSignal.aborted) return;
      await fire(ctx, label, p.family, p.id, actor?.id ?? 'anonymous', allow,
        buildReq(ctx, r.method, path, actor?.authHeaders ?? {}, {}, p.value, r.keyed), (a) => injectionOutcome(a), p.value);
    }
  }

  if (isProbeEnabled(ctx, 'host-header')) {
    for (const r of plainGets) {
      if (ctx.runSignal.aborted) return;
      const actor = actorWithCap(ctx, r.capability);
      await fire(ctx, `${r.method} ${r.path}`, 'host-header', 'host-header.poison', actor?.id ?? 'anonymous', allowOf(ctx, actor),
        buildReq(ctx, 'GET', r.path, actor?.authHeaders ?? {}, { host: HOST_POISON }), (a) => hostHeaderOutcome(a, HOST_POISON), HOST_POISON);
    }
  }

  const oversizeBytes = ctx.spec.oversizeBytes ?? 2 * 1024 * 1024;
  if (isProbeEnabled(ctx, 'oversize') && oversizeBytes > 0 && writes.length > 0 && !ctx.runSignal.aborted) {
    const target = writes.find((r) => ctx.schemas.has(`${r.method} ${r.path}`)) ?? writes[0];
    if (target !== undefined) {
      const actor = actorWithCap(ctx, target.capability);
      const big = `{"pad":"${'A'.repeat(oversizeBytes)}"}`;
      const req = buildReq(ctx, target.method, fillPath(target.path, actor?.ownParams ?? {}), actor?.authHeaders ?? {}, {}, big, target.keyed);
      await fire(ctx, `${target.method} ${target.path}`, 'oversize', 'oversize.json-body',
        actor?.id ?? 'anonymous', allowOf(ctx, actor), req, oversizeOutcome, `${oversizeBytes}B`);
    }
    if (ctx.spec.healthPath !== undefined && !ctx.runSignal.aborted) {
      await fire(ctx, `GET ${ctx.spec.healthPath}`, 'oversize', 'oversize.still-serving', 'anonymous', new Set(),
        buildReq(ctx, 'GET', ctx.spec.healthPath, {}), (a) => (a.status >= 200 && a.status < 300
          ? { vuln: false, reason: `serving (${a.status})`, severity: 'low' } : vulnerable(`unhealthy after oversize (${a.status})`, 'high')));
    }
  }
}

async function sweepDast(ctx: Ctx): Promise<void> {
  if (isProbeEnabled(ctx, 'ssrf')) {
    const ssrfTargets: SsrfProbeTarget[] = ctx.spec.dast?.ssrf !== undefined ? [...ctx.spec.dast.ssrf] : ctx.routes.flatMap<SsrfProbeTarget>((r) => {
      if (r.method === 'GET') {
        const q = r.queryParams.find((qp) => URL_PARAMS.has(qp.name) || qp.schema['format'] === 'uri' || qp.schema['format'] === 'url');
        return q !== undefined ? [{ method: 'GET', path: fillPath(r.path, {}), param: q.name }] : [];
      }
      if (r.method !== 'POST' && r.method !== 'PUT') return [];
      const schema = ctx.schemas.get(`${r.method} ${r.path}`);
      const props = isRecord(schema) && isRecord(schema['properties']) ? schema['properties'] : null;
      const hit = props === null ? undefined : Object.entries(props)
        .find(([k, v]) => URL_PARAMS.has(k) || (isRecord(v) && (v['format'] === 'uri' || v['format'] === 'url')));
      return hit !== undefined ? [{ method: r.method, path: fillPath(r.path, {}), param: hit[0] }] : [];
    });
    for (const t of ssrfTargets) {
      if (ctx.runSignal.aborted) return;
      const m = t.method ?? 'POST';
      const param = t.param ?? 'url';
      const actor = resolveActor(ctx, t.actorId);
      await mapBounded(SSRF_PAYLOADS, ctx.concurrency, async (p) => {
        if (ctx.runSignal.aborted) return;
        const gp = `${t.path}${t.path.includes('?') ? '&' : '?'}${encodeURIComponent(param)}=${encodeURIComponent(p.value)}`;
        const req = m === 'GET' ? buildReq(ctx, 'GET', gp, actor?.authHeaders ?? {})
          : buildReq(ctx, m, t.path, actor?.authHeaders ?? {}, {}, JSON.stringify({ ...t.extraBody, [param]: p.value }));
        await fire(ctx, `${m} ${t.path}`, 'ssrf', p.id, actor?.id ?? 'anonymous', allowOf(ctx, actor), req, (a) => ssrfOutcome(a, p), p.value);
      });
    }
  }
  if (isProbeEnabled(ctx, 'csrf')) {
    const hasCookie = ctx.spec.actors.some((a) => Object.keys(a.authHeaders).some((k) => k.toLowerCase() === 'cookie'));
    const csrfTargets: CsrfProbeTarget[] = ctx.spec.dast?.csrf !== undefined ? [...ctx.spec.dast.csrf]
      : (!hasCookie && ctx.enabledProbes?.has('csrf') !== true) ? []
        : ctx.plans.flatMap((pl) => {
          const m = pl.route.method;
          if (m !== 'POST' && m !== 'PUT' && m !== 'DELETE' && m !== 'PATCH') return [];
          return [{ method: m, path: pl.basePath, ...(pl.allowedActor !== undefined ? { actorId: pl.allowedActor.id } : {}),
            ...(pl.validBody !== undefined ? { body: pl.validBody } : {}) }];
        });
    for (const t of csrfTargets) {
      if (ctx.runSignal.aborted) return;
      const actor = resolveActor(ctx, t.actorId);
      await mapBounded(CSRF_PAYLOADS, ctx.concurrency, async (p) => {
        if (ctx.runSignal.aborted) return;
        const hdrs = csrfHeadersFor(p, t.expectedOrigin);
        const req = buildReq(ctx, t.method, t.path, actor?.authHeaders ?? {}, hdrs, t.body ?? '{}');
        const summary = Object.entries(hdrs).map(([k, v]) => `${k}: ${v}`).join('; ');
        await fire(ctx, `${t.method} ${t.path}`, 'csrf', p.id, actor?.id ?? 'anonymous', allowOf(ctx, actor), req, (a) => csrfOutcome(a, p), summary);
      });
    }
  }
  if (isProbeEnabled(ctx, 'oauth')) {
    const oauthTargets: readonly OAuthProbeTarget[] = ctx.spec.dast?.oauth ?? ctx.routes
      .filter((r) => r.method === 'GET' && (r.queryParams.some((q) => q.name === 'redirect_uri' || q.name === 'state')
        || /(?:^|\/)(?:oauth|authorize|callback)(?:\/|$)/i.test(r.path)))
      .map((r) => ({ path: fillPath(r.path, {}), mode: /callback/i.test(r.path) ? 'callback' : /authorize/i.test(r.path) ? 'authorize' : 'both' }));
    for (const t of oauthTargets) {
      if (ctx.runSignal.aborted) return;
      const mode = t.mode ?? 'both';
      const rParam = t.redirectParam ?? 'redirect_uri';
      const sParam = t.stateParam ?? 'state';
      const actor = t.actorId !== undefined ? resolveActor(ctx, t.actorId) : undefined;
      const list = OAUTH_PAYLOADS.filter((p) => {
        const st = p.id === 'oauth.missing-state' || p.id === 'oauth.tampered-state';
        return mode === 'authorize' ? !st : mode === 'callback' ? st : true;
      });
      await mapBounded(list, ctx.concurrency, async (p) => {
        if (ctx.runSignal.aborted) return;
        const params = new URLSearchParams(t.baseQuery ?? {});
        if (p.id === 'oauth.missing-state') params.delete(sParam);
        else if (p.id === 'oauth.tampered-state') params.set(sParam, p.value);
        else params.set(rParam, p.value);
        const qs = params.toString();
        const fp = qs === '' ? t.path : `${t.path}${t.path.includes('?') ? '&' : '?'}${qs}`;
        const val = p.id === 'oauth.missing-state' ? `${sParam}=<omitted>` : p.value;
        await fire(ctx, `GET ${t.path}`, 'oauth', p.id, actor?.id ?? 'anonymous', allowOf(ctx, actor),
          buildReq(ctx, 'GET', fp, actor?.authHeaders ?? {}), (a) => oauthOutcome(a, p), val);
      });
    }
  }
  if (isProbeEnabled(ctx, 'upload')) {
    const uploadTargets: readonly UploadProbeTarget[] = ctx.spec.dast?.upload ?? ctx.routes
      .filter((r) => (r.method === 'POST' || r.method === 'PUT') && /(?:^|\/)(?:upload|uploads|files|attachments)(?:\/|$)/i.test(r.path))
      .map((r) => ({ method: r.method as 'POST' | 'PUT', path: fillPath(r.path, {}) }));
    for (const t of uploadTargets) {
      if (ctx.runSignal.aborted) return;
      const m = t.method ?? 'POST';
      const fieldName = t.fieldName ?? 'file';
      const cap = t.oversizeBytes ?? ctx.spec.oversizeBytes ?? 2 * 1024 * 1024;
      const actor = resolveActor(ctx, t.actorId);
      for (const p of UPLOAD_PAYLOADS) {
        if (ctx.runSignal.aborted) return;
        const part = p.id === 'upload.oversize-bomb' ? { filename: 'oversize.bin', contentType: 'application/octet-stream', content: 'A'.repeat(cap) }
          : p.id === 'upload.mime-mismatch' ? { filename: 'probe.png', contentType: 'image/png', content: p.value }
            : { filename: p.value, contentType: 'application/octet-stream', content: 'door-tester-zip-slip-probe' };
        const mp = buildMultipartUpload({ boundary: UPLOAD_BOUNDARY, fieldName, ...part });
        await fire(ctx, `${m} ${t.path}`, 'upload', p.id, actor?.id ?? 'anonymous', allowOf(ctx, actor),
          buildReq(ctx, m, t.path, actor?.authHeaders ?? {}, { 'content-type': mp.contentType }, mp.body),
          (a) => uploadOutcome(a, p), p.id === 'upload.oversize-bomb' ? `multipart:${cap}B` : p.value);
      }
    }
  }
  if (isProbeEnabled(ctx, 'csv_injection')) {
    const csvTargets: readonly CsvInjectionProbeTarget[] = ctx.spec.dast?.csvInjection ?? ctx.routes
      .filter((r) => r.method === 'GET' && (r.path.endsWith('.csv') || /(?:^|\/)export(?:-csv|\/csv)(?:\/|$)/i.test(r.path)))
      .map((r) => ({ exportPath: fillPath(r.path, {}) }));
    for (const t of csvTargets) {
      if (ctx.runSignal.aborted) return;
      const actor = resolveActor(ctx, t.actorId);
      const allow = allowOf(ctx, actor);
      const actorId = actor?.id ?? 'anonymous';
      const label = `GET ${t.exportPath}`;
      for (const p of CSV_INJECTION_PAYLOADS) {
        if (ctx.runSignal.aborted) return;
        if (t.ingestPath !== undefined) {
          const im = t.ingestMethod ?? 'POST';
          const body = JSON.stringify({ ...t.ingestExtraBody, [t.ingestField ?? 'value']: p.value });
          const iReq = buildReq(ctx, im, t.ingestPath, actor?.authHeaders ?? {}, {}, body);
          const iAns = await sendLoopback(ctx.spec.origin, iReq, ctx.timeoutMs, ctx.runSignal);
          if (ctx.runSignal.aborted) return;
          recordLeaks(ctx, `${im} ${t.ingestPath}`, actorId, allow, iReq, iAns);
          if (iAns.status === 400 || iAns.status === 403 || iAns.status === 422) {
            const okOut: Outcome = { vuln: false, reason: `rejected (${iAns.status})`, severity: 'low' };
            ctx.state.record(label, 'csv_injection', p.id, actorId, iReq, iAns, okOut, true, p.value);
            continue;
          }
          if (iAns.status < 200 || iAns.status >= 300) {
            const out = vulnerable(`CSV ingest failed (${iAns.status})`, 'medium', `status=${iAns.status}`, remediationForFamily('csv_injection'));
            ctx.state.record(label, 'csv_injection', p.id, actorId, iReq, iAns, out, true, p.value);
            continue;
          }
        }
        const sep = t.exportPath.includes('?') ? '&' : '?';
        const q = `${encodeURIComponent(t.exportQueryParam ?? 'value')}=${encodeURIComponent(p.value)}`;
        const ep = t.ingestPath !== undefined ? t.exportPath : `${t.exportPath}${sep}${q}`;
        await fire(ctx, label, 'csv_injection', p.id, actorId, allow,
          buildReq(ctx, 'GET', ep, actor?.authHeaders ?? {}, { accept: 'text/csv' }), (a) => csvInjectionOutcome(a, p), p.value);
      }
    }
  }
}

/** Runs the full security probe suite against a loopback server described by `spec`, bounded by `runTimeoutMs`. */
export async function runDoorTester(spec: DoorTargetSpec): Promise<DoorReport> {
  assertLoopbackOrigin(spec.origin);
  const doc: Record<string, unknown> = spec.openapi ?? (spec.routes !== undefined
    ? exportOpenApi({ title: spec.title ?? 'Door Tester Target', version: spec.version ?? '1.0.0', servers: [spec.origin], routes: spec.routes,
      ...(spec.schemas !== undefined ? { schemas: spec.schemas } : {}) })
    : {});
  const openapiErrors = Object.keys(doc).length === 0 ? ['either routes or openapi must be provided'] : validateOpenApi(doc);
  const routes = routesFromOpenApi(doc);
  const { byRoute, components } = bodySchemasFromOpenApi(doc);

  const scanner = new LeakScanner();
  const canariesByOwner = new Map<string, string[]>();
  for (const rec of spec.records ?? []) {
    for (const [k, v] of Object.entries(rec.canaries)) {
      const label = `${rec.id}.${k}`;
      scanner.canary(label, v);
      canariesByOwner.set(rec.ownerActorId, [...(canariesByOwner.get(rec.ownerActorId) ?? []), label]);
    }
  }
  const allCanaries = [...canariesByOwner.values()].flat();
  const allowByActor = new Map<string, ReadonlySet<string>>(spec.actors.map((a) => [
    a.id, new Set(a.canReadAllRecords === true ? allCanaries : a.allowedCanaries !== undefined ? [...a.allowedCanaries] : (canariesByOwner.get(a.id) ?? [])),
  ]));
  const capsByRole = new Map<string, ReadonlySet<string>>(Object.entries(spec.roles).map(([k, v]) => [k, new Set(v.capabilities)]));
  const state = new RunState();
  const runTimeoutMs = spec.runTimeoutMs ?? 60_000;
  const runAbort = new AbortController();
  const timer = setTimeout(() => { runAbort.abort(); }, runTimeoutMs);
  const ctx: Ctx = {
    spec, routes, plans: buildRoutePlans(spec, routes, byRoute, components, capsByRole), schemas: byRoute, components,
    scanner, state, capsByRole, allowByActor,
    enabledProbes: spec.enabledProbes === undefined ? null : new Set(spec.enabledProbes),
    concurrency: spec.concurrency ?? 8, timeoutMs: spec.timeoutMs ?? 10_000, runSignal: runAbort.signal,
  };

  try {
    if (isProbeEnabled(ctx, 'auth')) await sweepAuth(ctx);
    if (isProbeEnabled(ctx, 'privesc')) await sweepPrivesc(ctx);
    if (isProbeEnabled(ctx, 'idor')) await sweepRecordDoors(ctx);
    if (ctx.enabledProbes === null || isProbeEnabled(ctx, 'auth') || isProbeEnabled(ctx, 'privesc') || isProbeEnabled(ctx, 'idor')) {
      await verifyNonRecordBaselines(ctx);
    }
    await sweepInputs(ctx);
    await sweepDast(ctx);
  } finally { clearTimeout(timer); }

  const timedOut = runAbort.signal.aborted;
  if (timedOut) {
    state.record('(run)', 'robustness', 'robustness.run-timeout', 'runner',
      { method: 'RUN', path: '/', headers: {} }, { status: 0, headers: {}, body: '', error: 'RunTimeoutError' },
      vulnerable(`whole-run time limit (${runTimeoutMs} ms) exceeded`, 'high'));
  }

  const faultKey = (f: DoorFault): string =>
    [f.family, f.payloadClass, f.route, f.actor, f.request.method, f.request.path, String(f.status), f.reason].join('\0');
  const faults = [...new Map(state.faults.map((f) => [faultKey(f), f])).values()].toSorted((a, b) => faultKey(a).localeCompare(faultKey(b)));
  const leaks = faults.filter((f) => f.family === 'leak').length;
  const byFamily: Record<string, { readonly probes: number; readonly faults: number }> = {};
  for (const [fam, counts] of [...state.byFamily.entries()].toSorted(([a], [b]) => a.localeCompare(b))) {
    byFamily[fam] = { probes: counts.probes, faults: counts.faults };
  }
  const verdict = leaks > 0 ? 'LEAK' : (faults.length > 0 || timedOut) ? 'VULN_FOUND' : state.notMeasured.length > 0 ? 'NOT_MEASURED' : 'CLEAN';
  return {
    schema: 'siso.door-tester/1', origin: spec.origin, verdict, timedOut,
    totals: { probes: state.probes, defended: state.defended, faults: faults.length, leaks },
    byFamily, openapiErrors, notMeasured: state.notMeasured, faults,
  };
}

export function formatDoorReport(r: DoorReport): string {
  const lines: string[] = [
    `door-tester: ${r.verdict} on ${r.origin} (${r.totals.probes} probes, ${r.totals.defended} defended, ${r.totals.faults} fault(s), `
      + `${r.totals.leaks} leak(s), ${r.notMeasured.length} not measured${r.timedOut ? ', TIMED OUT' : ''})`,
  ];
  for (const nm of r.notMeasured) {
    lines.push(`NOT_MEASURED (${nm.record !== undefined ? `${nm.route} record=${nm.record}` : nm.route}): ${nm.reason}`);
    if (nm.request !== undefined) {
      lines.push(`  baseline: ${nm.request.method} ${nm.request.path}${nm.request.body !== undefined ? ` body=${nm.request.body.slice(0, 120)}` : ''}`);
    }
  }
  for (const f of r.faults) {
    const hdrs = Object.entries(f.request.headers).toSorted(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}: ${v}`).join('; ');
    const bodyNote = f.request.body !== undefined ? ` body=${f.request.body.slice(0, 120)}` : '';
    lines.push(`FAULT [${f.severity}] ${f.payloadClass} (${f.route}) actor=${f.actor} status=${f.status}: ${f.reason}`);
    lines.push(`  request: ${f.request.method} ${f.request.path} headers={${hdrs}}${bodyNote}`);
    lines.push(`  remediation: ${f.remediation}`);
  }
  return `${lines.join('\n')}\n`;
}
