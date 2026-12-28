// Defensive multi-principal x route authorization and tenant-isolation access-matrix verifier over local loopback HTTP.
// Fails closed on: denied principal receiving 2xx, HTTP 429 masquerading as authorization denial, server 5xx errors,
// missing principal policies, cross-tenant canary leaks (raw/URI/base64/base64url via LeakScanner), credential leaks,
// and accepted malformed request-body boundary samples.
import { LeakScanner, type LeakFinding } from './leak-scanner.ts';
import type { OracleHeaders } from './oracles.ts';
import { sampleBoundaryCases, type BoundarySampleKind, type JsonSchema, type SchemaSampleOptions } from './schema-samples.ts';

export type StandardPrincipal = 'anonymous' | 'member' | 'admin' | 'other-tenant';
export const STANDARD_PRINCIPALS: readonly StandardPrincipal[] = ['anonymous', 'member', 'admin', 'other-tenant'];
export const DEFAULT_DENY_STATUSES: readonly number[] = [401, 403];
export const DEFAULT_TIMEOUT_MS = 5_000;

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD' | 'OPTIONS';
export type PolicyDecision = 'allow' | 'deny';
export type AccessViolationCode =
  | 'MISSING_POLICY' | 'DENIED_PRINCIPAL_ALLOWED' | 'HTTP_429_MASQUERADE' | 'UNEXPECTED_STATUS' | 'SERVER_ERROR'
  | 'TENANT_CANARY_LEAK' | 'CREDENTIAL_LEAK' | 'FORBIDDEN_MARKER_LEAK' | 'MISSING_REQUIRED_MARKER'
  | 'SCHEMA_BOUNDARY_ACCEPTED' | 'TRANSPORT_ERROR';

export interface AllowExpectation {
  readonly decision: 'allow'; readonly expectedStatuses?: readonly number[];
  readonly requiredMarkers?: readonly string[]; readonly forbiddenMarkers?: readonly string[];
}
export interface DenyExpectation { readonly decision: 'deny'; readonly expectedStatuses?: readonly number[]; readonly forbiddenMarkers?: readonly string[] }
export type AccessExpectation = AllowExpectation | DenyExpectation;
export interface AccessPrincipal {
  readonly id: string; readonly tenantId?: string; readonly headers?: Readonly<Record<string, string>>; readonly description?: string;
}
export interface AccessRouteSpec {
  readonly id: string; readonly method: HttpMethod; readonly path: string; readonly resourceTenantId?: string;
  readonly headers?: Readonly<Record<string, string>>; readonly body?: unknown; readonly requestSchema?: JsonSchema;
  readonly policy: Readonly<Record<string, AccessExpectation>>; readonly forbiddenCanaries?: readonly string[];
}
export interface AccessViolation { readonly code: AccessViolationCode; readonly message: string; readonly leakFindings?: readonly LeakFinding[] }
export interface AccessCellResult {
  readonly routeId: string; readonly method: HttpMethod; readonly path: string; readonly principalId: string; readonly tenantId?: string;
  readonly decision: PolicyDecision | 'unlisted'; readonly status: number; readonly passed: boolean; readonly violations: readonly AccessViolation[];
}
export interface SchemaBoundaryCellResult {
  readonly routeId: string; readonly method: HttpMethod; readonly path: string; readonly principalId: string; readonly sampleId: string;
  readonly sampleKind: BoundarySampleKind; readonly fieldPath: string; readonly status: number; readonly passed: boolean;
  readonly violations: readonly AccessViolation[];
}
export interface AccessMatrixConfig {
  readonly baseUrl: string; readonly principals: readonly AccessPrincipal[]; readonly routes: readonly AccessRouteSpec[];
  readonly tenantCanaries?: Readonly<Record<string, readonly string[]>>; readonly scanCredentials?: boolean;
  readonly verifySchemaBoundaries?: boolean; readonly timeoutMs?: number; readonly fetchImpl?: typeof fetch;
  readonly schemaOptions?: SchemaSampleOptions;
}
export interface AccessMatrixReport {
  readonly passed: boolean; readonly totalCells: number; readonly failedCells: number;
  readonly totalSchemaChecks: number; readonly failedSchemaChecks: number;
  readonly cells: readonly AccessCellResult[]; readonly schemaChecks: readonly SchemaBoundaryCellResult[];
  readonly failures: readonly (AccessCellResult | SchemaBoundaryCellResult)[];
}
export interface EvaluateAccessInput {
  readonly expectation: AccessExpectation; readonly status: number; readonly body: string; readonly headers: OracleHeaders;
  readonly forbiddenCanaries: readonly string[]; readonly scanCredentials?: boolean;
}

