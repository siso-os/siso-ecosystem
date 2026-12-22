// UI/Auth/Reactive-sync recipe generator: compiles a proven EDG v2 graph into typed SDK, sync store, auth adapter & views.
import { createHash } from "node:crypto";
import { compile, pascal, tsType } from "../edg/index.ts";
import type { FieldSpec, GraphPlan, Spec } from "../edg/index.ts";
import { readFileSync } from "node:fs";
const template = (name: string): string => readFileSync(new URL(`./templates/${name}.tpl`, import.meta.url), "utf8");
export interface UiRecipe { readonly graph: string; readonly specSha256: string; readonly files: ReadonlyMap<string, string> }

const label = (name: string): string => {
  const words = name.replace(/_minor$/, "").split("_").join(" ");
  return words.charAt(0).toUpperCase() + words.slice(1);
};
const clientFields = (spec: Spec): readonly FieldSpec[] => spec.fields.filter((f) => f.tag !== "secret");
const q = (s: string): string => JSON.stringify(s);

function writableUnion(gp: GraphPlan, spec: Spec): readonly FieldSpec[] {
  const plan = gp.entities.find((p) => p.spec.entity === spec.entity);
  const names = new Set<string>();
  for (const tp of plan?.tiers ?? []) for (const f of [...(tp.grants.create?.fields ?? []), ...(tp.grants.update?.fields ?? [])]) names.add(f);
  return clientFields(spec).filter((f) => names.has(f.name));
}

function typeGuard(f: FieldSpec, v: string): string {
  const base = f.type === "enum" ? `(${(f.values ?? []).map((x) => `${v} === ${q(x)}`).join(" || ")})`
    : f.type === "int" || f.type === "bigint" ? `(typeof ${v} === "number" && Number.isSafeInteger(${v}))`
    : f.type === "float" ? `(typeof ${v} === "number" && Number.isFinite(${v}))`
    : f.type === "bool" ? `typeof ${v} === "boolean"` : `typeof ${v} === "string"`;
  return f.nullable ? `(${base} || ${v} === null)` : base;
}

function decoder(name: string, type: string, fields: readonly FieldSpec[]): string {
  const reads = fields.map((f) => `  const f_${f.name}: unknown = get(raw, ${q(f.name)});`).join("\n");
  const props = fields.map((f) => `    ...(${typeGuard(f, `f_${f.name}`)} ? { ${f.name}: f_${f.name} } : {}),`).join("\n");
  return `function ${name}(raw: unknown): ${type} {\n${reads}\n  return {\n${props}\n  };\n}`;
}

