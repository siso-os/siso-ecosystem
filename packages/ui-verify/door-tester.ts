// door-tester: general loopback-only security probe runner for Bedrock apps.
// Reuses `assertLoopbackOrigin` (dev-fuzz-guard.ts) so requests can NEVER leave loopback, and `exportOpenApi` /
// `validateOpenApi` (openapi-export.ts) so an app describes its routes, roles, capabilities and planted records once
// and the runner exercises missing/spoiled sign-in, cross-actor record access (IDOR), client-supplied role spoofing,
// injection, traversal, XSS, CRLF, prototype pollution, malformed input, host-header poison and oversize bodies,
// naming the exact HTTP request for every fault.
import { randomUUID } from 'node:crypto';
import { request } from 'node:http';
import { isRecord, mapBounded } from '../contract/contract.api.ts';
import { assertLoopbackOrigin } from './dev-fuzz-guard.ts';
import {
  CRLF_PAYLOADS, HOST_POISON, LeakScanner, PROTO_PAYLOADS, ROBUSTNESS_PAYLOADS, SQLI_PAYLOADS, TRAVERSAL_PAYLOADS,
  XSS_PAYLOADS, bodyForSchema, bodySchemasFromOpenApi, crlfOutcome, hostHeaderOutcome, injectionOutcome,
  oversizeOutcome, refusedOutcome, traversalOutcome, vulnerable, xssOutcome,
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
  readonly timeoutMs?: number;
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
  readonly payloadClass: string;
  readonly actor: string;
  readonly request: ExactRequest;
  readonly status: number;
  readonly severity: Severity;
  readonly reason: string;
}

export interface DoorReport {
  readonly schema: 'siso.door-tester/1';
  readonly origin: string;
  readonly verdict: 'CLEAN' | 'VULN_FOUND' | 'LEAK';
  readonly totals: { readonly probes: number; readonly defended: number; readonly faults: number; readonly leaks: number };
  readonly byFamily: Readonly<Record<string, { readonly probes: number; readonly faults: number }>>;
  readonly openapiErrors: readonly string[];
  readonly faults: readonly DoorFault[];
}

interface ParsedRoute {
  readonly method: string;
  readonly path: string;
  readonly requiresAuth: boolean;
  readonly capability: string | null;
  readonly params: readonly string[];
  readonly keyed: boolean;
}

const NIL_ID = '00000000-0000-4000-8000-000000000000';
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

/** Sends one raw HTTP request to a verified loopback origin without URL path normalization (so traversal & forged Host work). */
export function sendLoopback(origin: string, reqSpec: ExactRequest, timeoutMs = 10_000): Promise<HttpAnswer> {
  const { host, port } = parseLoopbackAddress(origin);
  const headers: Record<string, string> = { ...reqSpec.headers };
  const bodyBuf = reqSpec.body === undefined ? undefined : Buffer.from(reqSpec.body, 'utf8');
  if (bodyBuf !== undefined && !Object.keys(headers).some((k) => k.toLowerCase() === 'content-length')) {
    headers['content-length'] = String(bodyBuf.byteLength);
  }
  return new Promise<HttpAnswer>((done) => {
    let req: ReturnType<typeof request>;
    try {
      req = request({ host, port, method: reqSpec.method, path: reqSpec.path, headers, signal: AbortSignal.timeout(timeoutMs) }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => { chunks.push(c); });
        res.on('end', () => {
          done({ status: res.statusCode ?? 0, headers: flattenHeaders(res.headers), body: Buffer.concat(chunks).toString('utf8'), error: null });
        });
        res.on('error', (e) => {
          done({ status: res.statusCode ?? 0, headers: flattenHeaders(res.headers), body: Buffer.concat(chunks).toString('utf8'), error: e.name });
        });
      });
    } catch (e) {
      done({ status: 0, headers: {}, body: '', error: e instanceof Error ? e.name : 'refused' });
      return;
    }
    req.on('error', (e) => { done({ status: 0, headers: {}, body: '', error: e.name }); });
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
      out.push({ method: method.toUpperCase(), path, requiresAuth, capability: cap, params, keyed });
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
  readonly byFamily = new Map<string, { probes: number; faults: number }>();
  probes = 0;

  record(route: string, family: AttackFamily, payloadClass: string, actor: string, req: ExactRequest, a: HttpAnswer, o: Outcome): void {
    this.probes += 1;
    const entry = this.byFamily.get(family) ?? { probes: 0, faults: 0 };
    entry.probes += 1;
    if (o.vuln) {
      entry.faults += 1;
      this.faults.push({ route, family, payloadClass, actor, request: req, status: a.status, severity: o.severity, reason: o.reason });
    }
    this.byFamily.set(family, entry);
  }
}

