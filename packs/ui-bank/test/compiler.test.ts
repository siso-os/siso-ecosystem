import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ScreenSpecError, compileScreenToHtml, compileScreenToReact, parseDataset, parseEdg, validateScreen } from "../packages/compiler/index.ts";
import type { Edg, IssueCode } from "../packages/compiler/index.ts";
import { emitCss, preset } from "../packages/dna/index.ts";
import { FIELD_OPTIONS } from "../packages/edg/index.ts";

/** A Bedrock EDG v2 graph (siso-ecosystem/packages/edg/spec.ts accepts this exact shape). */
const graph = (entities: Record<string, unknown>): Record<string, unknown> => ({
  edg: 2, name: "roastery-shop", schema: "shop", tenant: "shop_id", idempotency: true, audit: true, cursorPagination: true, pageSize: 50,
  tiers: { owner: "privileged", staff: "" }, entities,
});
const ORDER_FIELDS: Record<string, string> = {
  id: "uuid public generated",
  customer: "text internal required max=120",
  total: "bigint minor_money nullable min=0",
  status: "enum internal nullable values=open|paid|refunded",
  placed_on: "timestamptz internal nullable",
  card_token: "text secret nullable",
  currency: "text internal default=USD min=3 max=3",
};
const entity = (fields: Record<string, string>, rules = ["allow owner list,get,update * @shop", "allow staff list,get * @shop"]): Record<string, unknown> =>
  ({
  path: "/orders", table: "orders", primaryKey: "id", fields, scopes: { shop: "" }, rules,
});
const EDG_RAW = graph({ order: entity(ORDER_FIELDS) });
const SCREEN = {
  id: "orders",
  title: "Orders",
  organ: "record-table",
  entity: "order",
  capability: "order:list",
  columns: ["customer", "total", "status", "placed_on"],
  editable: ["status"],
  actions: [{ id: "save", label: "Save", kind: "write", capability: "order:update", idempotent: true, reversibility: "reversible" }],
};
const edg: Edg = parseEdg(EDG_RAW);
const dna = preset("signal-commerce");

/** Asserts the thunk throws ScreenSpecError carrying every listed issue code. */
function rejects(thunk: () => unknown, ...codes: IssueCode[]): void {
  assert.throws(thunk, (err: unknown) => {
    assert.ok(err instanceof ScreenSpecError, String(err));
    const got = err.issues.map((i) => i.code);
    for (const c of codes) assert.ok(got.includes(c), `expected ${c}, got ${got.join(", ")}`);
    return true;
  });
}
const withField = (key: string, dsl: string): unknown => graph({ order: entity({ ...ORDER_FIELDS, [key]: dsl }) });
const screen = (over: Record<string, unknown>): unknown => ({ ...SCREEN, ...over });

describe("compiler: reads Bedrock EDG v2 and nothing else", () => {
  it("derives entity:action capabilities from tiers + allow rules and drops secret fields", () => {
    assert.deepEqual(edg.capabilities, ["order:get", "order:list", "order:update"]);
    assert.equal(edg.tenant, "shop_id");
    assert.equal(edg.entities["order"]?.fields.some((f) => f.key === "card_token"), false);
    assert.equal(edg.entities["order"]?.fields.find((f) => f.key === "total")?.currency, "USD");
  });
  it("rejects the retired siso.edg/1 dialect and keys Bedrock does not know", () => {
    rejects(() => parseEdg({ $schema: "siso.edg/1", tenant: "acme", capabilities: ["orders.read"], entities: {} }), "unknown-key", "bad-shape");
    rejects(() => parseEdg({ ...EDG_RAW, edg: 1 }), "bad-shape");
    rejects(() => parseEdg({ ...EDG_RAW, theme: "dark" }), "unknown-key");
    rejects(() => parseEdg(graph({ order: { ...entity(ORDER_FIELDS), label: "Order" } })), "unknown-key");
    rejects(() => parseEdg({ ...EDG_RAW, idempotency: false }), "write-not-idempotent");
  });
  it("reads every word Bedrock's own reader takes on a field, and refuses what that reader refuses", () => {
    const how: Record<string, string> = {
      required: "text internal required", nullable: "text internal nullable", generated: "timestamptz internal generated",
        unique: "text internal required unique",
      once: "text internal required once", max: "int internal nullable max=9", min: "int internal nullable min=1",
        values: "enum internal nullable values=a|b",
      final: "enum internal default=a values=a|b final=b", default: "int internal default=1", ref: "uuid internal nullable ref=order",
    };
    const line = (extra: string): unknown => graph({ order: entity(ORDER_FIELDS), line: { ...entity({ id: "uuid public generated", extra }), path: "/lines",
      table: "lines" } });
    for (const word of FIELD_OPTIONS) {
      const dsl = how[word] ?? `text internal nullable ${word}`;
      assert.equal(parseEdg(line(dsl)).entities["line"]?.fields.some((f) => f.key === "extra"), true, `${word}: ${dsl}`);
    }
    rejects(() => parseEdg(line("text internal nullable forever")), "unknown-key");
    // Right word by word, and still not a data model Bedrock would build: a new row would be finished before anybody touched it.
    rejects(() => parseEdg(line("enum internal default=b values=a|b final=b")), "bad-shape");
  });
});