function typesTs(gp: GraphPlan, header: string): string {
  const g = gp.graph;
  const out: string[] = [header, `export type Tier = ${g.tiers.map((t) => q(t.name)).join(" | ")};`];
  const anon = g.tiers.find((t) => t.anonymous)?.name;
  out.push(`export const TIERS: readonly Tier[] = [${g.tiers.map((t) => q(t.name)).join(", ")}];
/** The tier unauthenticated visitors get, if the graph declares one. */
export const ANONYMOUS_TIER: Tier | null = ${anon === undefined ? "null" : q(anon)};`);
  out.push(`export type EntityName = ${gp.entities.map((p) => q(p.spec.entity)).join(" | ")};`);
  out.push(`export type Action = "list" | "get" | "create" | "update" | "delete";`);
  out.push(`export type Capability = \`\${EntityName}:\${Action}\` | \`\${EntityName}:pii\`;`);
  out.push(`export type Tag = "public" | "internal" | "pii" | "minor_money";`);
  out.push(`export interface FieldMeta {
  readonly label: string;
  readonly type: "uuid" | "text" | "int" | "bigint" | "bool" | "timestamptz" | "enum" | "float";
  readonly tag: Tag;
  readonly nullable: boolean;
  readonly required: boolean;
  readonly max: number | null;
  readonly values: readonly string[];
}`);
  for (const p of gp.entities) {
    const N = pascal(p.spec.entity);
    const row = clientFields(p.spec).map((f) => `  /** ${f.tag} */\n  readonly ${f.name}?: ${tsType(f)};`).join("\n");
    out.push(`export interface ${N} {\n${row}\n}`);
    const input = writableUnion(gp, p.spec).map((f) => `  readonly ${f.name}?: ${tsType(f)};`).join("\n");
    out.push(`export interface ${N}Input {\n${input}\n}`);
  }
  out.push(`export interface EntityRows {\n${gp.entities.map((p) => `  readonly ${p.spec.entity}: ${pascal(p.spec.entity)};`).join("\n")}\n}`);
  out.push(`export interface EntityInputs {\n${gp.entities.map((p) => `  readonly ${p.spec.entity}: ${pascal(p.spec.entity)}Input;`).join("\n")}\n}`);
  const ents = gp.entities.map((p) => {
    const s = p.spec;
    const title = clientFields(s).find((f) => f.type === "text" && f.tag !== "pii")?.name ?? s.primaryKey;
    const board = clientFields(s).find((f) => f.type === "enum")?.name ?? null;
    const boardText = board === null ? "null" : q(board);
    return `  ${s.entity}: { path: ${q(s.path)}, primaryKey: ${q(s.primaryKey)}, title: ${q(title)}, board: ${boardText}, plural: ${q(label(s.short))} },`;
  });
  out.push(`export const ENTITIES = {\n${ents.join("\n")}\n} as const;`);
  const meta = gp.entities.map((p) => {
    const fs = clientFields(p.spec).map((f) => {
      const max = f.max === undefined ? "null" : String(f.max);
      const tag = f.tag === "secret" ? "internal" : f.tag;
      return `    ${f.name}: { label: ${q(label(f.name))}, type: ${q(f.type)}, tag: ${q(tag)}, nullable: ${f.nullable}, required: ${f.required}, max: ${max}, `
        + `values: [${(f.values ?? []).map(q).join(", ")}] },`;
    });
    return `  ${p.spec.entity}: {\n${fs.join("\n")}\n  },`;
  });
  out.push(`/** Client-visible fields only: secret fields are not part of the UI contract. */
export const FIELDS: { readonly [E in EntityName]: { readonly [field: string]: FieldMeta } } = {\n${meta.join("\n")}\n};`);
  const caps = g.tiers.map((t) => {
    const per = gp.entities.map((p) => {
      const tp = p.tiers.find((x) => x.tier.name === t.name);
      const read = tp?.read ?? [];
      const routable = (a: "list" | "get" | "create" | "update" | "delete"): boolean => read.length > 0 || (a !== "list" && a !== "get");
      const acts = (["list", "get", "create", "update", "delete"] as const).filter((a) => tp?.grants[a] !== undefined && routable(a));
      const pii = read.some((f) => p.spec.fields.find((x) => x.name === f)?.tag === "pii");
      const arr = (xs: readonly string[]): string => `[${xs.map(q).join(", ")}]`;
      return `    ${p.spec.entity}: { actions: ${arr(acts)}, read: ${arr(read)}, create: ${arr(tp?.grants.create?.fields ?? [])}, `
        + `update: ${arr(tp?.grants.update?.fields ?? [])}, pii: ${pii} },`;
    });
    return `  ${t.name}: {\n${per.join("\n")}\n  },`;
  });
  out.push(`export interface EntityCaps {
  readonly actions: readonly Action[];
  readonly read: readonly string[];
  readonly create: readonly string[];
  readonly update: readonly string[];
  /** The tier may see this entity's pii (privileged, or every pii read is pinned to the data subject). */
  readonly pii: boolean;
}
export const CAPS: { readonly [T in Tier]: { readonly [E in EntityName]: EntityCaps } } = {\n${caps.join("\n")}\n};`);
  out.push(`const ENTITY_NAMES: readonly EntityName[] = [${gp.entities.map((p) => q(p.spec.entity)).join(", ")}];
const GRANTS = new Map<Tier, ReadonlySet<Capability>>();
for (const tier of TIERS) {
  const set = new Set<Capability>();
  for (const e of ENTITY_NAMES) {
    const c = CAPS[tier][e];
    for (const a of c.actions) set.add(\`\${e}:\${a}\`);
    if (c.pii) set.add(\`\${e}:pii\`);
  }
  GRANTS.set(tier, set);
}
/** Capability check for UI gating. The server (RLS + column grants) remains the authority. */
export function can(tier: Tier, cap: Capability): boolean {
  return GRANTS.get(tier)?.has(cap) ?? false;
}`);
  return `${out.join("\n\n")}\n`;
}

