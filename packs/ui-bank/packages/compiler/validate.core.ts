// Semantic validation of a ScreenSpec against its EDG and the organ registry. Every rule fails closed and
// all issues are reported together. The output is a resolved screen the emitters can trust.
import { isCapability, isWriteCapability, isRecord, isList, parseCell, titleField, FieldError } from "../contract/index.ts";
import type { Capability, FieldDef, Row } from "../contract/index.ts";
import { ORGANS, REVERSIBILITY, isOrganId } from "../organs/core/organs.api.ts";
import type { MetricInput, OrganAction, OrganDef, OrganInput, RelationInput, SectionInput } from "../organs/index.ts";
import { Issues, parseScreenSpec } from "./schema.core.ts";
import type { Edg, EdgEntity, ScreenSpec } from "./schema.core.ts";

export interface ResolvedRelation {
  readonly id: string;
  readonly label: string;
  readonly entity: EdgEntity;
  readonly via: FieldDef;
  readonly columns: readonly FieldDef[];
}

export interface ResolvedScreen {
  readonly spec: ScreenSpec;
  readonly organ: OrganDef;
  readonly entity: EdgEntity;
  readonly capability: Capability;
  readonly columns: readonly FieldDef[];
  readonly sections: readonly SectionInput[];
  readonly editable: readonly string[];
  readonly bind: Readonly<Record<string, FieldDef>>;
  readonly metrics: readonly MetricInput[];
  readonly relations: readonly ResolvedRelation[];
  readonly actions: readonly OrganAction[];
}

export type Dataset = Readonly<Record<string, readonly Row[]>>;