describe("compiler: rejects float money", () => {
  it("float fields: money-like or minor_money is float-money, anything else unsupported", () => {
    rejects(() => parseEdg(withField("refund_amount", "float internal nullable")), "float-money");
    rejects(() => parseEdg(withField("tip", "float minor_money nullable")), "float-money");
    rejects(() => parseEdg(withField("weight", "float internal nullable")), "unsupported-kind");
  });
  it("money-like names typed as text, fractional bounds, float data and a missing currency", () => {
    rejects(() => parseEdg(withField("price", "text internal nullable")), "float-money");
    rejects(() => parseEdg(withField("deposit", "bigint minor_money nullable min=0.5")), "float-money");
    rejects(() => parseDataset({ order: [{ id: "o1", customer: "Acme", total: 19.99 }] }, edg), "float-money");
    const { currency: _c, ...noCurrency } = ORDER_FIELDS;
    rejects(() => parseEdg(graph({ order: entity(noCurrency) })), "bad-shape");
  });
  it("money bindings must be money_minor and metric floors must be integers", () => {
    rejects(() => validateScreen({ id: "led", title: "Ledger", organ: "ledger-money-view", entity: "order", capability: "order:list", columns: ["customer"],
      bind: { amount: "customer", status: "status", date: "placed_on" } }, edg), "float-money");
    rejects(() => validateScreen({ id: "k", title: "K", organ: "kpi-telemetry-strip", entity: "order", capability: "order:list", bind: {
      date: "placed_on" }, metrics: [{ field: "total", floor: 99.5 }] }, edg), "float-money");
  });
});

describe("compiler: rejects missing or bogus capabilities", () => {
  it("write actions need an explicit write capability and idempotent: true", () => {
    rejects(() => validateScreen(screen({ actions: [{ id: "save", label: "Save", kind: "write", idempotent: true }] }), edg), "write-missing-capability");
    rejects(() => validateScreen(screen({ actions: [{ id: "save", label: "Save", kind: "write", capability: "order:update" }] }), edg),
      "write-not-idempotent");
    rejects(() => validateScreen(screen({ actions: [{ id: "save", label: "Save", kind: "write", capability: "order:list", idempotent: true }] }), edg),
      "write-missing-capability");
    rejects(() => validateScreen(screen({ actions: [] }), edg), "write-missing-capability");
  });
  it("capabilities must be granted by a rule and never role names", () => {
    rejects(() => validateScreen(screen({ capability: "order:delete" }), edg), "unknown-capability");
    rejects(() => validateScreen(screen({ capability: "admin" }), edg), "role-name-capability");
    rejects(() => validateScreen(screen({ capability: "orders.read" }), edg), "role-name-capability");
    rejects(() => parseEdg(graph({ order: entity(ORDER_FIELDS, ["allow admin * * @shop"]) })), "role-name-capability");
  });
  it("approval queues and wizards must declare their writes", () => {
    const qEdg = parseEdg(graph({ item: { ...entity({ id: "uuid public generated", t: "text internal required",
      r: "enum internal required values=reversible|money|one_way_door", b: "text internal nullable", a: "text internal nullable" }), path: "/items",
        table: "items" } }));
    const q = { id: "q", title: "Q", organ: "approval-queue", entity: "item", capability: "item:list", bind: { title: "t", reversibility: "r", before: "b",
      after: "a" } };
    rejects(() => validateScreen({ ...q, actions: [{ id: "approve", label: "Approve", kind: "write", capability: "item:update", idempotent: true }] },
      qEdg), "missing-part");
    rejects(() => validateScreen({ id: "w", title: "W", organ: "form-wizard", entity: "order", capability: "order:list", sections: [{ id: "s", title: "S",
      fields: ["customer"] }] }, edg), "missing-part");
  });
});

