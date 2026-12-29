// OpenAPI / route-table Principal x Route Authorization Matrix & Signature Timestamp Canonicality Gate.
// Compiles T0 Shard `bedrock.security.principal-route-matrix-and-sig-canonicality` (Score 90).
// Fails closed on:
//  (a) mutating route accessible to `anonymous` without explicit `x-public-reason`,
//  (b) tenant-scoped route missing `tenantParam` or ownership constraint (IDOR / BOLA),
//  (c) privileged route reachable by lower roles or violating explicit policy expectations,
//  (d) non-canonical webhook/signature timestamp boundaries (non-UTC, missing/wide replay window, unsigned timestamp).
import { isRecord } from '../contract/contract.api.ts';
import { finding } from './finding.ts';
import type { Finding } from './finding.ts';

export type PrincipalRole = 'anonymous' | 'member' | 'tenant_admin' | 'support' | 'system';
export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD' | 'OPTIONS';
export type SignatureTimestampFormat = 'iso-utc' | 'unix-seconds' | 'unix-ms' | 'local' | 'iso-offset' | 'rfc2822';

export const PRINCIPAL_ROLES: readonly PrincipalRole[] = ['anonymous', 'member', 'tenant_admin', 'support', 'system'];
export const HTTP_METHODS: readonly HttpMethod[] = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'];

export interface SignatureBoundaryPolicy {
  readonly timestampFormat: SignatureTimestampFormat;
  readonly maxReplayWindowSeconds: number;
  readonly clockSkewSeconds?: number;
  readonly timestampIncludedInMac?: boolean;
}

export interface RouteSpec {
  readonly method: HttpMethod;
  readonly path: string;
  readonly allowedRoles: readonly PrincipalRole[];
  readonly publicReason?: string;
  readonly tenantScoped?: boolean;
  readonly tenantParam?: string;
  readonly ownershipCheck?: string;
  readonly minRole?: PrincipalRole;
  readonly privileged?: boolean;
  readonly signature?: SignatureBoundaryPolicy;
}

export interface RouteExpectation {
  readonly method: HttpMethod;
  readonly path: string;
  readonly allow?: readonly PrincipalRole[];
  readonly deny?: readonly PrincipalRole[];
}

export interface SignatureSample {
  readonly route: string;
  readonly timestamp: string | number;
  readonly policy: SignatureBoundaryPolicy;
}

export interface PrincipalMatrixInput {
  readonly routes: readonly RouteSpec[];
  readonly expectations?: readonly RouteExpectation[];
  readonly signatureSamples?: readonly SignatureSample[];
  readonly nowMs?: number;
}

const MUTATING_METHODS: ReadonlySet<HttpMethod> = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
interface PrincipalProfile {
  readonly rank: number;
  readonly unauthenticated: boolean;
  readonly lowPrivilege: boolean;
  readonly systemOnly: boolean;
  readonly peerDomain: string;
}
const PRINCIPAL_PROFILES: Readonly<Record<PrincipalRole, PrincipalProfile>> = {
  anonymous: { rank: 0, unauthenticated: true, lowPrivilege: true, systemOnly: false, peerDomain: 'public' },
  member: { rank: 1, unauthenticated: false, lowPrivilege: true, systemOnly: false, peerDomain: 'tenant' },
  tenant_admin: { rank: 2, unauthenticated: false, lowPrivilege: false, systemOnly: false, peerDomain: 'tenant' },
  support: { rank: 2, unauthenticated: false, lowPrivilege: false, systemOnly: false, peerDomain: 'support' },
  system: { rank: 3, unauthenticated: false, lowPrivilege: false, systemOnly: true, peerDomain: 'system' },
};
const PRINCIPAL_BY_NAME: ReadonlyMap<string, PrincipalRole> = new Map(PRINCIPAL_ROLES.map((p) => [p, p]));
const CANONICAL_SIG_FORMATS: ReadonlySet<SignatureTimestampFormat> = new Set(['iso-utc', 'unix-seconds', 'unix-ms']);
const MAX_ALLOWED_REPLAY_SECONDS = 300;
const MAX_ALLOWED_SKEW_SECONDS = 60;
const CANONICAL_UTC_ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const CANONICAL_UNIX_STR = /^(?:0|[1-9]\d{0,15})$/;
const WEAK_PUBLIC_REASON = /^(?:todo|fixme|tbd|temp|test|none|n\/a|public|open|wip)$/i;
const TENANT_PATH_HINT = new RegExp(
  '/(?:tenants?|orgs?|organizations?|workspaces?|accounts?|projects?|invoices?|orders?|members?|users?)/'
    + '|\\{(?:tenantId|orgId|workspaceId|accountId|projectId|invoiceId|orderId|memberId|userId|id)\\}',
  'i',
);
const PRIVILEGED_PATH_HINT = /\/(?:admin|system|internal|impersonat|audit-logs?|api-keys?|billing\/plan|roles|permissions)\b/i;
const WEBHOOK_PATH_HINT = /\/webhooks?(?:\/|$)/i;
const NON_PATH_TENANT_PREFIX = /^(?:ctx|jwt|header):[a-zA-Z0-9._-]+$/;

