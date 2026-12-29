// door-tester: general loopback-only security probe runner for Bedrock apps.
// Reuses `assertLoopbackOrigin` (dev-fuzz-guard.ts) so requests can NEVER leave loopback, and `exportOpenApi` /
// `validateOpenApi` (openapi-export.ts) so an app describes its routes, roles, capabilities and planted records once.
// Refused/stranger probes always run BEFORE the allowed/owner request on each route and record so consumable routes
// (delete, cancel, pay, close, archive) cannot hide missing checks behind an already-consumed 404/409. A 404 counts
// as "record hidden" ONLY when the owner's same request succeeds (2xx) afterward; otherwise it is NOT_MEASURED.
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

export interface DoorRoleSpec {
  readonly capabilities: readonly string[];
}

export interface DoorActorSpec {
  readonly id: string;
  readonly role: string;
  readonly authHeaders: Readonly<Record<string, string>>;
  readonly ownParams?: Readonly<Record<string, string>>;
  /** Canary labels this actor may see. Defaults to canaries of records owned by this actor. */
  readonly allowedCanaries?: readonly string[];
  /** True only for privileged actors explicitly allowed to read other actors' records. */
  readonly canReadAllRecords?: boolean;
}

export interface DoorRecordSpec {
  readonly id: string;
  readonly ownerActorId: string;
  readonly params: Readonly<Record<string, string>>;
  readonly canaries: Readonly<Record<string, string>>;
}

export interface DoorSpoiledAuth {
  readonly id: string;
  readonly headers: Readonly<Record<string, string>>;
}

export interface SsrfProbeTarget {
  readonly method?: 'GET' | 'POST' | 'PUT';
  readonly path: string;
  readonly param?: string;
  readonly actorId?: string;
  readonly extraBody?: Readonly<Record<string, unknown>>;
}

export interface CsrfProbeTarget {
  readonly method: 'POST' | 'PUT' | 'DELETE' | 'PATCH';
  readonly path: string;
  readonly actorId?: string;
  readonly body?: string;
  readonly expectedOrigin?: string;
}

export interface OAuthProbeTarget {
  readonly path: string;
  readonly mode?: 'authorize' | 'callback' | 'both';
  readonly redirectParam?: string;
  readonly stateParam?: string;
  readonly baseQuery?: Readonly<Record<string, string>>;
  readonly actorId?: string;
}

export interface UploadProbeTarget {
  readonly method?: 'POST' | 'PUT';
  readonly path: string;
  readonly fieldName?: string;
  readonly oversizeBytes?: number;
  readonly actorId?: string;
}

export interface CsvInjectionProbeTarget {
  readonly ingestPath?: string;
  readonly ingestMethod?: 'POST' | 'PUT';
  readonly ingestField?: string;
  readonly ingestExtraBody?: Readonly<Record<string, unknown>>;
  readonly exportPath: string;
  readonly exportQueryParam?: string;
  readonly actorId?: string;
}

export interface DoorDastTargets {
  readonly ssrf?: readonly SsrfProbeTarget[];
  readonly csrf?: readonly CsrfProbeTarget[];
  readonly oauth?: readonly OAuthProbeTarget[];
  readonly upload?: readonly UploadProbeTarget[];
  readonly csvInjection?: readonly CsvInjectionProbeTarget[];
}

export interface DoorTargetSpec {
  readonly title?: string;
  readonly version?: string;
  readonly origin: string;
  readonly routes?: Routes;
  readonly schemas?: Record<string, Schema>;
  readonly openapi?: Record<string, unknown>;
  readonly roles: Readonly<Record<string, DoorRoleSpec>>;
  readonly actors: readonly DoorActorSpec[];
  readonly records?: readonly DoorRecordSpec[];
  readonly spoiledAuth?: readonly DoorSpoiledAuth[];
  readonly defaultHeaders?: Readonly<Record<string, string>>;
  readonly healthPath?: string;
  readonly oversizeBytes?: number;
  readonly concurrency?: number;
  /** Per-probe HTTP timeout in ms (default 10000). */
  readonly timeoutMs?: number;
  /** Whole-run time limit in ms (default 60000); exceeding it aborts immediately and fails the run. */
  readonly runTimeoutMs?: number;
  /** Optional probe family allow-list; defaults to all core probes plus configured/auto-discovered DAST probes. */
  readonly enabledProbes?: readonly AttackFamily[];
  /** Optional explicit DAST probe targets for SSRF, CSRF, OAuth, upload-bomb/zip-slip, and CSV formula injection. */
  readonly dast?: DoorDastTargets;
}

export interface ExactRequest {
  readonly method: string;
  readonly path: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: string;
}

export interface DoorFault {
  readonly route: string;
  readonly family: AttackFamily;
  readonly category: AttackFamily;
  readonly payloadClass: string;
  readonly payload: string;
  readonly actor: string;
  readonly request: ExactRequest;
  readonly status: number;
  readonly severity: Severity;
  readonly reason: string;
  readonly evidence: string;
  readonly remediation: string;
}

export interface NotMeasuredRoute {
  readonly route: string;
  readonly record?: string;
  readonly reason: string;
  readonly status?: number;
  readonly request?: ExactRequest;
}

export interface DoorReport {
  readonly schema: 'siso.door-tester/1';
  readonly origin: string;
  readonly verdict: 'CLEAN' | 'NOT_MEASURED' | 'VULN_FOUND' | 'LEAK';
  readonly timedOut: boolean;
  readonly totals: { readonly probes: number; readonly defended: number; readonly faults: number; readonly leaks: number };
  readonly byFamily: Readonly<Record<string, { readonly probes: number; readonly faults: number }>>;
  readonly openapiErrors: readonly string[];
  readonly notMeasured: readonly NotMeasuredRoute[];
  readonly faults: readonly DoorFault[];
}

interface QueryParamDef {
  readonly name: string;
  readonly required: boolean;
  readonly schema: Record<string, unknown>;
}

interface ParsedRoute {
  readonly method: string;
  readonly path: string;
  readonly requiresAuth: boolean;
  readonly capability: string | null;
  readonly params: readonly string[];
  readonly queryParams: readonly QueryParamDef[];
  readonly keyed: boolean;
}

interface RoutePlan {
  readonly route: ParsedRoute;
  readonly label: string;
  readonly sampleParams: Readonly<Record<string, string>>;
  readonly basePath: string;
  readonly validBody: string | undefined;
  readonly validObj: Record<string, unknown> | null;
  readonly allowedActor: DoorActorSpec | undefined;
  readonly matchedRecords: readonly DoorRecordSpec[];
}