function fieldsTs(gp: GraphPlan, header: string): string {
  const names = gp.entities.map((p) => pascal(p.spec.entity));
  const imports = `import { CAPS, FIELDS, can } from "./types.ts";
import type { EntityInputs, EntityName, EntityRows, Tier, ${names.flatMap((n) => [n, `${n}Input`]).join(", ")} } from "./types.ts";`;
  const decs = gp.entities.flatMap((p) => {
    const N = pascal(p.spec.entity);
    return [decoder(`decode${N}`, N, clientFields(p.spec)), decoder(`decode${N}Input`, `${N}Input`, writableUnion(gp, p.spec))];
  });
  const table = (suffix: string, t: string): string =>
    `export const DECODE${suffix}: { readonly [E in EntityName]: (raw: unknown) => ${t}[E] } = {\n${
      gp.entities.map((p) => `  ${p.spec.entity}: decode${pascal(p.spec.entity)}${suffix === "" ? "" : "Input"},`).join("\n")}\n};`;
  return `${header}${imports}

${template("fields-runtime.ts")}

${decs.join("\n\n")}

/** Row decoders: the only way server or sync data enters the UI. Unknown and secret keys are dropped. */
${table("", "EntityRows")}

/** Form-input decoders: only the entity's writable, non-secret fields survive. */
${table("_INPUT", "EntityInputs")}
`;
}

function clientTs(gp: GraphPlan, header: string): string {
  const members = gp.entities.map((p) => `    ${p.spec.entity}: entityClient(${q(p.spec.entity)}),`).join("\n");
  return `${header}import { DECODE } from "./fields.ts";
import { ENTITIES } from "./types.ts";
import type { EntityInputs, EntityName, EntityRows } from "./types.ts";

/** Every way a request can fail. Status 0 with code "no_answer": nothing came back in time. Code "bad_answer": something did, but not what was asked for. */
export class EdgClientError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}
export interface ClientOptions {
  /** Origin of the EDG API, e.g. "https://api.example.invalid". */
  readonly baseUrl: string;
  readonly timeoutMs?: number;
  /** Double-submit CSRF token for unsafe methods (see auth.ts). */
  readonly csrfToken?: () => string | null;
}
export interface Page<T> { readonly rows: readonly T[]; readonly nextCursor: string | null }
export interface WriteOptions { readonly idempotencyKey: string }

function field(o: unknown, k: string): unknown {
  return typeof o === "object" && o !== null ? Object.getOwnPropertyDescriptor(o, k)?.value : undefined;
}

export function createEdgClient(opts: ClientOptions) {
  const timeoutMs = opts.timeoutMs ?? 10_000;
  const badAnswer = (json: unknown, missing: string): EdgClientError =>
    new EdgClientError(200, "bad_answer", String(field(json, "unreadable") ?? missing));
  async function call(method: string, path: string, body: unknown, key: string | null): Promise<unknown> {
    const headers: Record<string, string> = { accept: "application/json" };
    if (body !== undefined) headers["content-type"] = "application/json";
    if (key !== null) headers["idempotency-key"] = key;
    const csrf = method === "GET" ? null : opts.csrfToken?.() ?? null;
    if (csrf !== null) headers["x-csrf-token"] = csrf;
    const res = await fetch(new URL(path, opts.baseUrl), {
      method, headers, credentials: "include", body: body === undefined ? null : JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs),
    }).catch((e: unknown) => { throw new EdgClientError(0, "no_answer", e instanceof Error ? e.message : "no answer"); });
    const json: unknown = await res.json().catch((e: unknown) => ({ unreadable: String(e) })); // a proxy's page is not JSON; its status counts
    if (!res.ok) {
      const err = field(json, "error");
      throw new EdgClientError(res.status, String(field(err, "code") ?? "http_error"), String(field(err, "message") ?? res.statusText));
    }
    return json;
  }
  function entityClient<E extends EntityName>(entity: E) {
    const base = ENTITIES[entity].path;
    const decode = DECODE[entity];
    const one = (json: unknown): EntityRows[E] => {
      const data = field(json, "data");
      if (typeof data !== "object" || data === null) throw badAnswer(json, "the answer holds no row");
      return decode(data);
    };
    return {
      async list(q: { readonly cursor?: string; readonly limit?: number } = {}): Promise<Page<EntityRows[E]>> {
        const params = new URLSearchParams();
        if (q.cursor !== undefined) params.set("cursor", q.cursor);
        if (q.limit !== undefined) params.set("limit", String(q.limit));
        const qs = params.toString();
        const json = await call("GET", qs === "" ? base : \`\${base}?\${qs}\`, undefined, null);
        const data = field(json, "data");
        if (!Array.isArray(data)) throw badAnswer(json, "the answer holds no list"); // never "no rows"
        const next = field(field(json, "meta"), "nextCursor");
        return { rows: data.map((r: unknown) => decode(r)), nextCursor: typeof next === "string" ? next : null };
      },
      async get(id: string): Promise<EntityRows[E]> {
        return one(await call("GET", \`\${base}/\${encodeURIComponent(id)}\`, undefined, null));
      },
      async create(input: EntityInputs[E], w: WriteOptions): Promise<EntityRows[E]> {
        return one(await call("POST", base, input, w.idempotencyKey));
      },
      async update(id: string, patch: EntityInputs[E], w: WriteOptions): Promise<EntityRows[E]> {
        return one(await call("PATCH", \`\${base}/\${encodeURIComponent(id)}\`, patch, w.idempotencyKey));
      },
      async remove(id: string, w: WriteOptions): Promise<void> {
        await call("DELETE", \`\${base}/\${encodeURIComponent(id)}\`, undefined, w.idempotencyKey);
      },
    };
  }
  return {
${members}
  };
}
`;
}