const routeKey = (method: HttpMethod, path: string): string => `${method} ${path}`;

function parsePrincipalName(v: unknown): PrincipalRole | undefined {
  return typeof v === 'string' ? PRINCIPAL_BY_NAME.get(v) : undefined;
}

function isHttpMethod(v: string): v is HttpMethod {
  return (HTTP_METHODS as readonly string[]).includes(v);
}

function isCanonicalPublicReason(reason: string | undefined): boolean {
  const trimmed = reason?.trim() ?? '';
  return trimmed.length >= 4 && !WEAK_PUBLIC_REASON.test(trimmed);
}

function parseCanonicalUtcMs(iso: string): number | null {
  if (!CANONICAL_UTC_ISO.test(iso)) return null;
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return null;
  const roundTrip = new Date(ms).toISOString();
  if (roundTrip.slice(0, 10) !== iso.slice(0, 10)) return null;
  return ms;
}

/** Validates webhook/HMAC signature timestamp boundary policy (canonical UTC + replay window + signed timestamp). */
export function checkSignaturePolicy(policy: SignatureBoundaryPolicy, at: string): Finding[] {
  const out: Finding[] = [];
  if (!CANONICAL_SIG_FORMATS.has(policy.timestampFormat)) {
    out.push(
      finding(
        'identity/sig-non-canonical-format',
        `${at}.signature.timestampFormat`,
        `Signature timestamp format "${policy.timestampFormat}" is non-canonical or timezone-ambiguous.`,
        'Use canonical UTC format: "iso-utc", "unix-seconds", or "unix-ms".',
      ),
    );
  }
  if (
    !Number.isFinite(policy.maxReplayWindowSeconds)
    || policy.maxReplayWindowSeconds <= 0
    || policy.maxReplayWindowSeconds > MAX_ALLOWED_REPLAY_SECONDS
  ) {
    out.push(
      finding(
        'identity/sig-replay-window',
        `${at}.signature.maxReplayWindowSeconds`,
        `Replay window ${policy.maxReplayWindowSeconds}s is invalid or too wide (must be in (0, ${MAX_ALLOWED_REPLAY_SECONDS}] seconds).`,
        'Enforce a strict replay window <= 300 seconds and reject older signatures.',
      ),
    );
  }
  if (
    policy.clockSkewSeconds !== undefined
    && (!Number.isFinite(policy.clockSkewSeconds) || policy.clockSkewSeconds < 0 || policy.clockSkewSeconds > MAX_ALLOWED_SKEW_SECONDS)
  ) {
    out.push(
      finding(
        'identity/sig-clock-skew',
        `${at}.signature.clockSkewSeconds`,
        `Future clock skew tolerance ${policy.clockSkewSeconds}s is invalid (must be in [0, ${MAX_ALLOWED_SKEW_SECONDS}] seconds).`,
        'Bound future clock skew to <= 60 seconds.',
      ),
    );
  }
  if (policy.timestampIncludedInMac === false) {
    out.push(
      finding(
        'identity/sig-timestamp-unsigned',
        `${at}.signature.timestampIncludedInMac`,
        'Signature verification does not bind the timestamp into the MAC/signature payload.',
        'Compute HMAC/signature over canonical "<timestamp>.<raw-body>" so timestamps cannot be forged.',
      ),
    );
  }
  return out;
}