/** Parses and validates a raw screen spec against an EDG. Throws ScreenSpecError with every issue found. */
export function validateScreen(raw: unknown, edg: Edg): ResolvedScreen {
  const issues = new Issues();
  const spec = parseScreenSpec(raw, issues);
  const organ = isOrganId(spec.organ) ? ORGANS[spec.organ] : null;
  if (organ === null) issues.add("unknown-organ", "screen.organ", `unknown organ "${spec.organ}"`);
  const entity = edg.entities[spec.entity] ?? null;
  if (entity === null) issues.add("unknown-entity", "screen.entity", `entity "${spec.entity}" is not declared in the EDG`);
  const declared = new Set<string>(edg.capabilities);
  const capability = checkCapability(spec.capability, "screen.capability", declared, issues);

  const fieldMap = new Map((entity?.fields ?? []).map((f) => [f.key, f]));
  const field = (key: string, path: string, ent: EdgEntity | null = entity, map: ReadonlyMap<string, FieldDef> = fieldMap): FieldDef | null => {
    if (ent === null) return null;
    const f = map.get(key);
    if (f === undefined) issues.add("unknown-field", path, `"${key}" is not a field of entity "${ent.id}"`);
    return f ?? null;
  };
  const columns = spec.columns.map((k, i) => field(k, `screen.columns[${i}]`)).filter((f): f is FieldDef => f !== null);
  const sections: SectionInput[] = spec.sections.map((s, i) => ({ id: s.id, title: s.title, fields: s.fields.map((k, j) => field(k,
    `screen.sections[${i}].fields[${j}]`)).filter((f): f is FieldDef => f !== null) }));
  for (const [i, k] of spec.editable.entries()) {
    field(k, `screen.editable[${i}]`);
    if (!spec.columns.includes(k)) issues.add("unknown-field", `screen.editable[${i}]`, `editable "${k}" must also be a column`);
    if (k === "id") issues.add("bad-shape", `screen.editable[${i}]`, "the id field is never editable");
  }

  const bind: Record<string, FieldDef> = {};
  if (organ !== null) {
    for (const [binding, rule] of Object.entries(organ.bindings)) {
      const key = spec.bind[binding];
      if (key === undefined) { if (rule.required) issues.add("missing-binding", `screen.bind.${binding}`, `${organ.id} needs a "${binding}" field (${
        rule.kinds.join("|")})`); continue; }
      const f = field(key, `screen.bind.${binding}`);
      if (f === null) continue;
      if (!rule.kinds.includes(f.kind)) issues.add(binding === "amount" ? "float-money" : "wrong-kind", `screen.bind.${binding}`, `"${key}" is ${f.kind}; ${
        binding} must be ${rule.kinds.join("|")}`);
      else bind[binding] = f;
    }
    for (const binding of Object.keys(spec.bind)) if (organ.bindings[binding] === undefined) issues.add("unknown-key", `screen.bind.${binding}`, `${
      organ.id} has no "${binding}" binding`);
    if (organ.needsColumns && columns.length === 0 && spec.columns.length === 0) issues.add("missing-part", "screen.columns", `${organ.id} needs columns`);
    if (organ.needsSections && spec.sections.length === 0) issues.add("missing-part", "screen.sections", `${organ.id} needs sections`);
    if (organ.needsMetrics && spec.metrics.length === 0) issues.add("missing-part", "screen.metrics", `${organ.id} needs metrics`);
    if (organ.id === "approval-queue") {
      for (const verb of ["approve", "reject"]) if (!spec.actions.some((a) => a.id === verb && a.kind === "write")) issues.add("missing-part",
        "screen.actions", `approval-queue needs a write action "${verb}"`);
      const rev = bind["reversibility"];
      if (rev !== undefined && !rev.values.every((v) => REVERSIBILITY.some((r) => r === v))) issues.add("wrong-kind", "screen.bind.reversibility",
        `values must be drawn from ${REVERSIBILITY.join("|")}`);
    }
    if (organ.id === "form-wizard" && !spec.actions.some((a) => a.kind === "write")) issues.add("missing-part", "screen.actions",
      "form-wizard needs a write (submit) action");
    if (organ.id === "record-table" && spec.editable.length > 0 && !spec.actions.some((a) => a.kind === "write")) issues.add("write-missing-capability",
      "screen.editable", "inline edits are writes: declare a write action with a capability and idempotent: true");
  }

  const metrics: MetricInput[] = [];
  for (const [i, m] of spec.metrics.entries()) {
    const f = field(m.field, `screen.metrics[${i}].field`);
    if (f === null) continue;
    if (f.kind !== "int" && f.kind !== "money_minor") { issues.add("wrong-kind", `screen.metrics[${i}].field`, `metrics must be int or money_minor,
      "${f.key}" is ${f.kind}`); continue; }
    metrics.push({ field: f, label: m.label, floor: m.floor, better: m.better, alertBp: m.alertBp });
  }

  const relations: ResolvedRelation[] = [];
  for (const [i, r] of spec.relations.entries()) {
    const p = `screen.relations[${i}]`;
    const target = edg.entities[r.entity];
    if (target === undefined) { issues.add("unknown-entity", `${p}.entity`, `entity "${r.entity}" is not declared`); continue; }
    const tmap = new Map(target.fields.map((f) => [f.key, f]));
    const via = field(r.via, `${p}.via`, target, tmap);
    if (via !== null && (via.kind !== "ref" || via.ref !== spec.entity)) issues.add("wrong-kind",
      `${p}.via`, `"${r.via}" must be a ref to "${spec.entity}"`);
    const cols = r.columns.map((k, j) => field(k, `${p}.columns[${j}]`, target, tmap)).filter((f): f is FieldDef => f !== null);
    if (via !== null) relations.push({ id: r.id, label: r.label, entity: target, via, columns: cols });
  }

  const actions: OrganAction[] = [];
  const seen = new Set<string>();
  for (const [i, a] of spec.actions.entries()) {
    const p = `screen.actions[${i}]`;
    if (seen.has(a.id)) issues.add("duplicate-id", `${p}.id`, `duplicate action id "${a.id}"`);
    seen.add(a.id);
    if (a.kind === "write") {
      if (a.capability === null) issues.add("write-missing-capability", `${p}.capability`, `write action "${a.id}" must declare an explicit capability`);
      if (!a.idempotent) issues.add("write-not-idempotent",
        `${p}.idempotent`, `write action "${a.id}" must declare idempotent: true (it is sent with an Idempotency-Key)`);
    }
    const rev = REVERSIBILITY.find((r) => r === a.reversibility);
    if (rev === undefined) issues.add("bad-shape", `${p}.reversibility`, `reversibility must be ${REVERSIBILITY.join("|")}`);
    const cap = a.capability === null ? (a.kind === "read" ? capability : null) : checkCapability(a.capability, `${p}.capability`, declared, issues);
    if (a.kind === "write" && cap !== null && !isWriteCapability(cap)) issues.add("write-missing-capability",
      `${p}.capability`, `write action "${a.id}" needs a create|update|delete capability`);
    if (cap !== null) actions.push({ id: a.id, label: a.label, kind: a.kind, capability: cap, idempotent: a.idempotent,
      reversibility: rev ?? "reversible" });
  }
  const slotIds = new Set<string>();
  for (const [i, s] of spec.escapeSlots.entries()) {
    if (slotIds.has(s.id)) issues.add("duplicate-id", `screen.escapeSlots[${i}].id`, `duplicate slot id "${s.id}"`);
    slotIds.add(s.id);
  }

  issues.done();
  if (organ === null || entity === null || capability === null) throw new TypeError("unreachable: issues were reported");
  return { spec, organ, entity, capability, columns, sections, editable: spec.editable, bind, metrics, relations, actions };
}