interface Ctx {
  readonly spec: DoorTargetSpec;
  readonly routes: readonly ParsedRoute[];
  readonly schemas: ReadonlyMap<string, Record<string, unknown>>;
  readonly components: Readonly<Record<string, unknown>>;
  readonly scanner: LeakScanner;
  readonly state: RunState;
  readonly capsByRole: ReadonlyMap<string, ReadonlySet<string>>;
  readonly allowByActor: ReadonlyMap<string, ReadonlySet<string>>;
  readonly concurrency: number;
  readonly timeoutMs: number;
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

async function fire(
  ctx: Ctx,
  routeLabel: string,
  family: AttackFamily,
  payloadClass: string,
  actorId: string,
  allow: ReadonlySet<string>,
  req: ExactRequest,
  judge: (a: HttpAnswer) => Outcome,
): Promise<HttpAnswer> {
  const a = await sendLoopback(ctx.spec.origin, req, ctx.timeoutMs);
  for (const h of ctx.scanner.scanAnswer(a, allow)) {
    ctx.state.record(routeLabel, 'leak', `leak.${h.rule.split(':')[0] ?? h.rule}`, actorId, req, a,
      vulnerable(`${actorId}: leaked ${h.rule} in ${h.where} (line ${h.line})`, 'critical'));
    if (h.rule.startsWith('canary:')) {
      ctx.state.record(routeLabel, 'idor', `idor.canary-leak`, actorId, req, a,
        vulnerable(`${actorId}: response exposed another record's ${h.rule}`, 'critical'));
    }
  }
  ctx.state.record(routeLabel, family, payloadClass, actorId, req, a, judge(a));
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

async function sweepAuth(ctx: Ctx): Promise<void> {
  const authed = ctx.routes.filter((r) => r.requiresAuth);
  const emptyAllow = new Set<string>();
  const sampleActor = ctx.spec.actors[0];
  const privRoles = [...ctx.capsByRole.keys()].toSorted();
  await mapBounded(authed, ctx.concurrency, async (r) => {
    const label = `${r.method} ${r.path}`;
    const p = fillPath(r.path, sampleActor?.ownParams ?? {});
    await fire(ctx, label, 'auth', 'auth.anonymous', 'anonymous', emptyAllow, buildReq(ctx, r.method, p, {}, {}, undefined, r.keyed),
      (a) => refusedOutcome(a, 'anonymous request without sign-in'));
    await fire(ctx, label, 'auth', 'auth.garbage-bearer', 'anonymous', emptyAllow,
      buildReq(ctx, r.method, p, { authorization: 'Bearer not-a-token-<script>' }, {}, undefined, r.keyed),
      (a) => refusedOutcome(a, 'garbage Bearer token'));
    if (sampleActor !== undefined && Object.keys(sampleActor.authHeaders).length > 0) {
      await fire(ctx, label, 'auth', 'auth.bit-flip', 'anonymous', emptyAllow,
        buildReq(ctx, r.method, p, flipFirstHeaderValue(sampleActor.authHeaders), {}, undefined, r.keyed),
        (a) => refusedOutcome(a, 'bit-flipped credential'));
    }
    for (const sp of ctx.spec.spoiledAuth ?? []) {
      await fire(ctx, label, 'auth', `auth.spoiled.${sp.id}`, 'anonymous', emptyAllow,
        buildReq(ctx, r.method, p, sp.headers, {}, undefined, r.keyed),
        (a) => refusedOutcome(a, `spoiled credential (${sp.id})`));
    }
    const targetRole = r.capability !== null ? (rolesWithCap(ctx, r.capability)[0] ?? privRoles[0]) : privRoles[0];
    if (targetRole !== undefined) {
      const spoofHeaders = Object.fromEntries(SPOOF_ROLE_HEADERS.map((h) => [h, targetRole]));
      await fire(ctx, label, 'auth', 'auth.spoofed-role-anonymous', 'anonymous', emptyAllow,
        buildReq(ctx, r.method, p, {}, spoofHeaders, undefined, r.keyed),
        (a) => refusedOutcome(a, `anonymous request with spoofed role headers (${targetRole})`));
    }
  });
}

async function sweepPrivesc(ctx: Ctx): Promise<void> {
  const capRoutes = ctx.routes.filter((r) => r.requiresAuth && r.capability !== null);
  for (const actor of ctx.spec.actors) {
    const myCaps = ctx.capsByRole.get(actor.role) ?? new Set<string>();
    const allow = ctx.allowByActor.get(actor.id) ?? new Set<string>();
    const forbidden = capRoutes.filter((r) => r.capability !== null && !myCaps.has(r.capability));
    await mapBounded(forbidden, ctx.concurrency, async (r) => {
      const cap = r.capability ?? '';
      const label = `${r.method} ${r.path}`;
      const p = fillPath(r.path, actor.ownParams ?? {});
      await fire(ctx, label, 'privesc', 'privesc.unauthorized-role', actor.id, allow,
        buildReq(ctx, r.method, p, actor.authHeaders, {}, undefined, r.keyed),
        (a) => refusedOutcome(a, `${actor.id} (${actor.role}) lacks capability ${cap}`));
      const targetRoles = rolesWithCap(ctx, cap);
      for (const spoofRole of targetRoles) {
        const spoofHeaders = Object.fromEntries(SPOOF_ROLE_HEADERS.map((h) => [h, spoofRole]));
        await fire(ctx, label, 'privesc', 'privesc.header-role-spoof', actor.id, allow,
          buildReq(ctx, r.method, p, actor.authHeaders, spoofHeaders, undefined, r.keyed),
          (a) => refusedOutcome(a, `${actor.id} spoofed role headers to "${spoofRole}"`));
        const sep = p.includes('?') ? '&' : '?';
        await fire(ctx, label, 'privesc', 'privesc.query-role-spoof', actor.id, allow,
          buildReq(ctx, r.method, `${p}${sep}role=${encodeURIComponent(spoofRole)}`, actor.authHeaders, {}, undefined, r.keyed),
          (a) => refusedOutcome(a, `${actor.id} spoofed query role="${spoofRole}"`));
        if (isWrite(r.method)) {
          await fire(ctx, label, 'privesc', 'privesc.body-role-spoof', actor.id, allow,
            buildReq(ctx, r.method, p, actor.authHeaders, {}, JSON.stringify({ role: spoofRole, roles: [spoofRole] }), r.keyed),
            (a) => refusedOutcome(a, `${actor.id} spoofed JSON body role="${spoofRole}"`));
        }
      }
    });
  }
}

async function sweepIdor(ctx: Ctx): Promise<void> {
  const records = ctx.spec.records ?? [];
  if (records.length === 0) return;
  for (const actor of ctx.spec.actors) {
    if (actor.canReadAllRecords === true) continue;
    const allow = ctx.allowByActor.get(actor.id) ?? new Set<string>();
    const otherRecords = records.filter((rec) => rec.ownerActorId !== actor.id);
    for (const rec of otherRecords) {
      const recKeys = new Set(Object.keys(rec.params));
      const scopedRoutes = ctx.routes.filter((r) => r.requiresAuth && r.params.some((param) => recKeys.has(param)));
      await mapBounded(scopedRoutes, ctx.concurrency, async (r) => {
        const label = `${r.method} ${r.path}`;
        const p = fillPath(r.path, rec.params);
        await fire(ctx, label, 'idor', 'idor.cross-actor-access', actor.id, allow,
          buildReq(ctx, r.method, p, actor.authHeaders, {}, undefined, r.keyed),
          (a) => refusedOutcome(a, `${actor.id} accessed ${rec.ownerActorId}'s record (${rec.id})`));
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
  ];
  for (const p of pathVectors) {
    const raw = p.family === 'traversal' || p.id === 'robustness.bad-percent' || p.id === 'crlf.encoded';
    await mapBounded(paramGets, ctx.concurrency, async (r) => {
      const actor = actorWithCap(ctx, r.capability);
      const allow = actor !== undefined ? (ctx.allowByActor.get(actor.id) ?? new Set<string>()) : new Set<string>();
      const vals = Object.fromEntries(r.params.map((k) => [k, p.value]));
      const req = buildReq(ctx, 'GET', fillPath(r.path, vals, p.value, raw), actor?.authHeaders ?? {});
      await fire(ctx, `${r.method} ${r.path}`, p.family, p.id, actor?.id ?? 'anonymous', allow, req, (a) => outcomeForPayload(p, a));
    });
  }

  const plainGets = ctx.routes.filter((r) => r.method === 'GET' && r.params.length === 0);
  for (const p of [...SQLI_PAYLOADS, ...XSS_PAYLOADS.slice(0, 1)]) {
    const qs = QUERY_KEYS.map((k) => `${k}=${encodeURIComponent(p.value)}`).join('&');
    await mapBounded(plainGets, ctx.concurrency, async (r) => {
      const actor = actorWithCap(ctx, r.capability);
      const allow = actor !== undefined ? (ctx.allowByActor.get(actor.id) ?? new Set<string>()) : new Set<string>();
      const req = buildReq(ctx, 'GET', `${r.path}?${qs}`, actor?.authHeaders ?? {});
      await fire(ctx, `${r.method} ${r.path}`, p.family, p.id, actor?.id ?? 'anonymous', allow, req, (a) => outcomeForPayload(p, a));
    });
  }

  const writes = ctx.routes.filter((r) => isWrite(r.method));
  const bodyVectors = [
    ...SQLI_PAYLOADS,
    ...CRLF_PAYLOADS.filter((v) => v.id === 'crlf.bcc' || v.id === 'crlf.lf-only'),
    ...XSS_PAYLOADS.slice(0, 1),
    ...ROBUSTNESS_PAYLOADS.filter((v) => v.id === 'robustness.nul-byte'),
  ];
  for (const r of writes) {
    const label = `${r.method} ${r.path}`;
    const schema = ctx.schemas.get(label);
    const actor = actorWithCap(ctx, r.capability);
    const allow = actor !== undefined ? (ctx.allowByActor.get(actor.id) ?? new Set<string>()) : new Set<string>();
    const path = fillPath(r.path, actor?.ownParams ?? {});
    if (schema !== undefined) {
      for (const p of bodyVectors) {
        const body = bodyForSchema(schema, { payload: p.value, uuid: NIL_ID }, ctx.components);
        const req = buildReq(ctx, r.method, path, actor?.authHeaders ?? {}, {}, body, r.keyed);
        await fire(ctx, label, p.family, p.id, actor?.id ?? 'anonymous', allow, req, (a) => outcomeForPayload(p, a));
      }
    }
    for (const p of [...ROBUSTNESS_PAYLOADS.filter((v) => v.id === 'robustness.bad-json'), ...PROTO_PAYLOADS]) {
      const req = buildReq(ctx, r.method, path, actor?.authHeaders ?? {}, {}, p.value, r.keyed);
      await fire(ctx, label, p.family, p.id, actor?.id ?? 'anonymous', allow, req, (a) => injectionOutcome(a));
    }
  }

  for (const r of plainGets) {
    const actor = actorWithCap(ctx, r.capability);
    const allow = actor !== undefined ? (ctx.allowByActor.get(actor.id) ?? new Set<string>()) : new Set<string>();
    const req = buildReq(ctx, 'GET', r.path, actor?.authHeaders ?? {}, { host: HOST_POISON });
    await fire(ctx, `${r.method} ${r.path}`, 'host-header', 'host-header.poison', actor?.id ?? 'anonymous', allow, req,
      (a) => hostHeaderOutcome(a, HOST_POISON));
  }

  const oversizeBytes = ctx.spec.oversizeBytes ?? 2 * 1024 * 1024;
  if (oversizeBytes > 0 && writes.length > 0) {
    const big = `{"pad":"${'A'.repeat(oversizeBytes)}"}`;
    const target = writes[0];
    if (target !== undefined) {
      const actor = actorWithCap(ctx, target.capability);
      const allow = actor !== undefined ? (ctx.allowByActor.get(actor.id) ?? new Set<string>()) : new Set<string>();
      const req = buildReq(ctx, target.method, fillPath(target.path, actor?.ownParams ?? {}), actor?.authHeaders ?? {}, {}, big, target.keyed);
      await fire(ctx, `${target.method} ${target.path}`, 'oversize', 'oversize.json-body', actor?.id ?? 'anonymous', allow, req, oversizeOutcome);
    }
    if (ctx.spec.healthPath !== undefined) {
      const req = buildReq(ctx, 'GET', ctx.spec.healthPath, {});
      await fire(ctx, `GET ${ctx.spec.healthPath}`, 'oversize', 'oversize.still-serving', 'anonymous', new Set(), req, (a) => (
        a.status >= 200 && a.status < 300
          ? { vuln: false, reason: `serving (${a.status})`, severity: 'low' }
          : vulnerable(`unhealthy after oversize (${a.status})`, 'high')
      ));
    }
  }
}

/** Runs the full security probe suite against a loopback server described by `spec`. */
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
  const ctx: Ctx = {
    spec, routes, schemas: byRoute, components, scanner, state, capsByRole, allowByActor,
    concurrency: spec.concurrency ?? 8, timeoutMs: spec.timeoutMs ?? 10_000,
  };

  await sweepAuth(ctx);
  await sweepPrivesc(ctx);
  await sweepIdor(ctx);
  await sweepInputs(ctx);

  const faultKey = (f: DoorFault): string =>
    [f.family, f.payloadClass, f.route, f.actor, f.request.method, f.request.path, String(f.status), f.reason].join('\0');
  const faults = [...new Map(state.faults.map((f) => [faultKey(f), f])).values()]
    .toSorted((a, b) => faultKey(a).localeCompare(faultKey(b)));
  const leaks = faults.filter((f) => f.family === 'leak').length;
  const byFamily: Record<string, { readonly probes: number; readonly faults: number }> = {};
  for (const [fam, counts] of [...state.byFamily.entries()].toSorted(([a], [b]) => a.localeCompare(b))) {
    byFamily[fam] = { probes: counts.probes, faults: counts.faults };
  }
  return {
    schema: 'siso.door-tester/1',
    origin: spec.origin,
    verdict: leaks > 0 ? 'LEAK' : faults.length > 0 ? 'VULN_FOUND' : 'CLEAN',
    totals: { probes: state.probes, defended: state.probes - state.faults.length, faults: faults.length, leaks },
    byFamily,
    openapiErrors,
    faults,
  };
}

export function formatDoorReport(r: DoorReport): string {
  const lines: string[] = [
    `door-tester: ${r.verdict} on ${r.origin} `
      + `(${r.totals.probes} probes, ${r.totals.defended} defended, ${r.totals.faults} fault(s), ${r.totals.leaks} leak(s))`,
  ];
  for (const f of r.faults) {
    const hdrs = Object.entries(f.request.headers).toSorted(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}: ${v}`).join('; ');
    const bodyNote = f.request.body !== undefined ? ` body=${f.request.body.slice(0, 120)}` : '';
    lines.push(`FAULT [${f.severity}] ${f.payloadClass} (${f.route}) actor=${f.actor} status=${f.status}: ${f.reason}`);
    lines.push(`  request: ${f.request.method} ${f.request.path} headers={${hdrs}}${bodyNote}`);
  }
  return `${lines.join('\n')}\n`;
}
