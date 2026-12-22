// EDG HTTP runtime (copied verbatim by emit-http.ts; zero imports beyond node:crypto; EDG-GUARD: checked by prover.ts).
import { createHash, randomUUID } from "node:crypto";
export type Action = "list" | "get" | "create" | "update" | "delete";
export type FieldType = "uuid" | "text" | "int" | "bigint" | "bool" | "timestamptz" | "enum" | "float";
export type Scalar = string | number | boolean | null;
export interface FieldRule {
  readonly type: FieldType; readonly required: boolean; readonly nullable: boolean;
  readonly max?: number; readonly min?: number; readonly values?: readonly string[]; readonly default?: Scalar;
}
export interface QuerySpec { readonly text: string; readonly params: readonly string[] }
export interface TierSlice {
  readonly anonymous: boolean; readonly read: readonly string[]; readonly create: readonly string[];
  readonly autofill: readonly string[]; readonly update: readonly string[];
  readonly sql: {
    readonly setRole: QuerySpec; readonly list?: QuerySpec; readonly get?: QuerySpec;
    readonly create?: QuerySpec; readonly update?: QuerySpec; readonly delete?: QuerySpec;
  };
}
export interface Slice {
  readonly entity: string; readonly path: string; readonly primaryKey: string;
  readonly idempotency: boolean; readonly audit: boolean; readonly cursorPagination: boolean; readonly pageSize: number;
  readonly fields: { readonly [field: string]: FieldRule }; readonly tiers: { readonly [tier: string]: TierSlice };
}
export interface SharedSlice {
  readonly setClaims: QuerySpec; readonly resetRole: QuerySpec; readonly idemClaim: QuerySpec;
  readonly idemRead: QuerySpec; readonly idemFinish: QuerySpec; readonly audit: QuerySpec;
}
export interface GraphSlice {
  readonly graph: string; readonly entities: { readonly [entity: string]: Slice }; readonly shared: SharedSlice;
}
export interface Actor {
  readonly tier: string; readonly tenantId: string; readonly subjectId: string | null;
  readonly teamId: string | null; readonly assignedIds: readonly string[];
}
export interface Row { readonly [column: string]: string | null }
export interface Sql { query(text: string, params: readonly (string | null)[]): Promise<readonly Row[]> }
export interface Db { transaction<T>(work: (sql: Sql) => Promise<T>): Promise<T> }
export interface HttpRequest {
  readonly method: string; readonly url: string;
  readonly headers: { readonly [lowercaseName: string]: string | undefined }; readonly body: string;
}
export interface HttpResponse { readonly status: number; readonly headers: { readonly [name: string]: string }; readonly body: string }
export interface HandlerDeps {
  readonly db: Db; authenticate(headers: HttpRequest["headers"]): Actor | null; readonly requestId?: () => string;
}
export type Handler = (req: HttpRequest) => Promise<HttpResponse>;
export interface Item { readonly [field: string]: Scalar }
interface ErrorBody { readonly code: string; readonly message: string; readonly fields?: { readonly [field: string]: string } }
type Envelope =
  | { readonly data: Item | readonly Item[] | null; readonly meta: { readonly requestId: string; readonly nextCursor: string | null } }
  | { readonly error: ErrorBody; readonly meta: { readonly requestId: string } };
class HttpError extends Error {
  readonly status: number; readonly code: string; readonly fields: { readonly [field: string]: string } | undefined;
  constructor(status: number, code: string, message: string, fields?: { readonly [field: string]: string }) {
    super(message); this.status = status; this.code = code; this.fields = fields;
  }
}

const BASE = "https://edg.invalid";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}:\d{2})$/;
const INT32 = 2147483647;
const JSON_TYPE = "application/json; charset=utf-8";

function respond(status: number, env: Envelope, extra: { readonly [name: string]: string } = {}): HttpResponse {
  return { status, headers: { "content-type": JSON_TYPE, ...extra }, body: JSON.stringify(env) };
}

function isScalar(v: unknown): v is Scalar {
  return v === null || typeof v === "string" || typeof v === "number" || typeof v === "boolean";
}

