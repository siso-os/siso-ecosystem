// Two contracts of a compiled graph for whoever calls it: OpenAPI 3.1 for programs, and MCP tools for agents (one per entity that reads,
// one that writes). Both say what each tier may do and name no secret. They are made from the plan; `contractProblems` reads them back
// against the slice inside the generated handler, which is what answers the calls.
import type { Compiled } from "../compiler.ts";
import { extractSlice, pascal } from "../emit-http.ts";
import { isObject } from "../spec.ts";
import type { FieldSpec, Plan } from "../spec.ts";

interface Json { readonly [key: string]: unknown }
interface TierUse { readonly role: string; readonly writes: readonly string[]; readonly reads: readonly string[] }
/** A route some tier may use, with what each of them sends and gets back. */
interface Operation {
  readonly method: string; readonly path: string; readonly entity: string; readonly table: string; readonly action: string;
  readonly tiers: { readonly [tier: string]: TierUse };
}

const FIELD: { readonly [T in FieldSpec["type"]]: Json } = {
  uuid: { type: "string", format: "uuid" }, text: { type: "string" }, enum: { type: "string" }, bool: { type: "boolean" },
  int: { type: "integer", format: "int32" }, bigint: { type: "integer", format: "int64" }, float: { type: "number", format: "double" },
  timestamptz: { type: "string", format: "date-time" },
};
const SAYS: { readonly [status: string]: string } = {
  401: "The credentials are missing or invalid.", 403: "The caller's tier may not do this, send this field or touch this row.",
  404: "No such row, or none the caller may see.", 409: "It clashes with another row, a finished row or an earlier use of the Idempotency-Key.",
  422: "The input breaks a rule; error.fields says which.", 428: "A write needs an Idempotency-Key header.", default: "Any other failure.",
};
/** The routes of http-runtime.ts, whose primary key is always called `id` in the path of a contract. */
const SERVES = [["GET", "list", ""], ["POST", "create", ""], ["GET", "get", "/{id}"], ["PATCH", "update", "/{id}"], ["DELETE", "delete", "/{id}"]] as const;
const IDEMPOTENCY_KEY = { type: "string", minLength: 1, maxLength: 200, pattern: String.raw`^[\x21-\x7e]+$` };
const UUID = FIELD.uuid;
const isRead = (action: string): boolean => action === "list" || action === "get";
const object = (properties: Json, required: readonly string[], more: Json = {}): Json =>
  ({ type: "object", additionalProperties: false, properties, ...(required.length > 0 ? { required } : {}), ...more });

function fieldSchema(f: FieldSpec, fresh: boolean): Json {
  const { type, ...format } = FIELD[f.type], [min, max] = f.type === "text" ? ["minLength", "maxLength"] : ["minimum", "maximum"];
  return {
    type: f.nullable ? [type, "null"] : type, ...format,
    ...(f.values === undefined ? {} : { enum: f.nullable ? [...f.values, null] : f.values }),
    ...(f.min === undefined ? {} : { [min]: f.min }), ...(f.max === undefined ? {} : { [max]: f.max }),
    ...(fresh && f.default !== undefined ? { default: f.default } : {}),
    ...(f.tag === "minor_money" ? { description: "Money in integer minor units." } : {}), "x-edg-sensitivity": f.tag,
  };
}

function operations({ http, plan }: Compiled): readonly Operation[] {
  return http.routes.filter((r) => r.tiers.length > 0).map(({ method, path, entity, action, tiers }) => {
    const at = plan.entities.find((p) => p.spec.entity === entity);
    const uses = at?.tiers.filter((t) => tiers.includes(t.tier.name)).map((t): readonly [string, TierUse] => {
      const grant = Object.entries(t.grants).find(([a]) => a === action)?.[1];
      return [t.tier.name, { role: t.role, writes: isRead(action) ? [] : grant?.fields ?? [], reads: action === "delete" ? [] : t.read }];
    });
    return { method, path: path.replace(/:\w+$/, "{id}"), entity, table: at?.spec.table ?? "", action, tiers: Object.fromEntries(uses ?? []) };
  });
}

/** The fields that any tier reads or writes in these operations of one entity. A tier that sends one that is not its own is answered 403. */
function shape({ spec }: Plan, ops: readonly Operation[], use: "reads" | "writes"): { readonly properties: Json; readonly required: readonly string[] } {
  const each = ops.flatMap((o) => Object.values(o.tiers).map((t) => t[use]));
  const fields = spec.fields.filter((f) => each.some((names) => names.includes(f.name)));
  const fresh = use === "writes" && ops.every((o) => o.action === "create"); // a default said of an update would be read as a change to make
  // What one tier must send and another may not (the session fills it in) is not required of everybody.
  return {
    properties: Object.fromEntries(fields.map((f) => [f.name, fieldSchema(f, fresh)])),
    required: fields.filter((f) => f.required && each.every((names) => names.includes(f.name))).map((f) => f.name),
  };
}

const ref = (kind: string, name: string): Json => ({ $ref: `#/components/${kind}/${name}` });
const json = (schema: Json): Json => ({ "application/json": { schema } });