/** Refuse any non-loopback target URL so the defensive verifier can only probe local test servers. */
export function assertLoopbackBaseUrl(rawUrl: string): URL {
  let parsed: URL;
  try { parsed = new URL(rawUrl); } catch { throw new Error(`access-matrix: invalid baseUrl "${rawUrl}"`); }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`access-matrix: unsupported protocol "${parsed.protocol}" (expected http: or https:)`);
  }
  const host = parsed.hostname.toLowerCase();
  if (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1' && host !== '[::1]') {
    throw new Error(`access-matrix: refusing non-loopback host "${host}"`);
  }
  return parsed;
}

/** Collect every cross-tenant canary forbidden for `principal` on `route`. */
export function collectForbiddenCanaries(
  principal: AccessPrincipal, route: AccessRouteSpec, tenantCanaries?: Readonly<Record<string, readonly string[]>>,
): readonly string[] {
  const out = new Set<string>();
  if (tenantCanaries !== undefined) {
    for (const [tenantId, tokens] of Object.entries(tenantCanaries)) {
      if (principal.tenantId === undefined || tenantId !== principal.tenantId) {
        for (const token of tokens) if (token.length > 0) out.add(token);
      }
    }
  }
  const expectation = Object.hasOwn(route.policy, principal.id) ? route.policy[principal.id] : undefined;
  const crossesTenant = route.resourceTenantId !== undefined && route.resourceTenantId !== principal.tenantId;
  if (route.forbiddenCanaries !== undefined && (expectation?.decision === 'deny' || crossesTenant)) {
    for (const token of route.forbiddenCanaries) if (token.length > 0) out.add(token);
  }
  return [...out];
}

function scanLeaks(body: string, headers: OracleHeaders, canaries: readonly string[], scanCreds: boolean): readonly AccessViolation[] {
  const result = new LeakScanner({ canaries }).scan({ body, headers });
  if (result.clean) return [];
  const violations: AccessViolation[] = [];
  const canaryHits = result.findings.filter((f) => f.code === 'CANARY_LEAK');
  const credHits = result.findings.filter((f) => f.code !== 'CANARY_LEAK');
  if (canaryHits.length > 0) {
    violations.push({
      code: 'TENANT_CANARY_LEAK', message: `cross-tenant canary leaked (${canaryHits.length} finding(s), values withheld)`, leakFindings: canaryHits,
    });
  }
  if (scanCreds && credHits.length > 0) {
    violations.push({ code: 'CREDENTIAL_LEAK', message: `credential pattern leaked (${credHits.length} finding(s), values withheld)`, leakFindings: credHits });
  }
  return violations;
}