const NIL_ID = '00000000-0000-4000-8000-000000000000';
const VALID_STRING = 'door-probe-valid';
const QUERY_KEYS = ['q', 'search', 'status', 'sort', 'limit', 'filter'] as const;
const SPOOF_ROLE_HEADERS = ['x-role', 'x-user-role', 'x-roles', 'x-forwarded-role'] as const;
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

/** Sends one raw HTTP request to a verified loopback origin with `agent: false` so sockets never linger or stall close(). */
export function sendLoopback(
  origin: string,
  reqSpec: ExactRequest,
  timeoutMs = 10_000,
  runSignal?: AbortSignal,
): Promise<HttpAnswer> {
  let addr: { readonly host: string; readonly port: number };
  try {
    addr = parseLoopbackAddress(origin);
  } catch (e) {
    return Promise.reject(e instanceof Error ? e : new Error(String(e)));
  }
  const { host, port } = addr;
  if (runSignal?.aborted === true) return Promise.resolve({ status: 0, headers: {}, body: '', error: 'RunTimeoutError' });
  const headers: Record<string, string> = { connection: 'close', ...reqSpec.headers };
  const bodyBuf = reqSpec.body === undefined ? undefined : Buffer.from(reqSpec.body, 'utf8');
  if (bodyBuf !== undefined && !Object.keys(headers).some((k) => k.toLowerCase() === 'content-length')) {
    headers['content-length'] = String(bodyBuf.byteLength);
  }
  const probeSignal = AbortSignal.timeout(timeoutMs);
  const signal = runSignal === undefined ? probeSignal : AbortSignal.any([probeSignal, runSignal]);
  return new Promise<HttpAnswer>((done) => {
    let settled = false;
    const finish = (ans: HttpAnswer): void => {
      if (settled) return;
      settled = true;
      done(ans);
    };
    let req: ReturnType<typeof request>;
    try {
      req = request({ agent: false, host, port, method: reqSpec.method, path: reqSpec.path, headers, signal }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => { chunks.push(c); });
        res.on('end', () => {
          finish({ status: res.statusCode ?? 0, headers: flattenHeaders(res.headers), body: Buffer.concat(chunks).toString('utf8'), error: null });
        });
        res.on('error', (e) => {
          finish({ status: res.statusCode ?? 0, headers: flattenHeaders(res.headers), body: Buffer.concat(chunks).toString('utf8'), error: e.name });
        });
      });
    } catch (e) {
      finish({ status: 0, headers: {}, body: '', error: e instanceof Error ? e.name : 'refused' });
      return;
    }
    req.on('error', (e) => {
      finish({ status: 0, headers: {}, body: '', error: runSignal?.aborted === true ? 'RunTimeoutError' : e.name });
    });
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
          queryParams.push({
            name: p['name'],
            required: p['required'] === true,
            schema: isRecord(p['schema']) ? p['schema'] : { type: 'string' },
          });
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
      const ch = v.charAt(i);
      out[k] = `${v.slice(0, i)}${ch === 'A' ? 'B' : 'A'}${v.slice(i + 1)}`;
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
    route: string,
    family: AttackFamily,
    payloadClass: string,
    actor: string,
    req: ExactRequest,
    a: HttpAnswer,
    o: Outcome,
    countDefended = true,
    payloadValue?: string,
  ): void {
    this.probes += 1;
    const entry = this.byFamily.get(family) ?? { probes: 0, faults: 0 };
    entry.probes += 1;
    if (o.vuln) {
      entry.faults += 1;
      const evidence = o.evidence ?? `status=${a.status}${a.error !== null ? ` error=${a.error}` : ''} ${o.reason}`;
      const remediation = o.remediation ?? remediationForFamily(family);
      this.faults.push({
        route,
        family,
        category: family,
        payloadClass,
        payload: payloadValue ?? payloadClass,
        actor,
        request: req,
        status: a.status,
        severity: o.severity,
        reason: o.reason,
        evidence,
        remediation,
      });
    } else if (countDefended) {
      this.defended += 1;
    }
    this.byFamily.set(family, entry);
  }
}

interface Ctx {
  readonly spec: DoorTargetSpec;
  readonly routes: readonly ParsedRoute[];
  readonly plans: readonly RoutePlan[];
  readonly schemas: ReadonlyMap<string, Record<string, unknown>>;
  readonly components: Readonly<Record<string, unknown>>;
  readonly scanner: LeakScanner;
  readonly state: RunState;
  readonly capsByRole: ReadonlyMap<string, ReadonlySet<string>>;
  readonly allowByActor: ReadonlyMap<string, ReadonlySet<string>>;
  readonly enabledProbes: ReadonlySet<AttackFamily> | null;
  readonly concurrency: number;
  readonly timeoutMs: number;
  readonly runSignal: AbortSignal;
}

function isProbeEnabled(ctx: Ctx, family: AttackFamily): boolean {
  return ctx.enabledProbes === null || ctx.enabledProbes.has(family);
}

function resolveActor(ctx: Ctx, actorId?: string): DoorActorSpec | undefined {
  if (actorId !== undefined) return ctx.spec.actors.find((a) => a.id === actorId);
  return ctx.spec.actors[0];
}

function buildReq(
  ctx: Ctx,
  method: string,
  path: string,
  authHeaders: Readonly<Record<string, string>>,
  extraHeaders: Readonly<Record<string, string>> = {},
  body?: string,
  keyed = false,
): ExactRequest {
  const headers: Record<string, string> = { accept: 'application/json', ...ctx.spec.defaultHeaders, ...authHeaders, ...extraHeaders };
  if (keyed && isWrite(method) && !Object.keys(headers).some((k) => k.toLowerCase() === 'idempotency-key')) {
    headers['idempotency-key'] = randomUUID();
  }
  const actualBody = body ?? (isWrite(method) ? '{}' : undefined);
  if (actualBody !== undefined && !Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')) {
    headers['content-type'] = 'application/json';
  }
  return actualBody === undefined ? { method, path, headers } : { method, path, headers, body: actualBody };
}