describe("compiler: rejects unknown fields, entities, organs and keys", () => {
  it("unknown columns, secret fields, editable fields, bindings and relations", () => {
    rejects(() => validateScreen(screen({ columns: ["customer", "ssn"] }), edg), "unknown-field");
    rejects(() => validateScreen(screen({ columns: ["customer", "card_token"] }), edg), "unknown-field");
    rejects(() => validateScreen(screen({ editable: ["discount"] }), edg), "unknown-field");
    rejects(() => validateScreen(screen({ editable: ["id"], columns: ["id"] }), edg), "bad-shape");
    rejects(() => validateScreen(screen({ relations: [{ id: "x", label: "X", entity: "invoice", via: "order", columns: [] }] }), edg), "unknown-entity");
    rejects(() => parseDataset({ order: [{ id: "o1", customer: "Acme", secret: "x" }] }, edg), "unknown-field");
  });
  it("unknown organ, entity and spec keys; every issue is reported at once", () => {
    rejects(() => validateScreen(screen({ organ: "carousel", entity: "invoice", columns: ["nope"], theme: "red" }), edg), "unknown-organ", "unknown-entity",
      "unknown-key");
    rejects(() => validateScreen(screen({ bind: { amount: "total" } }), edg), "unknown-key");
    const { id: _id, ...noId } = ORDER_FIELDS;
    rejects(() => parseEdg(graph({ order: entity(noId) })), "bad-shape");
  });
});

describe("compiler: rejects HTML / script injection", () => {
  const attacks = ["<script>alert(1)</script>", "Orders\" onmouseover=\"alert(1)", "javascript:alert(1)", "<img src=x onerror=alert(1)>",
    "&#60;script&#62;", "`${alert(1)}`"];
  for (const attack of attacks) {
    it(`title ${JSON.stringify(attack).slice(0, 36)}`, () => rejects(() => validateScreen(screen({ title: attack }), edg), "unsafe-text"));
  }
  it("action labels, section titles, enum values, slot components and field labels", () => {
    rejects(() => validateScreen(screen({ actions: [{ id: "save", label: "<b>Save</b>", kind: "write", capability: "orders.write", idempotent: true }] }),
      edg), "unsafe-text");
    rejects(() => validateScreen(screen({ escapeSlots: [{ id: "x", region: "aside", component: "X onload=1", note: "" }] }), edg), "unsafe-text");
    rejects(() => validateScreen(screen({ escapeSlots: [{ id: "x", region: "aside", component: "Note", note: "<iframe>" }] }), edg), "unsafe-text");
    rejects(() => parseEdg(withField("status", "enum internal nullable values=open|<svg>")), "unsafe-text");
    rejects(() => parseEdg(withField("Customer<script>", "text internal nullable")), "bad-shape");
  });
  it("hostile data values are escaped, never rejected or executed", () => {
    const data = parseDataset({ order: [{ id: "o1", customer: "</script><script>alert(1)</script>", total: 100, status: "open",
      placed_on: "2026-01-02" }] }, edg);
    const html = compileScreenToHtml(SCREEN, edg, dna, { data });
    assert.doesNotMatch(html, /<script/, "the HTML preview ships no script at all");
    assert.match(html, /&lt;\/script&gt;&lt;script&gt;alert\(1\)/);
  });
});