/** Pure fail-closed evaluator for one principal x route HTTP response. */
export function evaluateAccessResponse(input: EvaluateAccessInput): readonly AccessViolation[] {
  const violations: AccessViolation[] = [...scanLeaks(input.body, input.headers, input.forbiddenCanaries, input.scanCredentials ?? true)];
  const { expectation, status, body } = input;
  if (status === 429) {
    violations.push({ code: 'HTTP_429_MASQUERADE', message: `HTTP 429 cannot satisfy a "${expectation.decision}" authorization policy` });
  } else if (status >= 500) {
    violations.push({ code: 'SERVER_ERROR', message: `server returned HTTP ${status} during "${expectation.decision}" evaluation` });
  } else if (expectation.decision === 'deny') {
    if (status >= 200 && status < 300) {
      violations.push({ code: 'DENIED_PRINCIPAL_ALLOWED', message: `denied principal received HTTP ${status} instead of refusal` });
    } else {
      const allowed = (expectation.expectedStatuses ?? DEFAULT_DENY_STATUSES).filter((c) => c !== 429 && (c < 200 || c >= 300));
      if (!allowed.includes(status)) {
        violations.push({ code: 'UNEXPECTED_STATUS', message: `denied principal received HTTP ${status} (expected [${allowed.join(', ')}])` });
      }
    }
  } else if (expectation.expectedStatuses !== undefined && !expectation.expectedStatuses.includes(status)) {
    const exp = expectation.expectedStatuses.join(', ');
    violations.push({ code: 'UNEXPECTED_STATUS', message: `allowed principal received HTTP ${status} (expected [${exp}])` });
  } else if (expectation.expectedStatuses === undefined && (status < 200 || status >= 300)) {
    violations.push({ code: 'UNEXPECTED_STATUS', message: `allowed principal received HTTP ${status} (expected 2xx)` });
  }
  for (const [idx, m] of (expectation.forbiddenMarkers ?? []).entries()) {
    if (m.length > 0 && body.includes(m)) {
      violations.push({ code: 'FORBIDDEN_MARKER_LEAK', message: `forbidden marker #${idx + 1} appeared in response (len=${m.length}, value withheld)` });
    }
  }
  if (expectation.decision === 'allow') {
    for (const [idx, m] of (expectation.requiredMarkers ?? []).entries()) {
      if (m.length > 0 && !body.includes(m)) violations.push({ code: 'MISSING_REQUIRED_MARKER', message: `required marker #${idx + 1} missing` });
    }
  }
  return violations;
}

type ProbeOutcome = { readonly ok: true; readonly status: number; readonly body: string; readonly headers: OracleHeaders }
  | { readonly ok: false; readonly message: string };

async function sendProbe(
  fetchImpl: typeof fetch, base: URL, method: HttpMethod, path: string, headers: Readonly<Record<string, string>>, body: unknown, timeoutMs: number,
): Promise<ProbeOutcome> {
  const reqHeaders: Record<string, string> = { ...headers };
  let payload: string | undefined;
  if (body !== undefined && method !== 'GET' && method !== 'HEAD') {
    payload = typeof body === 'string' ? body : JSON.stringify(body);
    if (typeof body !== 'string' && !Object.keys(reqHeaders).some((k) => k.toLowerCase() === 'content-type')) {
      reqHeaders['content-type'] = 'application/json';
    }
  }
  try {
    const res = await fetchImpl(new URL(path, base), {
      method, headers: reqHeaders, ...(payload !== undefined ? { body: payload } : {}), redirect: 'manual', signal: AbortSignal.timeout(timeoutMs),
    });
    const outHeaders: Record<string, string> = {};
    for (const [k, v] of res.headers.entries()) outHeaders[k] = v;
    return { ok: true, status: res.status, body: await res.text(), headers: outHeaders };
  } catch (error: unknown) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
}

function evaluateSchemaProbe(
  probe: ProbeOutcome, sample: { readonly id: string; readonly description: string; readonly expectedStatuses: readonly number[] },
  canaries: readonly string[], scanCreds: boolean,
): readonly AccessViolation[] {
  if (!probe.ok) return [{ code: 'TRANSPORT_ERROR', message: `schema probe HTTP request failed: ${probe.message}` }];
  const violations: AccessViolation[] = [...scanLeaks(probe.body, probe.headers, canaries, scanCreds)];
  if (probe.status === 429) violations.push({ code: 'HTTP_429_MASQUERADE', message: `schema probe "${sample.id}" received HTTP 429` });
  else if (probe.status >= 500) violations.push({ code: 'SERVER_ERROR', message: `schema probe "${sample.id}" returned HTTP ${probe.status}` });
  else if (!sample.expectedStatuses.includes(probe.status)) {
    violations.push({ code: 'SCHEMA_BOUNDARY_ACCEPTED', message: `schema probe "${sample.id}" (${sample.description}) returned HTTP ${probe.status}` });
  }
  return violations;
}

