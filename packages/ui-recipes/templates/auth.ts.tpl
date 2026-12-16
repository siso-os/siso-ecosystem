// Better Auth -> EDG actor adapter. The Better Auth server instance stays in the host app, configured
// with its secret from the environment (never in source), e.g.
//   betterAuth({ secret: requireAuthSecret(process.env), trustedOrigins, session: { additionalFields: {
//     tenantId: { type: "string" }, tenantEpoch: { type: "number" } } } })
// This module reads the session through an injected getSession, then enforces: session cookie,
// CSRF on unsafe methods (exact Origin + double-submit token), expiry, tenant epoch (bump it to revoke
// every session of a tenant) and an explicit role -> tier map (unmapped roles are refused).
import { ANONYMOUS_TIER, TIERS, can } from "./types.ts";
import type { Capability, Tier } from "./types.ts";

/** The EDG actor (structurally identical to the EDG http-runtime Actor). */
export interface Actor {
  readonly tier: string;
  readonly tenantId: string;
  readonly subjectId: string | null;
  readonly teamId: string | null;
  readonly assignedIds: readonly string[];
}
/** The subset of Better Auth's `auth.api.getSession({ headers })` result this adapter reads. */
export interface BetterAuthSession {
  readonly session: {
    readonly id: string;
    readonly userId: string;
    readonly expiresAt: Date | string;
    readonly tenantId?: string | null;
    readonly tenantEpoch?: number | null;
  };
  readonly user: { readonly id: string; readonly role?: string | null };
}
export interface HeaderBag { get(name: string): string | null }
export interface AuthRequest { readonly method: string; readonly headers: HeaderBag }
export interface AuthAdapterConfig {
  readonly getSession: (headers: HeaderBag) => Promise<BetterAuthSession | null>;
  readonly tenantEpoch: (tenantId: string) => Promise<number>;
  /** Exact origins allowed to send state-changing requests. */
  readonly trustedOrigins: readonly string[];
  /** Better Auth role -> EDG tier. */
  readonly roleToTier: { readonly [role: string]: Tier };
  readonly anonymousTenant?: (req: AuthRequest) => string | null;
  readonly cookiePrefix?: string;
  readonly now?: () => number;
}
export type AuthResult =
  | { readonly ok: true; readonly actor: Actor }
  | { readonly ok: false; readonly status: 401 | 403; readonly code: string };

export const SECRET_ENV_NAME = "BETTER_AUTH_SECRET";
const UNSAFE = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const ORIGIN = /^https:\/\/[a-z0-9.-]+(:\d+)?$|^http:\/\/localhost(:\d+)?$/;

/** The auth secret comes from the environment only; refuse to start without a strong one. */
export function requireAuthSecret(env: { readonly [k: string]: string | undefined }): string {
  const v = env[SECRET_ENV_NAME];
  if (v === undefined || v.length < 32) throw new Error(`${SECRET_ENV_NAME} must be set (at least 32 characters); it is never hardcoded`);
  return v;
}

export function readCookie(header: string | null, name: string): string | null {
  for (const part of (header ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) {
      try {
        return decodeURIComponent(part.slice(i + 1).trim());
      } catch {
        return null;
      }
    }
  }
  return null;
}

/** Length-checked, constant-time string comparison for tokens. */
export function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export function isTier(t: string): t is Tier {
  return TIERS.some((x) => x === t);
}

const deny = (status: 401 | 403, code: string): AuthResult => ({ ok: false, status, code });

export function createAuthAdapter(cfg: AuthAdapterConfig) {
  for (const [role, tier] of Object.entries(cfg.roleToTier)) {
    if (!isTier(tier) || tier === ANONYMOUS_TIER) throw new Error(`role ${role} maps to ${tier}, which is not an authenticated tier`);
  }
  for (const o of cfg.trustedOrigins) if (!ORIGIN.test(o)) throw new Error(`trusted origin ${o} must be an exact https origin`);
  const prefix = cfg.cookiePrefix ?? "better-auth";
  const now = cfg.now ?? Date.now;
  const cookie = (cookies: string | null, name: string): string | null =>
    readCookie(cookies, `__Secure-${prefix}.${name}`) ?? readCookie(cookies, `${prefix}.${name}`);

  async function resolveActor(req: AuthRequest): Promise<AuthResult> {
    const cookies = req.headers.get("cookie");
    if (cookie(cookies, "session_token") === null) {
      const tenant = ANONYMOUS_TIER === null ? null : cfg.anonymousTenant?.(req) ?? null;
      if (ANONYMOUS_TIER === null || tenant === null) return deny(401, "unauthenticated");
      return { ok: true, actor: { tier: ANONYMOUS_TIER, tenantId: tenant, subjectId: null, teamId: null, assignedIds: [] } };
    }
    if (UNSAFE.has(req.method.toUpperCase())) {
      const origin = req.headers.get("origin");
      if (origin === null || !cfg.trustedOrigins.includes(origin)) return deny(403, "csrf_origin");
      const header = req.headers.get("x-csrf-token");
      const token = cookie(cookies, "csrf_token");
      if (header === null || token === null || !safeEqual(header, token)) return deny(403, "csrf_token");
    }
    const s = await cfg.getSession(req.headers);
    if (s === null) return deny(401, "unauthenticated");
    const exp = typeof s.session.expiresAt === "string" ? Date.parse(s.session.expiresAt) : s.session.expiresAt.getTime();
    if (!Number.isFinite(exp) || exp <= now()) return deny(401, "session_expired");
    const tenantId = s.session.tenantId ?? null;
    if (tenantId === null) return deny(403, "no_tenant");
    if (s.session.tenantEpoch !== (await cfg.tenantEpoch(tenantId))) return deny(401, "session_revoked");
    const role = s.user.role ?? "";
    const tier = Object.hasOwn(cfg.roleToTier, role) ? cfg.roleToTier[role] : undefined;
    if (tier === undefined) return deny(403, "role_not_mapped");
    return { ok: true, actor: { tier, tenantId, subjectId: s.user.id, teamId: null, assignedIds: [] } };
  }

  return {
    resolveActor,
    can: (actor: Actor, cap: Capability): boolean => isTier(actor.tier) && can(actor.tier, cap),
  };
}

/** Plug one request's resolved actor into an EDG handler's HandlerDeps.authenticate. */
export function authenticateAs(actor: Actor): () => Actor {
  return () => actor;
}