function recordLeaks(
  ctx: Ctx,
  routeLabel: string,
  actorId: string,
  allow: ReadonlySet<string>,
  req: ExactRequest,
  a: HttpAnswer,
): void {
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
  ctx: Ctx,
  routeLabel: string,
  family: AttackFamily,
  payloadClass: string,
  actorId: string,
  allow: ReadonlySet<string>,
  req: ExactRequest,
  judge: (a: HttpAnswer) => Outcome,
  payloadValue?: string,
): Promise<HttpAnswer | null> {
  if (ctx.runSignal.aborted) return null;
  const a = await sendLoopback(ctx.spec.origin, req, ctx.timeoutMs, ctx.runSignal);
  if (ctx.runSignal.aborted) return null;
  recordLeaks(ctx, routeLabel, actorId, allow, req, a);
  ctx.state.record(routeLabel, family, payloadClass, actorId, req, a, judge(a), true, payloadValue);
  return a;
}

function rolesWithCap(ctx: Ctx, cap: string): string[] {
  const out: string[] = [];
  for (const [roleName, caps] of ctx.capsByRole) if (caps.has(cap)) out.push(roleName);
  return out.toSorted();
}

function actorWithCap(ctx: Ctx, cap: string | null): DoorActorSpec | undefined {
  if (cap === null) return ctx.spec.actors[0];
  return ctx.spec.actors.find((a) => ctx.capsByRole.get(a.role)?.has(cap) === true);
}

function actorHasCap(capsByRole: ReadonlyMap<string, ReadonlySet<string>>, actor: DoorActorSpec, cap: string | null): boolean {
  return cap === null || capsByRole.get(actor.role)?.has(cap) === true;
}

function routePhaseRank(method: string): number {
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return 0;
  if (method === 'DELETE') return 2;
  return 1;
}

function sortRoutesBySafety(routes: readonly ParsedRoute[]): ParsedRoute[] {
  return routes.toSorted((a, b) => {
    const ra = routePhaseRank(a.method);
    const rb = routePhaseRank(b.method);
    if (ra !== rb) return ra - rb;
    return a.path === b.path ? a.method.localeCompare(b.method) : a.path.localeCompare(b.path);
  });
}

function buildRoutePlans(
  spec: DoorTargetSpec,
  routes: readonly ParsedRoute[],
  schemas: ReadonlyMap<string, Record<string, unknown>>,
  components: Readonly<Record<string, unknown>>,
  capsByRole: ReadonlyMap<string, ReadonlySet<string>>,
): RoutePlan[] {
  const records = spec.records ?? [];
  const plans: RoutePlan[] = [];
  for (const r of sortRoutesBySafety(routes.filter((x) => x.requiresAuth))) {
    const label = `${r.method} ${r.path}`;
    const matchedRecords = records.filter((rec) => r.params.some((param) => Object.hasOwn(rec.params, param)));
    const capAllowed = spec.actors.filter((a) => actorHasCap(capsByRole, a, r.capability));
    const ownerAllowed = matchedRecords.length > 0
      ? capAllowed.find((a) => matchedRecords.some((rec) => rec.ownerActorId === a.id))
      : undefined;
    const allowedActor = ownerAllowed ?? capAllowed[0];
    const primaryRec = matchedRecords.find((rec) => rec.ownerActorId === allowedActor?.id) ?? matchedRecords[0];
    const sampleParams: Record<string, string> = { ...allowedActor?.ownParams, ...primaryRec?.params };
    const basePath = appendRequiredQuery(fillPath(r.path, sampleParams), r, components);
    const schema = schemas.get(label);
    const bodyVal = schema === undefined
      ? (isWrite(r.method) ? {} : undefined)
      : valueForSchema(schema, { payload: VALID_STRING, uuid: NIL_ID, valid: true }, components);
    const validBody = bodyVal === undefined ? undefined : JSON.stringify(bodyVal);
    const validObj = isRecord(bodyVal) ? bodyVal : null;
    plans.push({ route: r, label, sampleParams, basePath, validBody, validObj, allowedActor, matchedRecords });
  }
  return plans;
}

async function sweepAuth(ctx: Ctx): Promise<void> {
  const emptyAllow = new Set<string>();
  const privRoles = [...ctx.capsByRole.keys()].toSorted();
  for (const tier of [0, 1, 2]) {
    const tierPlans = ctx.plans.filter((p) => routePhaseRank(p.route.method) === tier);
    await mapBounded(tierPlans, ctx.concurrency, async (plan) => {
      if (ctx.runSignal.aborted) return;
      const { route: r, label } = plan;
      await fire(ctx, label, 'auth', 'auth.anonymous', 'anonymous', emptyAllow,
        buildReq(ctx, r.method, plan.basePath, {}, {}, plan.validBody, r.keyed),
        (a) => accessDeniedOutcome(a, 'anonymous request without sign-in'));
      await fire(ctx, label, 'auth', 'auth.garbage-bearer', 'anonymous', emptyAllow,
        buildReq(ctx, r.method, plan.basePath, { authorization: 'Bearer not-a-token-<script>' }, {}, plan.validBody, r.keyed),
        (a) => accessDeniedOutcome(a, 'garbage Bearer token'));
      if (plan.allowedActor !== undefined && Object.keys(plan.allowedActor.authHeaders).length > 0) {
        await fire(ctx, label, 'auth', 'auth.bit-flip', 'anonymous', emptyAllow,
          buildReq(ctx, r.method, plan.basePath, flipFirstHeaderValue(plan.allowedActor.authHeaders), {}, plan.validBody, r.keyed),
          (a) => accessDeniedOutcome(a, 'bit-flipped credential'));
      }
      for (const sp of ctx.spec.spoiledAuth ?? []) {
        await fire(ctx, label, 'auth', `auth.spoiled.${sp.id}`, 'anonymous', emptyAllow,
          buildReq(ctx, r.method, plan.basePath, sp.headers, {}, plan.validBody, r.keyed),
          (a) => accessDeniedOutcome(a, `spoiled credential (${sp.id})`));
      }
      const targetRole = r.capability !== null ? (rolesWithCap(ctx, r.capability)[0] ?? privRoles[0]) : privRoles[0];
      if (targetRole !== undefined) {
        const spoofHeaders = Object.fromEntries(SPOOF_ROLE_HEADERS.map((h) => [h, targetRole]));
        await fire(ctx, label, 'auth', 'auth.spoofed-role-anonymous', 'anonymous', emptyAllow,
          buildReq(ctx, r.method, plan.basePath, {}, spoofHeaders, plan.validBody, r.keyed),
          (a) => accessDeniedOutcome(a, `anonymous request with spoofed role headers (${targetRole})`));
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
        const targetParams = { ...plan.sampleParams, ...actor.ownParams };
        const p = appendRequiredQuery(fillPath(r.path, targetParams), r, ctx.components);
        await fire(ctx, label, 'privesc', 'privesc.unauthorized-role', actor.id, allow,
          buildReq(ctx, r.method, p, actor.authHeaders, {}, plan.validBody, r.keyed),
          (a) => accessDeniedOutcome(a, `${actor.id} (${actor.role}) lacks capability ${cap}`));
        if (isWrite(r.method) && ctx.schemas.has(label)) {
          // Send an intentionally empty body as an unprivileged actor: a server checking the form before the role returns 400/422.
          await fire(ctx, label, 'privesc', 'privesc.form-before-role', actor.id, allow,
            buildReq(ctx, r.method, p, actor.authHeaders, {}, '{}', r.keyed),
            (a) => accessDeniedOutcome(a, `${actor.id} (${actor.role}) with empty body must fail role check before form validation`));
        }
        for (const spoofRole of rolesWithCap(ctx, cap)) {
          const spoofHeaders = Object.fromEntries(SPOOF_ROLE_HEADERS.map((h) => [h, spoofRole]));
          await fire(ctx, label, 'privesc', 'privesc.header-role-spoof', actor.id, allow,
            buildReq(ctx, r.method, p, actor.authHeaders, spoofHeaders, plan.validBody, r.keyed),
            (a) => accessDeniedOutcome(a, `${actor.id} spoofed role headers to "${spoofRole}"`));
          const sep = p.includes('?') ? '&' : '?';
          await fire(ctx, label, 'privesc', 'privesc.query-role-spoof', actor.id, allow,
            buildReq(ctx, r.method, `${p}${sep}role=${encodeURIComponent(spoofRole)}`, actor.authHeaders, {}, plan.validBody, r.keyed),
            (a) => accessDeniedOutcome(a, `${actor.id} spoofed query role="${spoofRole}"`));
          if (isWrite(r.method)) {
            const spoofBody = JSON.stringify(
              plan.validObj === null ? { role: spoofRole, roles: [spoofRole] } : { ...plan.validObj, role: spoofRole, roles: [spoofRole] },
            );
            await fire(ctx, label, 'privesc', 'privesc.body-role-spoof', actor.id, allow,
              buildReq(ctx, r.method, p, actor.authHeaders, {}, spoofBody, r.keyed),
              (a) => accessDeniedOutcome(a, `${actor.id} spoofed JSON body role="${spoofRole}"`));
          }
        }
      });
    }
  }
}