/** Execute the full multi-principal x route authorization, tenant-isolation, and schema-boundary matrix over loopback HTTP. */
export async function runAccessMatrix(config: AccessMatrixConfig): Promise<AccessMatrixReport> {
  const base = assertLoopbackBaseUrl(config.baseUrl), fetchImpl = config.fetchImpl ?? globalThis.fetch;
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS, scanCreds = config.scanCredentials ?? true;
  const cells: AccessCellResult[] = [], schemaChecks: SchemaBoundaryCellResult[] = [];
  for (const route of config.routes) {
    for (const principal of config.principals) {
      const tenantPart = principal.tenantId !== undefined ? { tenantId: principal.tenantId } : {};
      const expectation = Object.hasOwn(route.policy, principal.id) ? route.policy[principal.id] : undefined;
      if (expectation === undefined) {
        cells.push({
          routeId: route.id, method: route.method, path: route.path, principalId: principal.id, ...tenantPart, decision: 'unlisted', status: 0, passed: false,
          violations: [{ code: 'MISSING_POLICY', message: `principal "${principal.id}" has no policy on route "${route.id}" (fail closed)` }],
        });
        continue;
      }
      const probe = await sendProbe(fetchImpl, base, route.method, route.path, { ...route.headers, ...principal.headers }, route.body, timeoutMs);
      const violations: readonly AccessViolation[] = probe.ok
        ? evaluateAccessResponse({
          expectation, status: probe.status, body: probe.body, headers: probe.headers,
          forbiddenCanaries: collectForbiddenCanaries(principal, route, config.tenantCanaries), scanCredentials: scanCreds,
        })
        : [{ code: 'TRANSPORT_ERROR', message: `loopback HTTP request failed: ${probe.message}` }];
      cells.push({
        routeId: route.id, method: route.method, path: route.path, principalId: principal.id, ...tenantPart,
        decision: expectation.decision, status: probe.ok ? probe.status : 0, passed: violations.length === 0, violations,
      });
    }
    if ((config.verifySchemaBoundaries ?? true) && route.requestSchema !== undefined) {
      const allowed = config.principals.find((p) => Object.hasOwn(route.policy, p.id) && route.policy[p.id]?.decision === 'allow');
      if (allowed === undefined) continue;
      const canaries = collectForbiddenCanaries(allowed, route, config.tenantCanaries);
      const headers: Record<string, string> = { ...route.headers, ...allowed.headers, 'content-type': 'application/json' };
      for (const sample of sampleBoundaryCases(route.requestSchema, config.schemaOptions)) {
        const probe = await sendProbe(fetchImpl, base, route.method, route.path, headers, sample.value, timeoutMs);
        const violations = evaluateSchemaProbe(probe, sample, canaries, scanCreds);
        schemaChecks.push({
          routeId: route.id, method: route.method, path: route.path, principalId: allowed.id, sampleId: sample.id, sampleKind: sample.kind,
          fieldPath: sample.path, status: probe.ok ? probe.status : 0, passed: violations.length === 0, violations,
        });
      }
    }
  }
  const failedCellList = cells.filter((c) => !c.passed), failedSchemaList = schemaChecks.filter((s) => !s.passed);
  const failures: (AccessCellResult | SchemaBoundaryCellResult)[] = [...failedCellList, ...failedSchemaList];
  return {
    passed: failures.length === 0, totalCells: cells.length, failedCells: failedCellList.length,
    totalSchemaChecks: schemaChecks.length, failedSchemaChecks: failedSchemaList.length, cells, schemaChecks, failures,
  };
}