function entityViews(gp: GraphPlan, header: string): ReadonlyMap<string, string> {
  const out = new Map<string, string>();
  for (const p of gp.entities) {
    const e = p.spec.entity;
    const N = pascal(e);
    const hasBoard = clientFields(p.spec).some((f) => f.type === "enum");
    const board = hasBoard ? `
export function ${N}Board(props: ListProps<${N}>): ReactElement {
  return <EntityBoard {...props} entity=${q(e)} />;
}
` : "";
    out.set(`views/${N}Views.tsx`, `${header}import type { ReactElement } from "react";
import type { ${N}, ${N}Input, Tier } from "../types.ts";
import { DECODE_INPUT } from "../fields.ts";
import { ${hasBoard ? "EntityBoard, " : ""}EntityForm, EntityTable } from "./primitives.tsx";
import type { ListProps } from "./primitives.tsx";

export function ${N}List(props: ListProps<${N}>): ReactElement {
  return <EntityTable {...props} entity=${q(e)} />;
}
${board}
export function ${N}Form(props: {
  readonly tier: Tier;
  readonly mode: "create" | "update";
  readonly onSubmit: (input: ${N}Input) => void;
  readonly errors?: { readonly [field: string]: string };
  /** True while the answer is awaited: the button cannot be pressed twice. */
  readonly busy?: boolean;
  /** Why saving failed, in words for the person. What they typed stays in the form. */
  readonly problem?: string;
}): ReactElement {
  return (
    <EntityForm
      entity=${q(e)}
      tier={props.tier}
      mode={props.mode}
      errors={props.errors ?? {}}
      busy={props.busy ?? false}
      problem={props.problem ?? ""}
      onSubmit={(values) => props.onSubmit(DECODE_INPUT.${e}(values))}
    />
  );
}
`);
  }
  return out;
}

export function emitUiRecipe(specText: string, options: { readonly react?: boolean } = {}): UiRecipe {
  const compiled = compile(specText); // refuses (EdgRefusal) before any UI exists if the graph does not prove
  const gp = compiled.plan;
  const specSha256 = createHash("sha256").update(specText).digest("hex");
  const header = `// GENERATED by ui-recipes from ${gp.graph.name}.edg.json (spec sha256 ${specSha256.slice(0, 16)}). Do not edit.\n`;
  const files = new Map<string, string>([
    ["types.ts", typesTs(gp, header)],
    ["fields.ts", fieldsTs(gp, header)],
    ["client.ts", clientTs(gp, header)],
    ["sync.ts", `${header}${template("sync.ts")}`],
    ["auth.ts", `${header}${template("auth.ts")}`],
  ]);
  const barrel = (paths: Iterable<string>): string => header + Array.from(paths, (k) => `export * from "./${k}";\n`).join("");
  files.set("index.ts", barrel(files.keys()));
  if (options.react !== false) {
    const views = entityViews(gp, header);
    files.set("hooks.ts", header + template("hooks.ts"));
    files.set("views/primitives.tsx", header + template("primitives.tsx"));
    for (const [path, body] of views) files.set(path, body);
    files.set("react.ts", barrel(["hooks.ts", "views/primitives.tsx", ...views.keys()]));
  }
  return { graph: gp.graph.name, specSha256, files };
}