/** Verifies an individual signature timestamp sample against canonical UTC and replay/skew boundaries. */
export function verifySignatureTimestamp(
  timestamp: string | number,
  nowMs: number,
  policy: SignatureBoundaryPolicy,
  at = 'signature',
): Finding[] {
  const out = checkSignaturePolicy(policy, at);
  if (!CANONICAL_SIG_FORMATS.has(policy.timestampFormat)) return out;

  let tsMs: number | null = null;
  if (policy.timestampFormat === 'iso-utc') {
    if (typeof timestamp !== 'string') {
      out.push(
        finding(
          'identity/sig-non-utc-timestamp',
          at,
          'Expected canonical UTC ISO-8601 string ending in "Z", got non-string timestamp.',
          'Transmit canonical UTC ISO-8601 timestamps ending with "Z".',
        ),
      );
      return out;
    }
    tsMs = parseCanonicalUtcMs(timestamp);
    if (tsMs === null) {
      out.push(
        finding(
          'identity/sig-non-utc-timestamp',
          at,
          `Signature timestamp "${timestamp}" is not canonical UTC ISO-8601 ("...Z").`,
          'Reject offset/local timestamps and require strict UTC ISO-8601 ending in "Z".',
        ),
      );
      return out;
    }
  } else {
    const rawNum = typeof timestamp === 'number'
      ? (Number.isSafeInteger(timestamp) && timestamp >= 0 ? timestamp : null)
      : (CANONICAL_UNIX_STR.test(timestamp) ? Number(timestamp) : null);
    if (rawNum === null || !Number.isSafeInteger(rawNum)) {
      out.push(
        finding(
          'identity/sig-non-canonical-timestamp',
          at,
          `Signature timestamp "${String(timestamp)}" is not a canonical non-negative integer for ${policy.timestampFormat}.`,
          'Accept only canonical base-10 non-negative integer epoch timestamps without whitespace or leading zeros.',
        ),
      );
      return out;
    }
    tsMs = policy.timestampFormat === 'unix-seconds' ? rawNum * 1000 : rawNum;
  }

  const maxAgeMs = policy.maxReplayWindowSeconds * 1000;
  const maxSkewMs = (policy.clockSkewSeconds ?? 30) * 1000;
  if (Number.isFinite(maxAgeMs) && maxAgeMs > 0 && nowMs - tsMs > maxAgeMs) {
    out.push(
      finding(
        'identity/sig-replay-expired',
        at,
        `Signature timestamp is ${Math.floor((nowMs - tsMs) / 1000)}s old (max replay window ${policy.maxReplayWindowSeconds}s).`,
        'Reject stale webhook/signed requests outside the replay window.',
      ),
    );
  }
  if (Number.isFinite(maxSkewMs) && maxSkewMs >= 0 && tsMs - nowMs > maxSkewMs) {
    out.push(
      finding(
        'identity/sig-future-skew',
        at,
        `Signature timestamp is ${Math.floor((tsMs - nowMs) / 1000)}s in the future (max skew ${policy.clockSkewSeconds ?? 30}s).`,
        'Reject future-dated timestamps beyond allowed clock skew.',
      ),
    );
  }
  return out;
}

function isSystemOnly(principals: readonly PrincipalRole[]): boolean {
  if (principals.length === 0) return false;
  for (const p of principals) {
    if (!PRINCIPAL_PROFILES[p].systemOnly) return false;
  }
  return true;
}

function hasUnauthenticated(principals: readonly PrincipalRole[]): boolean {
  for (const p of principals) {
    if (PRINCIPAL_PROFILES[p].unauthenticated) return true;
  }
  return false;
}