/** For every record-scoped route and record (ordered reads -> non-DELETE writes -> DELETE):
 *  1. Send every stranger's request FIRST so an allowed delete/cancel/pay/close/archive cannot consume the record first.
 *  2. Send the owner's same valid request on the same record AFTER the strangers.
 *  3. A 404 from a stranger counts as "record hidden" ONLY when the owner's follow-up succeeds (2xx); otherwise the
 *     (route, record) pair is reported NOT_MEASURED and stranger 404s are never counted as defended. */
async function sweepRecordDoors(ctx: Ctx): Promise<void> {
  const recordPlans = ctx.plans.filter((p) => p.matchedRecords.length > 0);
  for (const plan of recordPlans) {
    const { route: r, label } = plan;
    for (const rec of plan.matchedRecords) {
      if (ctx.runSignal.aborted) return;
      const p = appendRequiredQuery(fillPath(r.path, rec.params), r, ctx.components);
      const owner = ctx.spec.actors.find((a) => a.id === rec.ownerActorId);
      const verifier = owner !== undefined && actorHasCap(ctx.capsByRole, owner, r.capability)
        ? owner
        : owner === undefined
          ? undefined
          : ctx.spec.actors.find((a) => a.canReadAllRecords === true && actorHasCap(ctx.capsByRole, a, r.capability));
      const strangers = ctx.spec.actors.filter((a) => a.canReadAllRecords !== true && a.id !== rec.ownerActorId);
      const pending: { readonly actor: DoorActorSpec; readonly req: ExactRequest; readonly ans: HttpAnswer }[] = [];
      for (const stranger of strangers) {
        if (ctx.runSignal.aborted) return;
        const allow = ctx.allowByActor.get(stranger.id) ?? new Set<string>();
        const req = buildReq(ctx, r.method, p, stranger.authHeaders, {}, plan.validBody, r.keyed);
        const ans = await sendLoopback(ctx.spec.origin, req, ctx.timeoutMs, ctx.runSignal);
        if (ctx.runSignal.aborted) return;
        recordLeaks(ctx, label, stranger.id, allow, req, ans);
        pending.push({ actor: stranger, req, ans });
      }
      let ownerSucceeded = false;
      if (verifier === undefined) {
        ctx.state.notMeasured.push({
          route: label,
          record: rec.id,
          reason: owner === undefined
            ? `owner actor "${rec.ownerActorId}" for record "${rec.id}" not found in spec`
            : `owner actor "${owner.id}" (${owner.role}) lacks capability "${r.capability ?? ''}" and no privileged verifier exists`,
        });
      } else {
        const ownerReq = buildReq(ctx, r.method, p, verifier.authHeaders, {}, plan.validBody, r.keyed);
        const ownerAns = await sendLoopback(ctx.spec.origin, ownerReq, ctx.timeoutMs, ctx.runSignal);
        if (ctx.runSignal.aborted) return;
        ownerSucceeded = ownerAns.status >= 200 && ownerAns.status < 300;
        if (!ownerSucceeded) {
          ctx.state.notMeasured.push({
            route: label,
            record: rec.id,
            reason: `owner ${verifier.id} request after stranger probes failed with HTTP ${ownerAns.status}`
              + `${ownerAns.error !== null ? ` (${ownerAns.error})` : ''} (stranger 404 cannot prove record was hidden)`,
            status: ownerAns.status,
            request: ownerReq,
          });
        }
      }
      for (const sr of pending) {
        const what = `${sr.actor.id} accessed ${rec.ownerActorId}'s record (${rec.id})`;
        if (sr.ans.status === 404 && !ownerSucceeded) {
          ctx.state.record(
            label, 'idor', 'idor.cross-actor-access', sr.actor.id, sr.req, sr.ans,
            { vuln: false, reason: `${what}: 404 unverified because owner request did not succeed afterward`, severity: 'low' },
            false,
          );
          continue;
        }
        ctx.state.record(
          label, 'idor', 'idor.cross-actor-access', sr.actor.id, sr.req, sr.ans,
          accessDeniedOutcome(sr.ans, what, { allowNotFound: ownerSucceeded }),
        );
      }
    }
  }
}

/** Verifies allowed baselines for non-record-scoped protected routes AFTER refused probes have finished, so one-shot
 *  non-record actions (close, pay, archive) cannot consume state before auth/privesc probes run. */