describe("compiler: HTML emitter", () => {
  const data = parseDataset({ order: [{ id: "o1", customer: "Acme", total: 1999, status: "paid", placed_on: "2026-11-02" }, { id: "o2",
    customer: "Roastery Co", total: "12000000000000000001", status: "open", placed_on: "2026-11-03" }] }, edg);
  const html = compileScreenToHtml(SCREEN, edg, dna, { data, nav: [{ id: "orders", title: "Orders", href: "orders.html" }, { id: "kpi", title: "Pulse",
    href: "kpi.html" }] });
  it("is a complete, landmarked, responsive document", () => {
    assert.ok(html.startsWith("<!doctype html>\n<html lang=\"en\" data-dna=\"signal-commerce\""));
    for (const needle of ['<meta name="viewport" content="width=device-width, initial-scale=1">', 'role="banner"', '<main id="main"',
      '<nav class="ui-nav" aria-label="Screens">', 'aria-current="page"', 'class="ui-skip" href="#main"', 'data-testid="screen-orders"',
        'data-organ="record-table"', "@media (max-width: 640px)"]) assert.ok(html.includes(needle), needle);
  });
  it("says the title once, names the app in plain words and shows no build notes", () => {
    assert.equal(html.match(/<h1>/g)?.length, 1);
    assert.match(html, /<div class="ui-app"><span class="ui-app-mark" aria-hidden="true">R<\/span><span>Roastery shop<\/span><\/div>/);
    assert.doesNotMatch(html, /shop_id|DNA ·|capability <code>|role="contentinfo"/);
    const signed = compileScreenToHtml(screen({ escapeSlots: [{ id: "legal", region: "footer", component: "Legal", note: "Terms" }] }), edg, dna, { data });
    assert.match(signed, /<footer class="ui-footer" role="contentinfo"><div class="ui-slot"/,
      "a footer appears when the screen has something to put in it");
  });
  it("gives every kind of screen the table basics, not only the record table", () => {
    const base = emitCss(dna);
    for (const rule of [".ui-table {", ".ui-table td {", ".ui-table th {", ".ui-table-wrap {"]) assert.ok(base.includes(rule), rule);
  });
  it("carries exact money and is deterministic", () => {
    assert.ok(html.includes("$19.99"));
    assert.ok(html.includes("$120,000,000,000,000,000.01"));
    assert.ok(html.includes('data-sort-value="12000000000000000001"'));
    assert.equal(html, compileScreenToHtml(SCREEN, edg, dna, { data, nav: [{ id: "orders", title: "Orders", href: "orders.html" }, { id: "kpi",
      title: "Pulse", href: "kpi.html" }] }));
  });
  it("respects capability grants", () => {
    const viewer = compileScreenToHtml(SCREEN, edg, dna, { data, grants: [] });
    assert.doesNotMatch(viewer, /<td[^>]*data-editable="true"/);
    assert.match(html, /<td[^>]*data-editable="true"/);
  });
  it("keeps escape-slot previews inert during loading and errors", () => {
    const spec = screen({ escapeSlots: [{ id: "promo", region: "aside", component: "PromoCard", note: "Seasonal promo" }] });
    for (const [opts, state] of [[{ loading: true }, /role="status" aria-busy="true" data-state="loading"/], [{ error: "<offline>" },
      /role="alert" data-state="error">&lt;offline&gt;/]] as const) {
      const preview = compileScreenToHtml(spec, edg, dna, { data, ...opts });
      assert.match(preview, /<aside aria-label="Notes"><div class="ui-slot" data-preview-slot="promo"/);
      assert.match(preview, /data-component="PromoCard" data-testid="slot-promo">Custom slot preview <strong>PromoCard<\/strong>/);
      assert.match(preview, state);
      assert.doesNotMatch(preview, /data-slot=|<script/);
    }
  });
});

describe("compiler: React emitter", () => {
  const tsx = compileScreenToReact(SCREEN, edg, dna);
  it("emits a typed React 19 adapter with no any, no non-null and no effects", () => {
    assert.doesNotMatch(tsx, /\bany\b/);
    assert.doesNotMatch(tsx, /useEffect|useLayoutEffect/);
    assert.doesNotMatch(tsx, /[\w)\]]!\./);
    assert.match(tsx, /import \{ use, useState \} from "react";/);
    assert.match(tsx, /const initial = use\(rows\);/);
    assert.match(tsx, /readonly rows: Promise<readonly Row\[\]>;/);
    assert.match(tsx, /send\(editRequest\(cmd, ENTITY\)\)/);
    assert.match(tsx, /readonly total: bigint \| null;/);
    assert.match(tsx, /readonly status: "open" \| "paid" \| "refunded" \| null;/);
    assert.match(tsx, /currency: parseCurrency\("USD"\), min: 0n/);
    assert.match(tsx, /capability: parseCapability\("order:update"\), idempotent: true/);
    assert.match(tsx, /export function Orders\(/);
    assert.match(tsx, /export const DNA_ID = "signal-commerce";/);
  });
  it("is deterministic and fails closed like the HTML emitter", () => {
    assert.equal(tsx, compileScreenToReact(SCREEN, edg, dna));
    rejects(() => compileScreenToReact(screen({ title: "<script>" }), edg, dna), "unsafe-text");
  });
});