function isRecord(v: unknown): v is { readonly [key: string]: unknown } {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function checkInt(rule: FieldRule, v: unknown): string | null {
  if (typeof v !== "number" || !Number.isSafeInteger(v)) return "must be a whole number (money is integer minor units)";
  if (rule.type === "int" && Math.abs(v) > INT32) return "is out of range";
  if (rule.min !== undefined && v < rule.min) return `must be >= ${rule.min}`;
  if (rule.max !== undefined && v > rule.max) return `must be <= ${rule.max}`;
  return null;
}

function checkValue(rule: FieldRule, v: unknown): string | null {
  if (v === null) return rule.nullable ? null : "must not be null";
  switch (rule.type) {
    case "uuid": return typeof v === "string" && UUID.test(v) ? null : "must be a uuid";
    case "text":
      if (typeof v !== "string") return "must be a string";
      if (rule.max !== undefined && v.length > rule.max) return `must be at most ${rule.max} characters`;
      if (rule.min !== undefined && v.length < rule.min) return `must be at least ${rule.min} characters`;
      return null;
    case "enum": return typeof v === "string" && (rule.values ?? []).includes(v) ? null : `must be one of ${(rule.values ?? []).join(", ")}`;
    case "bool": return typeof v === "boolean" ? null : "must be true or false";
    case "timestamptz": return typeof v === "string" && ISO.test(v) && !Number.isNaN(Date.parse(v)) ? null : "must be an ISO-8601 timestamp";
    case "float": return typeof v === "number" && Number.isFinite(v) ? null : "must be a finite number";
    case "int": case "bigint": return checkInt(rule, v);
    default: return "unsupported field type";
  }
}

function encode(v: Scalar | undefined): string | null {
  if (v === null || v === undefined) return null;
  if (typeof v === "boolean") return v ? "true" : "false";
  return String(v);
}

function decode(rule: FieldRule | undefined, raw: string | null): Scalar {
  if (raw === null || rule === undefined) return raw;
  switch (rule.type) {
    case "int": case "bigint": case "float": {
      const n = Number(raw);
      if (rule.type !== "float" && !Number.isSafeInteger(n)) throw new HttpError(500, "unsafe_integer", "a stored integer exceeds 2^53");
      return n;
    }
    case "bool": return raw === "t" || raw === "true";
    case "timestamptz": return new Date(raw).toISOString();
    default: return raw;
  }
}

function project(slice: Slice, tier: TierSlice, row: Row): Item {
  const out: { [field: string]: Scalar } = {};
  for (const f of tier.read) out[f] = decode(slice.fields[f], row[f] ?? null); // only the tier's columns, by construction
  return out;
}

function parseBody(body: string): { readonly [key: string]: unknown } {
  let parsed: unknown;
  try {
    const value: unknown = JSON.parse(body);
    parsed = value;
  } catch {
    throw new HttpError(422, "invalid_json", "body must be JSON");
  }
  if (!isRecord(parsed)) throw new HttpError(422, "invalid_body", "body must be a JSON object");
  return parsed;
}

function validateInput(slice: Slice, allowed: readonly string[], body: { readonly [key: string]: unknown }, creating: boolean): Map<string, Scalar> {
  const problems: { [field: string]: string } = {};
  const forbidden: string[] = [];
  const out = new Map<string, Scalar>();
  for (const [key, value] of Object.entries(body)) {
    const rule = Object.hasOwn(slice.fields, key) ? slice.fields[key] : undefined;
    if (rule === undefined) { problems[key] = "unknown field"; continue; }
    if (!allowed.includes(key)) { forbidden.push(key); continue; }
    const err = checkValue(rule, value);
    if (err !== null || !isScalar(value)) problems[key] = err ?? "must be a scalar";
    else out.set(key, value);
  }
  if (forbidden.length > 0) throw new HttpError(403, "field_forbidden", `your tier may not write: ${forbidden.toSorted().join(", ")}`);
  if (creating) {
    for (const f of allowed) {
      const rule = slice.fields[f];
      if (rule === undefined || out.has(f) || Object.hasOwn(problems, f)) continue;
      if (rule.required) problems[f] = "is required";
      else out.set(f, rule.default ?? null);
    }
  } else if (out.size === 0 && Object.keys(problems).length === 0) {
    throw new HttpError(422, "empty_update", "send at least one field to change");
  }
  if (Object.keys(problems).length > 0) throw new HttpError(422, "invalid_input", "input failed validation", problems);
  return out;
}

function claims(actor: Actor): { readonly [name: string]: string | null } {
  return {
    "claim:tenant_id": actor.tenantId,
    "claim:subject_id": actor.subjectId,
    "claim:team_id": actor.teamId,
    "claim:assigned_ids": actor.assignedIds.length > 0 ? actor.assignedIds.join(",") : null,
  };
}

async function run(sql: Sql, query: QuerySpec, values: { readonly [name: string]: string | null }): Promise<readonly Row[]> {
  const params = query.params.map((name) => {
    if (!Object.hasOwn(values, name)) throw new HttpError(500, "unbound_param", `no value for ${name}`);
    return values[name] ?? null;
  });
  return sql.query(query.text, params);
}

async function asTier(sql: Sql, shared: SharedSlice, tier: TierSlice, actor: Actor): Promise<void> {
  await run(sql, tier.sql.setRole, {});
  await run(sql, shared.setClaims, claims(actor));
}

function mapDbError(e: unknown): HttpError {
  if (e instanceof HttpError) return e;
  const code = typeof e === "object" && e !== null && "code" in e ? String(e.code) : "";
  if (code === "42501") return new HttpError(403, "forbidden", "the row is outside your scope");
  if (code === "23505") return new HttpError(409, "conflict", "a row with these values already exists");
  if (code === "23503") return new HttpError(422, "reference_invalid", "a related row is missing or still referenced");
  if (["23502", "23514", "22P02", "22003", "22001"].includes(code)) return new HttpError(422, "invalid_input", "input violates a table rule");
  return new HttpError(500, "internal", "internal error");
}

function encodeCursor(pk: string): string { return Buffer.from(pk, "utf8").toString("base64url"); }
function decodeCursor(slice: Slice, cursor: string): string {
  const pk = Buffer.from(cursor, "base64url").toString("utf8");
  const rule = slice.fields[slice.primaryKey];
  if (rule === undefined || checkValue(rule, pk) !== null) throw new HttpError(422, "invalid_cursor", "cursor is not valid");
  return pk;
}

function route(slice: Slice, method: string, path: string): { action: Action; id: string | null } {
  if (path === slice.path) {
    if (method === "GET") return { action: "list", id: null };
    if (method === "POST") return { action: "create", id: null };
    throw new HttpError(405, "method_not_allowed", `${method} ${slice.path} is not a route`);
  }
  const id = decodeURIComponent(path.slice(slice.path.length + 1));
  const rule = slice.fields[slice.primaryKey];
  if (rule === undefined || checkValue(rule, id) !== null) throw new HttpError(422, "invalid_id", `${slice.primaryKey} must be a ${rule?.type ?? "key"}`);
  if (method === "GET") return { action: "get", id };
  if (method === "PATCH") return { action: "update", id };
  if (method === "DELETE") return { action: "delete", id };
  throw new HttpError(405, "method_not_allowed", `${method} is not allowed here`);
}

function sliceFor(graph: GraphSlice, path: string): Slice {
  for (const slice of Object.values(graph.entities)) {
    if (path === slice.path) return slice;
    if (path.startsWith(`${slice.path}/`) && !path.slice(slice.path.length + 1).includes("/")) return slice;
  }
  throw new HttpError(404, "not_found", "no such route");
}

interface Ctx { readonly requestId: string; readonly actor: Actor; readonly tier: TierSlice; readonly slice: Slice }

function idempotencyKey(slice: Slice, req: HttpRequest): string {
  // EDG-GUARD:idempotency — every write carries an Idempotency-Key, checked before any input is touched.
  const key = req.headers["idempotency-key"];
  if (slice.idempotency && (key === undefined || key.length === 0 || key.length > 200 || !/^[\x21-\x7e]+$/.test(key))) {
    throw new HttpError(428, "idempotency_key_required", "writes need an Idempotency-Key header (1-200 visible ASCII)");
  }
  return key ?? "";
}

export function createGraphHandler(graph: GraphSlice, deps: HandlerDeps): Handler {
  const newId = deps.requestId ?? randomUUID;
  const shared = graph.shared;

  async function read(c: Ctx, action: "list" | "get", id: string | null, url: URL): Promise<HttpResponse> {
    const { slice, tier, actor, requestId } = c;
    const query = tier.sql[action];
    if (query === undefined) throw new HttpError(403, "forbidden", "not allowed");
    if (action === "get") {
      const rows = await deps.db.transaction(async (sql) => { await asTier(sql, shared, tier, actor); return run(sql, query, { pk: id }); });
      const row = rows[0];
      if (row === undefined) throw new HttpError(404, "not_found", `${slice.entity} not found`);
      return respond(200, { data: project(slice, tier, row), meta: { requestId, nextCursor: null } });
    }
    for (const key of url.searchParams.keys()) {
      if (key !== "limit" && !(key === "cursor" && slice.cursorPagination)) throw new HttpError(422, "invalid_query", `unknown query parameter ${key}`);
    }
    const rawLimit = url.searchParams.get("limit");
    const limit = rawLimit === null ? slice.pageSize : Number(rawLimit);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > slice.pageSize) throw new HttpError(422, "invalid_limit", `limit must be 1..${slice.pageSize}`);
    const rawCursor = url.searchParams.get("cursor");
    const cursor = rawCursor === null ? null : decodeCursor(slice, rawCursor);
    const rows = await deps.db.transaction(async (sql) => {
      await asTier(sql, shared, tier, actor);
      return run(sql, query, { cursor, limit: String(limit + 1) });
    });
    const page = rows.slice(0, limit).map((r) => project(slice, tier, r));
    const last = rows.length > limit ? rows[limit - 1]?.[slice.primaryKey] ?? null : null;
    return respond(200, { data: page, meta: { requestId, nextCursor: last === null ? null : encodeCursor(last) } });
  }

  async function write(c: Ctx, req: HttpRequest, action: "create" | "update" | "delete", id: string | null): Promise<HttpResponse> {
    const { slice, tier, actor, requestId } = c;
    const query = tier.sql[action];
    if (query === undefined) throw new HttpError(403, "forbidden", "not allowed");
    const key = idempotencyKey(slice, req);
    const input = action === "delete"
      ? new Map<string, Scalar>()
      : validateInput(slice, action === "create" ? tier.create : tier.update, parseBody(req.body), action === "create");
    const values: { [name: string]: string | null } = { ...claims(actor), pk: id };
    for (const [f, v] of input) { values[`value:${f}`] = encode(v); values[`set:${f}`] = "true"; }
    for (const f of tier.update) if (!Object.hasOwn(values, `set:${f}`)) { values[`set:${f}`] = "false"; values[`value:${f}`] = null; }
    const idem = {
      ...claims(actor),
      "idem:actor": `${actor.tier}:${actor.subjectId ?? "-"}`,
      "idem:key": key,
      "idem:hash": createHash("sha256").update(`${req.method} ${new URL(req.url, BASE).pathname}\n${req.body}`).digest("hex"),
    };
    return deps.db.transaction(async (sql): Promise<HttpResponse> => {
      if (slice.idempotency) {
        const claimed = await run(sql, shared.idemClaim, idem);
        if (claimed.length === 0) {
          const prior = (await run(sql, shared.idemRead, idem))[0];
          if (prior === undefined || prior["request_hash"] !== idem["idem:hash"]) {
            throw new HttpError(409, "idempotency_key_reused", "this Idempotency-Key was used for a different request");
          }
          const status = prior["status"], body = prior["body"];
          if (status === null || status === undefined || body === null || body === undefined) {
            throw new HttpError(409, "idempotency_in_flight", "the first request with this key is still running");
          }
          return { status: Number(status), headers: { "content-type": JSON_TYPE, "idempotent-replayed": "true" }, body };
        }
      }
      await asTier(sql, shared, tier, actor);
      const rows = await run(sql, query, values);
      const row = rows[0], seen = row === undefined && action !== "create" && tier.sql.get !== undefined ? await run(sql, tier.sql.get, { pk: id }) : [];
      await run(sql, shared.resetRole, {});
      const res = seen.length > 0
        ? respond(409, { error: { code: "not_changeable", message: `this ${slice.entity} is finished, or not yours to change` }, meta: { requestId } })
        : row === undefined
        ? respond(404, { error: { code: "not_found", message: `${slice.entity} not found` }, meta: { requestId } })
        : respond(action === "create" ? 201 : 200, { data: action === "delete" ? null : project(slice, tier, row), meta: { requestId, nextCursor: null } });
      // EDG-GUARD:audit — appended as the session role inside the same transaction; field names only, never values.
      if (slice.audit && row !== undefined) {
        await run(sql, shared.audit, {
          ...claims(actor),
          "audit:request_id": requestId,
          "audit:tier": actor.tier,
          "audit:subject": actor.subjectId,
          "audit:entity": slice.entity,
          "audit:action": action,
          "audit:row_id": row[slice.primaryKey] ?? id,
          "audit:fields": `{${[...input.keys()].join(",")}}`,
        });
      }
      if (slice.idempotency) await run(sql, shared.idemFinish, { ...idem, "idem:status": String(res.status), "idem:body": res.body });
      return res;
    });
  }

  return async (req: HttpRequest): Promise<HttpResponse> => {
    const requestId = newId();
    try {
      const url = new URL(req.url, BASE);
      const slice = sliceFor(graph, url.pathname);
      const { action, id } = route(slice, req.method.toUpperCase(), url.pathname);
      const actor = deps.authenticate(req.headers);
      if (actor === null) throw new HttpError(401, "unauthenticated", "credentials are invalid");
      const tier = Object.hasOwn(slice.tiers, actor.tier) ? slice.tiers[actor.tier] : undefined;
      if (tier === undefined) throw new HttpError(403, "forbidden", "unknown tier");
      if (tier.sql[action] === undefined) {
        if (tier.anonymous) throw new HttpError(401, "unauthenticated", "sign in to do this");
        throw new HttpError(403, "forbidden", `tier ${actor.tier} may not ${action} ${slice.entity}`);
      }
      const ctx: Ctx = { requestId, actor, tier, slice };
      if (action === "list" || action === "get") return await read(ctx, action, id, url);
      return await write(ctx, req, action, id);
    } catch (e) {
      const err = mapDbError(e);
      const error: ErrorBody = err.fields === undefined
        ? { code: err.code, message: err.message }
        : { code: err.code, message: err.message, fields: err.fields };
      return respond(err.status, { error, meta: { requestId } });
    }
  };
}