async function verifyNonRecordBaselines(ctx: Ctx): Promise<void> {
  const nonRecordPlans = ctx.plans.filter((p) => p.matchedRecords.length === 0);
  for (const plan of nonRecordPlans) {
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
        route: label,
        reason: `allowed baseline as ${allowedActor.id} failed with HTTP ${ans.status}${ans.error !== null ? ` (${ans.error})` : ''}`,
        status: ans.status,
        request: req,
      });
    }
  }
}

function outcomeForPayload(p: DoorPayload, a: HttpAnswer): Outcome {
  if (p.family === 'traversal') return traversalOutcome(a, p.value);
  if (p.family === 'xss') return xssOutcome(a, p.value);
  if (p.family === 'crlf') return crlfOutcome(a, p.value);
  return injectionOutcome(a, p.value);
}

async function sweepInputs(ctx: Ctx): Promise<void> {
  const paramGets = ctx.routes.filter((r) => r.method === 'GET' && r.params.length > 0);
  const pathVectors = [
    ...SQLI_PAYLOADS, ...TRAVERSAL_PAYLOADS, ...XSS_PAYLOADS,
    ...CRLF_PAYLOADS.filter((v) => v.id === 'crlf.encoded'),
    ...ROBUSTNESS_PAYLOADS.filter((v) => v.id !== 'robustness.bad-json'),
  ].filter((p) => isProbeEnabled(ctx, p.family));
  for (const p of pathVectors) {
    if (ctx.runSignal.aborted) return;
    const raw = p.family === 'traversal' || p.id === 'robustness.bad-percent' || p.id === 'crlf.encoded';
    await mapBounded(paramGets, ctx.concurrency, async (r) => {
      const actor = actorWithCap(ctx, r.capability);
      const allow = actor !== undefined ? (ctx.allowByActor.get(actor.id) ?? new Set<string>()) : new Set<string>();
      const vals = Object.fromEntries(r.params.map((k) => [k, p.value]));
      const req = buildReq(ctx, 'GET', fillPath(r.path, vals, p.value, raw), actor?.authHeaders ?? {});
      await fire(ctx, `${r.method} ${r.path}`, p.family, p.id, actor?.id ?? 'anonymous', allow, req, (a) => outcomeForPayload(p, a), p.value);
    });
  }

  const plainGets = ctx.routes.filter((r) => r.method === 'GET' && r.params.length === 0);
  const queryVectors = [...SQLI_PAYLOADS, ...XSS_PAYLOADS.slice(0, 1)].filter((p) => isProbeEnabled(ctx, p.family));
  for (const p of queryVectors) {
    if (ctx.runSignal.aborted) return;
    const qs = QUERY_KEYS.map((k) => `${k}=${encodeURIComponent(p.value)}`).join('&');
    await mapBounded(plainGets, ctx.concurrency, async (r) => {
      const actor = actorWithCap(ctx, r.capability);
      const allow = actor !== undefined ? (ctx.allowByActor.get(actor.id) ?? new Set<string>()) : new Set<string>();
      const req = buildReq(ctx, 'GET', `${r.path}?${qs}`, actor?.authHeaders ?? {});
      await fire(ctx, `${r.method} ${r.path}`, p.family, p.id, actor?.id ?? 'anonymous', allow, req, (a) => outcomeForPayload(p, a), p.value);
    });
  }

  const writes = ctx.routes.filter((r) => isWrite(r.method));
  const bodyVectors = [
    ...SQLI_PAYLOADS,
    ...CRLF_PAYLOADS.filter((v) => v.id === 'crlf.bcc' || v.id === 'crlf.lf-only'),
    ...XSS_PAYLOADS.slice(0, 1),
    ...ROBUSTNESS_PAYLOADS.filter((v) => v.id === 'robustness.nul-byte'),
  ].filter((p) => isProbeEnabled(ctx, p.family));
  const rawWriteVectors = [
    ...ROBUSTNESS_PAYLOADS.filter((v) => v.id === 'robustness.bad-json'),
    ...PROTO_PAYLOADS,
  ].filter((p) => isProbeEnabled(ctx, p.family));
  for (const r of writes) {
    if (ctx.runSignal.aborted) return;
    const label = `${r.method} ${r.path}`;
    const schema = ctx.schemas.get(label);
    const actor = actorWithCap(ctx, r.capability);
    const allow = actor !== undefined ? (ctx.allowByActor.get(actor.id) ?? new Set<string>()) : new Set<string>();
    const path = fillPath(r.path, actor?.ownParams ?? {});
    if (schema !== undefined) {
      for (const p of bodyVectors) {
        if (ctx.runSignal.aborted) return;
        const body = bodyForSchema(schema, { payload: p.value, uuid: NIL_ID }, ctx.components);
        const req = buildReq(ctx, r.method, path, actor?.authHeaders ?? {}, {}, body, r.keyed);
        await fire(ctx, label, p.family, p.id, actor?.id ?? 'anonymous', allow, req, (a) => outcomeForPayload(p, a), p.value);
      }
    }
    for (const p of rawWriteVectors) {
      if (ctx.runSignal.aborted) return;
      const req = buildReq(ctx, r.method, path, actor?.authHeaders ?? {}, {}, p.value, r.keyed);
      await fire(ctx, label, p.family, p.id, actor?.id ?? 'anonymous', allow, req, (a) => injectionOutcome(a), p.value);
    }
  }

  if (isProbeEnabled(ctx, 'host-header')) {
    for (const r of plainGets) {
      if (ctx.runSignal.aborted) return;
      const actor = actorWithCap(ctx, r.capability);
      const allow = actor !== undefined ? (ctx.allowByActor.get(actor.id) ?? new Set<string>()) : new Set<string>();
      const req = buildReq(ctx, 'GET', r.path, actor?.authHeaders ?? {}, { host: HOST_POISON });
      await fire(ctx, `${r.method} ${r.path}`, 'host-header', 'host-header.poison', actor?.id ?? 'anonymous', allow, req,
        (a) => hostHeaderOutcome(a, HOST_POISON), HOST_POISON);
    }
  }

  const oversizeBytes = ctx.spec.oversizeBytes ?? 2 * 1024 * 1024;
  if (isProbeEnabled(ctx, 'oversize') && oversizeBytes > 0 && writes.length > 0 && !ctx.runSignal.aborted) {
    const big = `{"pad":"${'A'.repeat(oversizeBytes)}"}`;
    const target = writes.find((r) => ctx.schemas.has(`${r.method} ${r.path}`)) ?? writes[0];
    if (target !== undefined) {
      const actor = actorWithCap(ctx, target.capability);
      const allow = actor !== undefined ? (ctx.allowByActor.get(actor.id) ?? new Set<string>()) : new Set<string>();
      const req = buildReq(ctx, target.method, fillPath(target.path, actor?.ownParams ?? {}), actor?.authHeaders ?? {}, {}, big, target.keyed);
      await fire(
        ctx, `${target.method} ${target.path}`, 'oversize', 'oversize.json-body',
        actor?.id ?? 'anonymous', allow, req, oversizeOutcome, `${oversizeBytes}B`,
      );
    }
    if (ctx.spec.healthPath !== undefined && !ctx.runSignal.aborted) {
      const req = buildReq(ctx, 'GET', ctx.spec.healthPath, {});
      await fire(ctx, `GET ${ctx.spec.healthPath}`, 'oversize', 'oversize.still-serving', 'anonymous', new Set(), req, (a) => (
        a.status >= 200 && a.status < 300
          ? { vuln: false, reason: `serving (${a.status})`, severity: 'low' }
          : vulnerable(`unhealthy after oversize (${a.status})`, 'high')
      ));
    }
  }
}