function checkTenantIsolation(route: RouteSpec, at: string): Finding[] {
  const out: Finding[] = [];
  const systemOnly = isSystemOnly(route.allowedRoles);
  const inferredTenant = TENANT_PATH_HINT.test(route.path);
  const isTenantScoped = route.tenantScoped === true || (route.tenantScoped !== false && inferredTenant && !systemOnly);
  if (!isTenantScoped) return out;

  const tenantParam = route.tenantParam?.trim() ?? '';
  if (tenantParam.length === 0) {
    out.push(
      finding(
        'identity/matrix-missing-tenant-param',
        at,
        `Tenant-scoped route "${at}" declares no tenantParam (IDOR/BOLA risk).`,
        'Bind tenant scope explicitly via tenantParam (path parameter like "tenantId" or "ctx:tenantId"/"jwt:tenant_id").',
      ),
    );
  } else if (!route.path.includes(`{${tenantParam}}`) && !NON_PATH_TENANT_PREFIX.test(tenantParam)) {
    out.push(
      finding(
        'identity/matrix-invalid-tenant-param',
        at,
        `Route "${at}" tenantParam "${tenantParam}" is neither a path parameter {${tenantParam}} nor a ctx:/jwt:/header: binding.`,
        'Match tenantParam to a path parameter or prefix with ctx:/jwt:/header:.',
      ),
    );
  }

  if ((route.ownershipCheck?.trim() ?? '').length === 0) {
    out.push(
      finding(
        'identity/matrix-missing-ownership',
        at,
        `Tenant-scoped route "${at}" has no ownershipCheck constraint (BOLA/IDOR risk).`,
        'Declare and enforce an ownership predicate (e.g. "resource.tenantId === principal.tenantId").',
      ),
    );
  }

  const allowsUnauth = hasUnauthenticated(route.allowedRoles);
  if (allowsUnauth && !isCanonicalPublicReason(route.publicReason)) {
    out.push(
      finding(
        'identity/matrix-anon-tenant-route',
        at,
        `Tenant-scoped route "${at}" permits anonymous access without a valid x-public-reason.`,
        'Remove anonymous access or document and verify a signed/public token justification in x-public-reason.',
      ),
    );
  }
  return out;
}

function checkRouteRoles(route: RouteSpec, at: string): Finding[] {
  const out: Finding[] = [];
  if (route.allowedRoles.length === 0) {
    out.push(
      finding(
        'identity/matrix-missing-auth',
        at,
        `Route "${at}" declares no allowedRoles (fail-closed auth matrix requires explicit principals).`,
        'Declare allowedRoles explicitly on every route.',
      ),
    );
    return out;
  }

  const allowsAnon = hasUnauthenticated(route.allowedRoles);
  if (MUTATING_METHODS.has(route.method) && allowsAnon && !isCanonicalPublicReason(route.publicReason)) {
    out.push(
      finding(
        'identity/matrix-anon-mutation',
        at,
        `Mutating route "${at}" allows anonymous access without an explicit non-placeholder x-public-reason.`,
        'Require authentication or add a concrete x-public-reason (e.g. "oauth-token-exchange", "stripe-webhook-hmac").',
      ),
    );
  }

  if (allowsAnon && (WEBHOOK_PATH_HINT.test(route.path) || /webhook/i.test(route.publicReason ?? '')) && route.signature === undefined) {
    out.push(
      finding(
        'identity/matrix-unsigned-webhook',
        at,
        `Public webhook route "${at}" has no signature timestamp/replay boundary policy.`,
        'Attach a canonical UTC signature & replay-window policy to every public webhook route.',
      ),
    );
  }

  if (route.minRole !== undefined) {
    const requiredProfile = PRINCIPAL_PROFILES[route.minRole];
    for (const principal of route.allowedRoles) {
      const profile = PRINCIPAL_PROFILES[principal];
      const peerMismatch = profile.rank === requiredProfile.rank && profile.peerDomain !== requiredProfile.peerDomain;
      if (profile.rank < requiredProfile.rank || peerMismatch) {
        out.push(
          finding(
            'identity/matrix-role-escalation',
            at,
            `Route "${at}" requires minRole "${route.minRole}" but allows lower/unrelated principal "${principal}".`,
            `Remove "${principal}" from allowedRoles for "${at}".`,
          ),
        );
      }
    }
  }

  const isPrivileged = route.privileged === true || (route.privileged !== false && PRIVILEGED_PATH_HINT.test(route.path));
  if (isPrivileged) {
    for (const principal of route.allowedRoles) {
      if (PRINCIPAL_PROFILES[principal].lowPrivilege) {
        out.push(
          finding(
            'identity/matrix-privileged-leak',
            at,
            `Privileged route "${at}" is reachable by low-privilege principal "${principal}".`,
            'Restrict privileged routes to tenant_admin, support, or system principals.',
          ),
        );
      }
    }
  }

  if (route.signature !== undefined) {
    out.push(...checkSignaturePolicy(route.signature, at));
  }
  return out;
}

