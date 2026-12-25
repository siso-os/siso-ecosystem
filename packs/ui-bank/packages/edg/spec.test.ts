// The reader on its own: these run wherever spec.ts is copied to (`adopt --add edg-spec`), so they import only Node and spec.ts.
import assert from "node:assert/strict";
import { test } from "node:test";
import { EdgSpecError, ENTITY_KEYS, FIELD_OPTIONS, FIELD_TYPES, GRAPH_KEYS, parseGraph, SENSITIVITIES } from "./spec.ts";

const FIELDS = {
  id: "uuid public generated",
  number: "text internal required unique once max=20",
  total: "bigint minor_money required min=0",
  status: "enum internal default=draft values=draft|sent|paid final=paid",
};
const bill = (fields: Record<string, string> = {}, over: Record<string, unknown> = {}): Record<string, unknown> => ({
  path: "/bills", table: "bills", primaryKey: "id", fields: { ...FIELDS, ...fields }, scopes: { shop: "" }, rules: ["allow owner * * @shop"], ...over,
});
const graph = (over: Record<string, unknown> = {}, entity = bill()): Record<string, unknown> => ({
  edg: 2, name: "corner-shop", schema: "shop", tenant: "shop_id", tiers: { owner: "privileged" },
  idempotency: true, audit: true, cursorPagination: true, pageSize: 50, entities: { bill: entity }, ...over,
});
const refused = (input: unknown, says: RegExp): void =>
  assert.throws(() => parseGraph(input), (e: unknown) => e instanceof EdgSpecError && says.test(e.message));

test("a graph is read into its entities, fields and rules", () => {
  const [entity] = parseGraph(graph()).entities;
  assert.equal(entity?.entity, "bill");
  assert.deepEqual(entity?.fields.map((f) => f.name), ["id", "number", "total", "status"]);
  assert.deepEqual(entity?.fields[1], {
    name: "number", type: "text", tag: "internal", required: true, nullable: false, generated: false, unique: true, once: true, max: 20,
  });
  assert.deepEqual(entity?.fields[3]?.final, ["paid"]);
  assert.deepEqual(entity?.rules[0]?.actions, ["list", "get", "create", "update", "delete"]);
});

test("the lists of words are the words the reader takes: each one is read, and any other is refused", () => {
  const value: Record<string, string> = { max: "=9", min: "=1", values: "=a|b", final: "=b", default: "=a", ref: "=bill" };
  const shape: Record<string, string> = {
    generated: "uuid public", ref: "uuid public nullable", nullable: "text public", required: "text public",
    default: "enum public values=a|b", values: "enum public nullable", final: "enum public required values=a|b",
  };
  for (const option of FIELD_OPTIONS) {
    const extra = `${shape[option] ?? "int public nullable"} ${option}${value[option] ?? ""}`;
    const note = { ...bill({}, { path: "/notes", table: "notes", fields: { id: FIELDS.id, extra } }) };
    assert.doesNotThrow(() => parseGraph(graph({ entities: { bill: bill(), note } })), `${option}: ${extra}`);
  }
  for (const type of FIELD_TYPES) {
    const extra = `${type} public nullable${type === "enum" ? " values=a" : ""}`;
    assert.doesNotThrow(() => parseGraph(graph({}, bill({ extra }))), type);
  }
  for (const tag of SENSITIVITIES) assert.doesNotThrow(() => parseGraph(graph({}, bill({ extra: `bigint ${tag} nullable` }))), tag);
  assert.deepEqual(Object.keys(graph()).toSorted(), [...GRAPH_KEYS].toSorted());
  assert.deepEqual(Object.keys(bill()).toSorted(), [...ENTITY_KEYS].toSorted());
  refused(graph({}, bill({ extra: "text public nullable forever" })), /^EDG_BAD_VALUE: unknown field option "forever" on extra: use required, .*\bfinal\b/);
  refused(graph({}, bill({ extra: "money public nullable" })), /type of extra/);
  refused(graph({ theme: "dark" }), /unknown top-level key theme/);
  refused(graph({}, bill({}, { label: "Bill" })), /unknown key label/);
});

test("a finished row's value must be one of the field's own, and not the one a new row starts with", () => {
  const status = (final: string, first = "draft"): unknown => graph({}, bill({ status: `enum internal default=${first} values=draft|paid final=${final}` }));
  assert.throws(() => parseGraph(status("gone")), /final "gone" is not one of its values/);
  assert.throws(() => parseGraph(status("paid", "paid")), /finished already/);
});