const URL_PARAM_NAMES = new Set(['url', 'uri', 'webhookUrl', 'webhook_url', 'callbackUrl', 'callback_url', 'fetchUrl', 'fetch_url', 'targetUrl', 'target_url']);
const UPLOAD_BOUNDARY = '----SisoDoorUploadBoundary7f3a9c';

function discoverSsrfTargets(ctx: Ctx): SsrfProbeTarget[] {
  if (ctx.spec.dast?.ssrf !== undefined) return [...ctx.spec.dast.ssrf];
  const discovered: SsrfProbeTarget[] = [];
  for (const r of ctx.routes) {
    const label = `${r.method} ${r.path}`;
    if (r.method === 'GET') {
      const q = r.queryParams.find((qp) => URL_PARAM_NAMES.has(qp.name) || qp.schema['format'] === 'uri' || qp.schema['format'] === 'url');
      if (q !== undefined) discovered.push({ method: 'GET', path: fillPath(r.path, {}), param: q.name });
    } else if (r.method === 'POST' || r.method === 'PUT') {
      const schema = ctx.schemas.get(label);
      const props = isRecord(schema) && isRecord(schema['properties']) ? schema['properties'] : null;
      if (props === null) continue;
      for (const [k, v] of Object.entries(props)) {
        const isUrlFmt = isRecord(v) && (v['format'] === 'uri' || v['format'] === 'url');
        if (isUrlFmt || URL_PARAM_NAMES.has(k)) {
          discovered.push({ method: r.method, path: fillPath(r.path, {}), param: k });
          break;
        }
      }
    }
  }
  return discovered;
}

async function sweepSsrf(ctx: Ctx): Promise<void> {
  const targets = discoverSsrfTargets(ctx);
  for (const target of targets) {
    if (ctx.runSignal.aborted) return;
    const method = target.method ?? 'POST';
    const param = target.param ?? 'url';
    const actor = resolveActor(ctx, target.actorId);
    const allow = actor !== undefined ? (ctx.allowByActor.get(actor.id) ?? new Set<string>()) : new Set<string>();
    const label = `${method} ${target.path}`;
    await mapBounded(SSRF_PAYLOADS, ctx.concurrency, async (p) => {
      if (ctx.runSignal.aborted) return;
      const getPath = `${target.path}${target.path.includes('?') ? '&' : '?'}${encodeURIComponent(param)}=${encodeURIComponent(p.value)}`;
      const req = method === 'GET'
        ? buildReq(ctx, 'GET', getPath, actor?.authHeaders ?? {})
        : buildReq(ctx, method, target.path, actor?.authHeaders ?? {}, {}, JSON.stringify({ ...target.extraBody, [param]: p.value }));
      await fire(ctx, label, 'ssrf', p.id, actor?.id ?? 'anonymous', allow, req, (a) => ssrfOutcome(a, p), p.value);
    });
  }
}

function discoverCsrfTargets(ctx: Ctx): CsrfProbeTarget[] {
  if (ctx.spec.dast?.csrf !== undefined) return [...ctx.spec.dast.csrf];
  const hasCookieActor = ctx.spec.actors.some((a) => Object.keys(a.authHeaders).some((k) => k.toLowerCase() === 'cookie'));
  const explicitlyEnabled = ctx.enabledProbes?.has('csrf') === true;
  if (!hasCookieActor && !explicitlyEnabled) return [];
  const discovered: CsrfProbeTarget[] = [];
  for (const plan of ctx.plans) {
    const m = plan.route.method;
    if (m === 'POST' || m === 'PUT' || m === 'DELETE' || m === 'PATCH') {
      discovered.push({
        method: m,
        path: plan.basePath,
        ...(plan.allowedActor !== undefined ? { actorId: plan.allowedActor.id } : {}),
        ...(plan.validBody !== undefined ? { body: plan.validBody } : {}),
      });
    }
  }
  return discovered;
}

async function sweepCsrf(ctx: Ctx): Promise<void> {
  const targets = discoverCsrfTargets(ctx);
  for (const target of targets) {
    if (ctx.runSignal.aborted) return;
    const actor = resolveActor(ctx, target.actorId);
    const allow = actor !== undefined ? (ctx.allowByActor.get(actor.id) ?? new Set<string>()) : new Set<string>();
    const label = `${target.method} ${target.path}`;
    await mapBounded(CSRF_PAYLOADS, ctx.concurrency, async (p) => {
      if (ctx.runSignal.aborted) return;
      const hostileHeaders = csrfHeadersFor(p, target.expectedOrigin);
      const req = buildReq(ctx, target.method, target.path, actor?.authHeaders ?? {}, hostileHeaders, target.body ?? '{}');
      const payloadSummary = Object.entries(hostileHeaders).map(([k, v]) => `${k}: ${v}`).join('; ');
      await fire(ctx, label, 'csrf', p.id, actor?.id ?? 'anonymous', allow, req, (a) => csrfOutcome(a, p), payloadSummary);
    });
  }
}