/** Extracts RouteSpec rows from an OpenAPI 3.x JSON document (`paths` + `x-allowed-roles` / `x-*` extensions). */
export function extractRoutesFromOpenApi(doc: unknown): { readonly routes: RouteSpec[]; readonly findings: Finding[] } {
  if (!isRecord(doc) || !isRecord(doc['paths'])) {
    return {
      routes: [],
      findings: [
        finding(
          'identity/matrix-openapi-invalid',
          'openapi',
          'OpenAPI document must contain a "paths" object.',
          'Provide a valid OpenAPI 3.x JSON spec.',
        ),
      ],
    };
  }
  const hasGlobalSecurity = Array.isArray(doc['security']) && doc['security'].length > 0;
  const routes: RouteSpec[] = [];
  const findings: Finding[] = [];

  for (const [path, pathItem] of Object.entries(doc['paths'])) {
    if (!isRecord(pathItem)) continue;
    for (const [rawMethod, rawOp] of Object.entries(pathItem)) {
      const upper = rawMethod.toUpperCase();
      if (!isHttpMethod(upper) || !isRecord(rawOp)) continue;
      const at = routeKey(upper, path);
      const rawRoles = rawOp['x-allowed-roles'] ?? rawOp['x-roles'];
      let allowedRoles: PrincipalRole[] = [];
      if (Array.isArray(rawRoles)) {
        for (const entry of rawRoles) {
          const parsed = parsePrincipalName(entry);
          if (parsed !== undefined) allowedRoles.push(parsed);
          else {
            findings.push(
              finding(
                'identity/matrix-unknown-role',
                at,
                `Unknown principal "${JSON.stringify(entry)}" in OpenAPI x-allowed-roles.`,
                `Use principals from: ${PRINCIPAL_ROLES.join(', ')}.`,
              ),
            );
          }
        }
      } else if (Array.isArray(rawOp['security']) && rawOp['security'].length === 0) {
        allowedRoles = ['anonymous'];
      } else if (!hasGlobalSecurity && rawOp['security'] === undefined) {
        allowedRoles = ['anonymous'];
      }

      const minRoleRaw = rawOp['x-min-role'];
      let minRole: PrincipalRole | undefined;
      if (minRoleRaw !== undefined) {
        const parsedMin = parsePrincipalName(minRoleRaw);
        if (parsedMin !== undefined) minRole = parsedMin;
        else {
          findings.push(
            finding(
              'identity/matrix-unknown-role',
              at,
              `Unknown x-min-role ${JSON.stringify(minRoleRaw)}.`,
              `Use principals from: ${PRINCIPAL_ROLES.join(', ')}.`,
            ),
          );
        }
      }

      const sigRaw = rawOp['x-signature'];
      let signature: SignatureBoundaryPolicy | undefined;
      if (isRecord(sigRaw)) {
        const fmt = typeof sigRaw['timestampFormat'] === 'string' ? sigRaw['timestampFormat'] : 'local';
        const win = typeof sigRaw['maxReplayWindowSeconds'] === 'number' ? sigRaw['maxReplayWindowSeconds'] : 0;
        const skew = typeof sigRaw['clockSkewSeconds'] === 'number' ? sigRaw['clockSkewSeconds'] : undefined;
        const inMac = typeof sigRaw['timestampIncludedInMac'] === 'boolean' ? sigRaw['timestampIncludedInMac'] : undefined;
        signature = {
          timestampFormat: fmt as SignatureTimestampFormat,
          maxReplayWindowSeconds: win,
          ...(skew !== undefined ? { clockSkewSeconds: skew } : {}),
          ...(inMac !== undefined ? { timestampIncludedInMac: inMac } : {}),
        };
      }

      routes.push({
        method: upper,
        path,
        allowedRoles,
        ...(typeof rawOp['x-public-reason'] === 'string' ? { publicReason: rawOp['x-public-reason'] } : {}),
        ...(typeof rawOp['x-tenant-scoped'] === 'boolean' ? { tenantScoped: rawOp['x-tenant-scoped'] } : {}),
        ...(typeof rawOp['x-tenant-param'] === 'string' ? { tenantParam: rawOp['x-tenant-param'] } : {}),
        ...(typeof rawOp['x-ownership-check'] === 'string' ? { ownershipCheck: rawOp['x-ownership-check'] } : {}),
        ...(minRole !== undefined ? { minRole } : {}),
        ...(typeof rawOp['x-privileged'] === 'boolean' ? { privileged: rawOp['x-privileged'] } : {}),
        ...(signature !== undefined ? { signature } : {}),
      });
    }
  }
  return { routes, findings };
}