function checkCapability(c: string, path: string, declared: ReadonlySet<string>, issues: Issues): Capability | null {
  if (!isCapability(c)) { issues.add("role-name-capability", path,
    `"${c}" is not a capability ("entity:action"); role names are not permissions`); return null; }
  if (!declared.has(c)) { issues.add("unknown-capability", path, `capability "${c}" is not granted by any EDG allow rule`); return null; }
  return c;
}

/** Validates sample/preview data against the EDG: every row typed, floats in money rejected, unknown fields rejected. */
export function parseDataset(raw: unknown, edg: Edg): Dataset {
  const issues = new Issues();
  const out: Record<string, Row[]> = {};
  if (!isRecord(raw)) { issues.add("bad-data", "data", "expected { entity: rows[] }"); issues.done(); return out; }
  for (const [entityId, rows] of Object.entries(raw)) {
    if (entityId === "$schema") continue;
    const ent = edg.entities[entityId];
    if (ent === undefined) { issues.add("unknown-entity", `data.${entityId}`, "not an EDG entity"); continue; }
    if (!isList(rows)) { issues.add("bad-data", `data.${entityId}`, "expected an array of rows"); continue; }
    const list: Row[] = [];
    const ids = new Set<string>();
    for (const [i, r] of rows.entries()) {
      const p = `data.${entityId}[${i}]`;
      if (!isRecord(r) || typeof r["id"] !== "string") { issues.add("bad-data", p, "row needs a string id"); continue; }
      if (ids.has(r["id"])) issues.add("duplicate-id", `${p}.id`, `duplicate id "${r["id"]}"`);
      ids.add(r["id"]);
      for (const k of Object.keys(r)) if (!ent.fields.some((f) => f.key === k)) issues.add("unknown-field", `${p}.${
        k}`, `"${k}" is not a field of "${entityId}"`);
      const values: Record<string, Row["values"][string]> = {};
      for (const f of ent.fields) {
        try { values[f.key] = parseCell(f, r[f.key]); } catch (err) { issues.add(f.kind === "money_minor" ? "float-money" : "bad-data", `${p}.${
          f.key}`, err instanceof FieldError ? err.message : "bad value"); }
      }
      list.push({ id: r["id"], values });
    }
    out[entityId] = list;
  }
  issues.done();
  return nameLinks(out, edg);
}

/** Gives every row the names of the records it links to; the ids stay in `values` for writes. */
function nameLinks(data: Readonly<Record<string, readonly Row[]>>, edg: Edg): Dataset {
  const names = new Map(Object.entries(data).map(([id, rows]) => {
    const f = titleField(edg.entities[id]?.fields ?? []);
    return [id, new Map(rows.map((r) => [r.id, f === null ? null : (r.values[f.key] ?? null)]))] as const;
  }));
  return Object.fromEntries(Object.entries(data).map(([id, rows]) => {
    const links = (edg.entities[id]?.fields ?? []).filter((f) => f.ref !== null);
    return [id, links.length === 0 ? rows : rows.map((r) => {
      const labels = Object.fromEntries(links.flatMap((f) => {
        const name = names.get(f.ref ?? "")?.get(String(r.values[f.key]));
        return typeof name === "string" && name !== "" ? [[f.key, name] as const] : [];
      }));
      return Object.keys(labels).length === 0 ? r : { ...r, labels };
    })];
  }));
}

/** The organ input for a resolved screen, data and capability grants. */
export function organInput(screen: ResolvedScreen, data: Dataset, grants: ReadonlySet<Capability>): OrganInput {
  const relations: RelationInput[] = screen.relations.map((r) => ({ id: r.id, label: r.label, via: r.via, columns: r.columns,
    rows: data[r.entity.id] ?? [] }));
  return {
    screenId: screen.spec.id,
    entityLabel: screen.spec.title,
    fields: screen.entity.fields,
    columns: screen.columns,
    sections: screen.sections,
    editable: screen.editable,
    bind: screen.bind,
    metrics: screen.metrics,
    relations,
    actions: screen.actions,
    grants,
    rows: data[screen.entity.id] ?? [],
  };
}