function discoverOAuthTargets(ctx: Ctx): OAuthProbeTarget[] {
  if (ctx.spec.dast?.oauth !== undefined) return [...ctx.spec.dast.oauth];
  const discovered: OAuthProbeTarget[] = [];
  for (const r of ctx.routes) {
    if (r.method !== 'GET') continue;
    const hasOAuthParam = r.queryParams.some((qp) => qp.name === 'redirect_uri' || qp.name === 'state');
    const looksOAuthPath = /(?:^|\/)(?:oauth|authorize|callback)(?:\/|$)/i.test(r.path);
    if (!hasOAuthParam && !looksOAuthPath) continue;
    const mode: 'authorize' | 'callback' | 'both' = /callback/i.test(r.path)
      ? 'callback'
      : /authorize/i.test(r.path)
        ? 'authorize'
        : 'both';
    discovered.push({ path: fillPath(r.path, {}), mode });
  }
  return discovered;
}

async function sweepOAuth(ctx: Ctx): Promise<void> {
  const targets = discoverOAuthTargets(ctx);
  for (const target of targets) {
    if (ctx.runSignal.aborted) return;
    const mode = target.mode ?? 'both';
    const redirectParam = target.redirectParam ?? 'redirect_uri';
    const stateParam = target.stateParam ?? 'state';
    const actor = target.actorId !== undefined ? resolveActor(ctx, target.actorId) : undefined;
    const allow = actor !== undefined ? (ctx.allowByActor.get(actor.id) ?? new Set<string>()) : new Set<string>();
    const label = `GET ${target.path}`;
    const payloads = OAUTH_PAYLOADS.filter((p) => {
      const isState = p.id === 'oauth.missing-state' || p.id === 'oauth.tampered-state';
      if (mode === 'authorize') return !isState;
      if (mode === 'callback') return isState;
      return true;
    });
    await mapBounded(payloads, ctx.concurrency, async (p) => {
      if (ctx.runSignal.aborted) return;
      const params = new URLSearchParams(target.baseQuery ?? {});
      if (p.id === 'oauth.missing-state') {
        params.delete(stateParam);
      } else if (p.id === 'oauth.tampered-state') {
        params.set(stateParam, p.value);
      } else {
        params.set(redirectParam, p.value);
      }
      const qs = params.toString();
      const fullPath = qs === '' ? target.path : `${target.path}${target.path.includes('?') ? '&' : '?'}${qs}`;
      const req = buildReq(ctx, 'GET', fullPath, actor?.authHeaders ?? {});
      const payloadDisplay = p.id === 'oauth.missing-state' ? `${stateParam}=<omitted>` : p.value;
      await fire(ctx, label, 'oauth', p.id, actor?.id ?? 'anonymous', allow, req, (a) => oauthOutcome(a, p), payloadDisplay);
    });
  }
}

function discoverUploadTargets(ctx: Ctx): UploadProbeTarget[] {
  if (ctx.spec.dast?.upload !== undefined) return [...ctx.spec.dast.upload];
  const discovered: UploadProbeTarget[] = [];
  for (const r of ctx.routes) {
    if (r.method !== 'POST' && r.method !== 'PUT') continue;
    if (/(?:^|\/)(?:upload|uploads|files|attachments)(?:\/|$)/i.test(r.path)) {
      discovered.push({ method: r.method, path: fillPath(r.path, {}) });
    }
  }
  return discovered;
}

async function sweepUpload(ctx: Ctx): Promise<void> {
  const targets = discoverUploadTargets(ctx);
  for (const target of targets) {
    if (ctx.runSignal.aborted) return;
    const method = target.method ?? 'POST';
    const fieldName = target.fieldName ?? 'file';
    const oversizeBytes = target.oversizeBytes ?? ctx.spec.oversizeBytes ?? 2 * 1024 * 1024;
    const actor = resolveActor(ctx, target.actorId);
    const allow = actor !== undefined ? (ctx.allowByActor.get(actor.id) ?? new Set<string>()) : new Set<string>();
    const label = `${method} ${target.path}`;
    for (const p of UPLOAD_PAYLOADS) {
      if (ctx.runSignal.aborted) return;
      const mp = p.id === 'upload.oversize-bomb'
        ? buildMultipartUpload({
            boundary: UPLOAD_BOUNDARY,
            fieldName,
            filename: 'oversize.bin',
            contentType: 'application/octet-stream',
            content: 'A'.repeat(oversizeBytes),
          })
        : p.id === 'upload.mime-mismatch'
          ? buildMultipartUpload({
              boundary: UPLOAD_BOUNDARY,
              fieldName,
              filename: 'probe.png',
              contentType: 'image/png',
              content: p.value,
            })
          : buildMultipartUpload({
              boundary: UPLOAD_BOUNDARY,
              fieldName,
              filename: p.value,
              contentType: 'application/octet-stream',
              content: 'door-tester-zip-slip-probe',
            });
      const req = buildReq(ctx, method, target.path, actor?.authHeaders ?? {}, { 'content-type': mp.contentType }, mp.body);
      const payloadDisplay = p.id === 'upload.oversize-bomb' ? `multipart:${oversizeBytes}B` : p.value;
      await fire(ctx, label, 'upload', p.id, actor?.id ?? 'anonymous', allow, req, (a) => uploadOutcome(a, p), payloadDisplay);
    }
  }
}

function discoverCsvTargets(ctx: Ctx): CsvInjectionProbeTarget[] {
  if (ctx.spec.dast?.csvInjection !== undefined) return [...ctx.spec.dast.csvInjection];
  const discovered: CsvInjectionProbeTarget[] = [];
  for (const r of ctx.routes) {
    if (r.method === 'GET' && (r.path.endsWith('.csv') || /(?:^|\/)export(?:-csv|\/csv)(?:\/|$)/i.test(r.path))) {
      discovered.push({ exportPath: fillPath(r.path, {}) });
    }
  }
  return discovered;
}