function openApiOperation(plan: Plan, op: Operation, anonymous: ReadonlySet<string>): Json {
  const { spec } = plan, { action, method, path, tiers, ...rest } = op, row = pascal(spec.entity), byId = path.endsWith("}"), write = !isRead(action);
  const query = (name: string, schema: Json): Json => ({ name, in: "query", required: false, schema });
  const parameters = [
    ...(byId ? [{ name: "id", in: "path", required: true, schema: UUID }] : []),
    ...(action === "list" ? [query("limit", { type: "integer", minimum: 1, maximum: spec.pageSize, default: spec.pageSize })] : []),
    ...(action === "list" && spec.cursorPagination ? [query("cursor", { type: "string", description: "meta.nextCursor of the page before." })] : []),
    ...(write ? [{ name: "Idempotency-Key", in: "header", required: true, schema: IDEMPOTENCY_KEY }] : []),
  ];
  const data = action === "list" ? { type: "array", items: ref("schemas", row) } : action === "delete" ? { type: "null" } : ref("schemas", row);
  const meta = object({ requestId: { type: "string" }, nextCursor: { type: ["string", "null"] } }, ["requestId", "nextCursor"]);
  const errors = ["401", "403", ...(byId ? ["404"] : []), ...(write ? ["409", "428"] : []), "422", "default"];
  return {
    operationId: `${spec.entity}_${action}`, tags: [spec.entity], summary: `${method} ${path} as ${Object.keys(tiers).join(", ")}`, parameters,
    ...(action === "create" || action === "update" ? { requestBody: { required: true, content: json(ref("schemas", row + pascal(action))) } } : {}),
    responses: {
      [action === "create" ? 201 : 200]: { description: "Done.", content: json(object({ data, meta }, ["data", "meta"])) },
      ...Object.fromEntries(errors.map((status) => [status, ref("responses", status)])),
    },
    security: [{ bearer: [] }, ...(Object.keys(tiers).some((t) => anonymous.has(t)) ? [{}] : [])],
    "x-edg": { ...rest, action, tiers },
  };
}

export function emitOpenApi(c: Compiled): string {
  const ops = operations(c), anonymous = new Set(c.graph.tiers.filter((t) => t.anonymous).map((t) => t.name));
  const paths: { [path: string]: { [method: string]: Json } } = {}, schemas: { [name: string]: Json } = {};
  for (const plan of c.plan.entities) {
    const own = ops.filter((o) => o.entity === plan.spec.entity), name = pascal(plan.spec.entity);
    for (const op of own) (paths[op.path] ??= {})[op.method.toLowerCase()] = openApiOperation(plan, op, anonymous);
    schemas[name] = object(shape(plan, own, "reads").properties, [], { description: "Each tier gets the fields it may read." });
    for (const op of own.filter((o) => o.action === "create" || o.action === "update")) {
      const { properties, required } = shape(plan, [op], "writes");
      schemas[name + pascal(op.action)] = op.action === "create" ? object(properties, required) : object(properties, [], { minProperties: 1 });
    }
  }
  const text = { type: "string" };
  schemas["EdgError"] = object({
    error: object({ code: text, message: text, fields: { type: "object", additionalProperties: text } }, ["code", "message"]),
    meta: object({ requestId: text }, ["requestId"]),
  }, ["error", "meta"]);
  return `${JSON.stringify({
    openapi: "3.1.0", info: { title: c.graph.name, version: c.specSha256.slice(0, 12), "x-edg-spec-sha256": c.specSha256 }, paths,
    components: {
      schemas, securitySchemes: { bearer: { type: "http", scheme: "bearer" } },
      responses: Object.fromEntries(Object.entries(SAYS).map(([status, description]) => [status, { description, content: json(ref("schemas", "EdgError")) }])),
    },
  }, null, 2)}\n`;
}

function tool(c: Compiled, plan: Plan, kind: "read" | "write", ops: readonly Operation[]): Json {
  const { spec } = plan, actions = ops.map((o) => o.action), byId = ops.filter((o) => o.path.endsWith("}")).map((o) => o.action);
  const who = ops.map((o) => `${o.action} (${Object.keys(o.tiers).join(", ")})`).join(", "), write = kind === "write";
  const { properties } = shape(plan, ops, "writes"), need = shape(plan, ops.filter((o) => o.action === "create"), "writes").required;
  return {
    name: `${c.graph.ident}_${spec.entity}_${kind}`,
    description: [
      `${write ? "Change" : "Read"} ${spec.entity} rows of ${c.graph.name}: ${who}. The connection says who is calling, so never pass a credential.`,
      ...(write ? ["After a lost answer send the same call with the same idempotency_key."] : []),
      ...(need.length > 0 ? [`create needs ${need.join(", ")}.`] : []),
    ].join(" "),
    inputSchema: object({
      action: { type: "string", enum: actions },
      ...(byId.length > 0 ? { id: { ...UUID, description: `Which row: needed for ${byId.join(", ")}.` } } : {}),
      ...(actions.includes("list") ? { limit: { type: "integer", minimum: 1, maximum: spec.pageSize } } : {}),
      ...(actions.includes("list") && spec.cursorPagination ? { cursor: { type: "string" } } : {}),
      ...(Object.keys(properties).length > 0 ? { fields: object(properties, []) } : {}),
      ...(write ? { idempotency_key: IDEMPOTENCY_KEY } : {}),
    }, write ? ["action", "idempotency_key"] : ["action"]),
    annotations: write
      ? { readOnlyHint: false, destructiveHint: byId.length > 0, idempotentHint: true, openWorldHint: false }
      : { readOnlyHint: true, openWorldHint: false },
    _meta: { "edg/operations": ops },
  };
}