/** Evaluates a principal x route authorization matrix plus explicit expectations and optional signature samples. */
export function checkPrincipalRouteMatrix(input: PrincipalMatrixInput): Finding[] {
  const out: Finding[] = [];
  const byKey = new Map<string, RouteSpec>();

  for (const route of input.routes) {
    const key = routeKey(route.method, route.path);
    if (byKey.has(key)) {
      out.push(
        finding(
          'identity/matrix-duplicate-route',
          key,
          `Duplicate route declaration "${key}" creates ambiguous authorization precedence.`,
          'Deduplicate routes so each method + path has one authoritative authorization rule.',
        ),
      );
    }
    byKey.set(key, route);
    out.push(...checkRouteRoles(route, key));
    out.push(...checkTenantIsolation(route, key));
  }

  for (const exp of input.expectations ?? []) {
    const key = routeKey(exp.method, exp.path);
    const actual = byKey.get(key);
    if (actual === undefined) {
      out.push(
        finding(
          'identity/matrix-missing-route',
          key,
          `Expected route "${key}" is absent from the OpenAPI/route-table spec.`,
          'Add the route to the spec or update policy expectations.',
        ),
      );
      continue;
    }
    const allowedSet = new Set(actual.allowedRoles);
    for (const deniedRole of exp.deny ?? []) {
      if (allowedSet.has(deniedRole)) {
        out.push(
          finding(
            'identity/matrix-policy-leak',
            key,
            `Policy expects role "${deniedRole}" to be DENIED on "${key}", but route allows it.`,
            `Revoke "${deniedRole}" access on "${key}".`,
          ),
        );
      }
    }
    for (const mustAllow of exp.allow ?? []) {
      if (!allowedSet.has(mustAllow)) {
        out.push(
          finding(
            'identity/matrix-policy-drift',
            key,
            `Policy expects role "${mustAllow}" to be ALLOWED on "${key}", but route omits it.`,
            `Grant "${mustAllow}" on "${key}" or revise the expectation.`,
          ),
        );
      }
    }
  }

  const nowMs = input.nowMs ?? Date.now();
  for (const sample of input.signatureSamples ?? []) {
    out.push(...verifySignatureTimestamp(sample.timestamp, nowMs, sample.policy, sample.route));
  }
  return out;
}