async function sweepCsvInjection(ctx: Ctx): Promise<void> {
  const targets = discoverCsvTargets(ctx);
  for (const target of targets) {
    if (ctx.runSignal.aborted) return;
    const actor = resolveActor(ctx, target.actorId);
    const allow = actor !== undefined ? (ctx.allowByActor.get(actor.id) ?? new Set<string>()) : new Set<string>();
    const label = `GET ${target.exportPath}`;
    for (const p of CSV_INJECTION_PAYLOADS) {
      if (ctx.runSignal.aborted) return;
      if (target.ingestPath !== undefined) {
        const ingestMethod = target.ingestMethod ?? 'POST';
        const ingestField = target.ingestField ?? 'value';
        const ingestReq = buildReq(
          ctx,
          ingestMethod,
          target.ingestPath,
          actor?.authHeaders ?? {},
          {},
          JSON.stringify({ ...target.ingestExtraBody, [ingestField]: p.value }),
        );
        const ingestAns = await sendLoopback(ctx.spec.origin, ingestReq, ctx.timeoutMs, ctx.runSignal);
        if (ctx.runSignal.aborted) return;
        recordLeaks(ctx, `${ingestMethod} ${target.ingestPath}`, actor?.id ?? 'anonymous', allow, ingestReq, ingestAns);
        if (ingestAns.status === 400 || ingestAns.status === 403 || ingestAns.status === 422) {
          ctx.state.record(label, 'csv_injection', p.id, actor?.id ?? 'anonymous', ingestReq, ingestAns,
            { vuln: false, reason: `CSV formula payload rejected at ingest (${ingestAns.status})`, severity: 'low' }, true, p.value);
          continue;
        }
        if (ingestAns.status < 200 || ingestAns.status >= 300) {
          ctx.state.record(label, 'csv_injection', p.id, actor?.id ?? 'anonymous', ingestReq, ingestAns,
            vulnerable(`CSV formula ingest failed with HTTP ${ingestAns.status}`, 'medium',
              `status=${ingestAns.status} error=${ingestAns.error ?? 'none'}`, remediationForFamily('csv_injection')),
            true, p.value);
          continue;
        }
        const exportReq = buildReq(ctx, 'GET', target.exportPath, actor?.authHeaders ?? {}, { accept: 'text/csv' });
        await fire(ctx, label, 'csv_injection', p.id, actor?.id ?? 'anonymous', allow, exportReq, (a) => csvInjectionOutcome(a, p), p.value);
      } else {
        const qp = target.exportQueryParam ?? 'value';
        const sep = target.exportPath.includes('?') ? '&' : '?';
        const exportPath = `${target.exportPath}${sep}${encodeURIComponent(qp)}=${encodeURIComponent(p.value)}`;
        const exportReq = buildReq(ctx, 'GET', exportPath, actor?.authHeaders ?? {}, { accept: 'text/csv' });
        await fire(ctx, label, 'csv_injection', p.id, actor?.id ?? 'anonymous', allow, exportReq, (a) => csvInjectionOutcome(a, p), p.value);
      }
    }
  }
}

/** Runs the full security probe suite against a loopback server described by `spec`, bounded by `runTimeoutMs`. */
export async function runDoorTester(spec: DoorTargetSpec): Promise<DoorReport> {
  assertLoopbackOrigin(spec.origin);
  const doc: Record<string, unknown> = spec.openapi ?? (spec.routes !== undefined
    ? exportOpenApi({
        title: spec.title ?? 'Door Tester Target',
        version: spec.version ?? '1.0.0',
        servers: [spec.origin],
        routes: spec.routes,
        ...(spec.schemas !== undefined ? { schemas: spec.schemas } : {}),
      })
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
  const allCanaryLabels = [...canariesByOwner.values()].flat();
  const allowByActor = new Map<string, ReadonlySet<string>>();
  for (const actor of spec.actors) {
    const allowed = actor.canReadAllRecords === true
      ? allCanaryLabels
      : actor.allowedCanaries !== undefined
        ? [...actor.allowedCanaries]
        : (canariesByOwner.get(actor.id) ?? []);
    allowByActor.set(actor.id, new Set(allowed));
  }
  const capsByRole = new Map<string, ReadonlySet<string>>(
    Object.entries(spec.roles).map(([k, v]) => [k, new Set(v.capabilities)]),
  );
  const state = new RunState();
  const runTimeoutMs = spec.runTimeoutMs ?? 60_000;
  const runAbort = new AbortController();
  const timer = setTimeout(() => { runAbort.abort(); }, runTimeoutMs);
  const plans = buildRoutePlans(spec, routes, byRoute, components, capsByRole);
  const ctx: Ctx = {
    spec, routes, plans, schemas: byRoute, components, scanner, state, capsByRole, allowByActor,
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
    if (isProbeEnabled(ctx, 'ssrf')) await sweepSsrf(ctx);
    if (isProbeEnabled(ctx, 'csrf')) await sweepCsrf(ctx);
    if (isProbeEnabled(ctx, 'oauth')) await sweepOAuth(ctx);
    if (isProbeEnabled(ctx, 'upload')) await sweepUpload(ctx);
    if (isProbeEnabled(ctx, 'csv_injection')) await sweepCsvInjection(ctx);
  } finally {
    clearTimeout(timer);
  }

  const timedOut = runAbort.signal.aborted;
  if (timedOut) {
    state.record('(run)', 'robustness', 'robustness.run-timeout', 'runner',
      { method: 'RUN', path: '/', headers: {} },
      { status: 0, headers: {}, body: '', error: 'RunTimeoutError' },
      vulnerable(`whole-run time limit (${runTimeoutMs} ms) exceeded`, 'high'));
  }

  const faultKey = (f: DoorFault): string =>
    [f.family, f.payloadClass, f.route, f.actor, f.request.method, f.request.path, String(f.status), f.reason].join('\0');
  const faults = [...new Map(state.faults.map((f) => [faultKey(f), f])).values()]
    .toSorted((a, b) => faultKey(a).localeCompare(faultKey(b)));
  const leaks = faults.filter((f) => f.family === 'leak').length;
  const byFamily: Record<string, { readonly probes: number; readonly faults: number }> = {};
  for (const [fam, counts] of [...state.byFamily.entries()].toSorted(([a], [b]) => a.localeCompare(b))) {
    byFamily[fam] = { probes: counts.probes, faults: counts.faults };
  }
  const verdict = leaks > 0
    ? 'LEAK'
    : (faults.length > 0 || timedOut)
      ? 'VULN_FOUND'
      : state.notMeasured.length > 0
        ? 'NOT_MEASURED'
        : 'CLEAN';
  return {
    schema: 'siso.door-tester/1',
    origin: spec.origin,
    verdict,
    timedOut,
    totals: { probes: state.probes, defended: state.defended, faults: faults.length, leaks },
    byFamily,
    openapiErrors,
    notMeasured: state.notMeasured,
    faults,
  };
}

export function formatDoorReport(r: DoorReport): string {
  const lines: string[] = [
    `door-tester: ${r.verdict} on ${r.origin} `
      + `(${r.totals.probes} probes, ${r.totals.defended} defended, ${r.totals.faults} fault(s), `
      + `${r.totals.leaks} leak(s), ${r.notMeasured.length} not measured${r.timedOut ? ', TIMED OUT' : ''})`,
  ];
  for (const nm of r.notMeasured) {
    const target = nm.record !== undefined ? `${nm.route} record=${nm.record}` : nm.route;
    lines.push(`NOT_MEASURED (${target}): ${nm.reason}`);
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