/** The answer to `tools/list`. */
export function emitMcpTools(c: Compiled): string {
  const ops = operations(c);
  const tools = c.plan.entities.flatMap((plan) => (["read", "write"] as const).flatMap((kind) => {
    const own = ops.filter((o) => o.entity === plan.spec.entity && isRead(o.action) === (kind === "read"));
    return own.length > 0 ? [tool(c, plan, kind, own)] : [];
  }));
  return `${JSON.stringify({ tools, _meta: { "edg/graph": c.graph.name, "edg/spec-sha256": c.specSha256 } }, null, 2)}\n`;
}

const at = (v: unknown, ...keys: readonly string[]): unknown => keys.reduce<unknown>((x, k) => (isObject(x) ? x[k] : undefined), v);
const entries = (v: unknown): readonly (readonly [string, unknown])[] => (isObject(v) ? Object.entries(v) : []);
const items = (v: unknown): readonly unknown[] => (Array.isArray(v) ? v : []);
/** One line per tier that may use a route: a difference then names the tier. */
const lines = (method: string, path: string, op: unknown): readonly string[] => entries(at(op, "tiers")).map(([tier, use]) =>
  [method, path, at(op, "action"), at(op, "entity"), at(op, "table"), tier, at(use, "role"), "sends", at(use, "writes"), "gets", at(use, "reads")].join(" "));

/** What the generated handler does, in the lines the contracts are read back in. */
function served(c: Compiled): { readonly openApi: readonly string[]; readonly mcp: readonly string[] } {
  const openApi = ["EdgError.error", "EdgError.meta"], mcp: string[] = [];
  for (const { spec: { entity, table } } of c.plan.entities) {
    const e = at(extractSlice(c.http.source), "entities", entity), name = pascal(entity);
    for (const [method, action, suffix] of SERVES) {
      for (const [tier, t] of entries(at(e, "tiers"))) {
        if (at(t, "sql", action) === undefined) continue;
        const writes = items(at(t, action)), reads = action === "delete" ? [] : items(at(t, "read"));
        const role = String(at(t, "sql", "setRole", "text")).replace("SET LOCAL ROLE ", "");
        const line = lines(method, `${String(at(e, "path"))}${suffix}`, { action, entity, table, tiers: { [tier]: { role, writes, reads } } });
        openApi.push(...line, ...reads.map((f) => `${name}.${String(f)}`), ...writes.map((f) => `${name}${pascal(action)}.${String(f)}`));
        mcp.push(...line, ...writes.map((f) => `${c.graph.ident}_${entity}_write.${String(f)}`));
      }
    }
  }
  return { openApi, mcp };
}

/** Where a contract and the generated handler differ: a route, tier, role, table or field too many or missing, or another spec. */
export function contractProblems(c: Compiled, openApi: string, mcp: string): readonly string[] {
  const api: unknown = JSON.parse(openApi), agent: unknown = JSON.parse(mcp), want = served(c), stamp = `spec ${c.specSha256}`;
  const fields = (name: string, schema: unknown): readonly string[] => entries(at(schema, "properties")).map(([f]) => `${name}.${f}`);
  const tools = items(at(agent, "tools"));
  const differ = (file: string, is: readonly string[], must: readonly string[]): readonly string[] => [
    ...new Set(must.filter((x) => !is.includes(x)).map((x) => `${file} lacks ${x}`)), ...is.filter((x) => !must.includes(x)).map((x) => `${file} has ${x}`),
  ];
  return [
    ...differ("openapi.json", [
      `spec ${String(at(api, "info", "x-edg-spec-sha256"))}`,
      ...entries(at(api, "paths")).flatMap(([path, ops]) => entries(ops).flatMap(([method, op]) => lines(method.toUpperCase(), path, at(op, "x-edg")))),
      ...entries(at(api, "components", "schemas")).flatMap(([name, schema]) => fields(name, schema)),
    ], [stamp, ...want.openApi]),
    ...differ("mcp-tools.json", [
      `spec ${String(at(agent, "_meta", "edg/spec-sha256"))}`,
      ...tools.flatMap((t) => items(at(t, "_meta", "edg/operations")).flatMap((op) => lines(String(at(op, "method")), String(at(op, "path")), op))),
      ...tools.flatMap((t) => fields(String(at(t, "name")), at(t, "inputSchema", "properties", "fields"))),
    ], [stamp, ...want.mcp]),
  ];
}
