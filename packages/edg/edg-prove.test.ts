// The second prover of a data graph: tables of a graph with one mistake in it and what must be said, and seeded mistakes on which it must
// say what the compiler of this package says.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { isRecord, parseJson } from '../contract/contract.api.ts';
import { edgProve as prove } from './edg-prove.core.ts';
import { buildPlan, CHECKS, EdgSpecError, parseGraph, proveStatic } from './index.ts';

const HERE = import.meta.dirname;
type Pick = <T>(from: ArrayLike<T>) => T;
/** The same draws for the same seed. */
function picks(seed: number): Pick {
  let n = seed;
  return (from) => {
    n = n * 48271 % 2147483647;
    const got = from[n % from.length];
    assert.ok(got !== undefined);
    return got;
  };
}
const times = <T>(n: number, make: (i: number) => T): T[] => Array.from({ length: n }, (_, i) => make(i));

const GRAPH = `{ "edg": 2, "tenant": "shop_id", "audit": true, "pageSize": 50, "note": null,
  "tiers": { "owner": "privileged", "staff": "", "guest": "anonymous" },
  "entities": {
    "customer": { "path": "/customers", "table": "customers", "primaryKey": "id",
      "fields": { "id": "uuid public generated", "name": "text internal required", "phone": "text pii nullable", "card": "text secret nullable" },
      "scopes": { "shop": "", "self": "id = claim:subject_id", "live": "id = true" },
      "rules": ["allow owner * * @shop", "allow staff list,get id,name @shop", "allow staff update phone @self", "allow guest get id @live"] },
    "order": { "path": "/orders", "table": "orders", "primaryKey": "id",
      "fields": { "id": "uuid public generated", "buyer": "uuid internal required ref=customer",
        "total": "bigint minor_money once default=0", "born": "timestamptz internal generated" },
      "scopes": { "shop": "", "mine": "buyer in claim:assigned_ids" },
      "rules": ["allow owner list,get,create,update * @shop", "allow staff list * @mine", "forbid staff list total"] } } }
`;
const judged = (spec: string): readonly [exit: number, violations: readonly string[]] => {
  const { exit, out } = prove(spec), said = exit === 2 ? null : parseJson(out);
  if (said === null) return [exit, []];
  assert.ok(isRecord(said) && Array.isArray(said['violations']));
  assert.equal(said['ok'], exit === 0);
  return [exit, said['violations'].map((v: unknown) => (isRecord(v) ? `${String(v['rule'])} ${String(v['at'])}` : ''))];
};
const changed = (from: string, to: string): string => {
  assert.equal(GRAPH.split(from).length, 2, `${from} is there once`);
  return GRAPH.replace(from, () => to);
};
type Edit = readonly [from: string, to: string, ...said: string[]];
const STAFF = 'list,get id,name @shop', GUEST = 'guest get id @live', GUESTS = '"allow guest get id @live"', FORBID = 'forbid staff list total';
const BUYER = 'uuid internal required ref=customer', SCOPE = 'buyer in claim:assigned_ids', NOTE = '"note": null';
const KEY = '"id": "uuid public generated", "name"';
const OWNER = '"allow owner list,get,create,update * @shop", ', LIST = '"allow staff list * @mine", ', BORN = '"born": "timestamptz internal generated"';
/** What is written instead of what, and all that must be said about it. */
const PLANTED: readonly Edit[] = [
  ['"audit": true', '"audit": false'], [NOTE, '"note": [[[[[[[1, -20]]]]]]]'], ['list,get id,name', '- -'], ['"allow owner * *', '"  allow  owner * *'],
  // Names are used once.
  [NOTE, '"tenant": "shop_id"', 'unique-id tenant'], [NOTE, '"note": [1, { "a": {}, "b": [], "a": 1 }]', 'unique-id note.2.a'],
  ['"name": "text', '"name": "text public", "name": "text', 'unique-id entities.customer.fields.name'],
  ['"/orders"', '"/customers"', 'unique-id order.path'], ['"orders"', '"customers"', 'unique-id order.table'],
  // Every table has a tenant and a rule, and each word of a rule means something.
  ['"shop_id"', '"Shop"', 'tenancy tenant'], ['"shop_id"', '""', 'tenancy tenant'],
  ['"name": "text', '"shop_id": "text', 'tenancy customer.shop_id', 'tenancy customer.rules.2'],
  [OWNER + LIST, '', 'tenancy order.rules'], [`${OWNER}${LIST}"${FORBID}"`, '', 'tenancy order.rules'],
  ...['permit staff list total', 'forbid temp list total', 'forbid staff read total', 'forbid staff list sum', `${FORBID} @shop`, 'forbid staff list',
    'forbid staff list,-,get total', 'allow staff list id', 'allow staff list id @all', 'allow staff list id shop', 'allow staff list id @shop now', '',
  ].map((rule): Edit => [FORBID, rule, 'tenancy order.rules.3']),
  ...['gone in claim:assigned_ids', 'buyer = claim:assigned_ids', 'buyer in claim:team_id', 'buyer = claim:tenant_id', 'buyer = claim:team_id x', 'buyer =',
    'buyer'].map((scope): Edit => [SCOPE, scope, 'tenancy order.scopes.mine']),
  [SCOPE, 'buyer = claim:team_id'], [SCOPE, 'buyer = false'],
  // No tier reaches what it must never see.
  [STAFF, 'list id,card @shop', 'exposure customer.card staff list @shop'], [STAFF, 'get * @shop', 'exposure customer.phone staff get @shop'],
  [STAFF, 'update id,name,card @self', 'exposure customer.card staff update @self'], [STAFF, 'get * @self'],
  ['update phone @self', 'update phone @live', 'exposure customer.phone staff update @live'],
  [GUEST, 'guest get id,name @live', 'exposure customer.name guest get @live'], [GUEST, 'guest list,get phone @self'],
  [GUEST, 'guest delete - @live', 'exposure customer guest delete'], [GUEST, 'guest create id @live', 'exposure customer guest create'],
  [GUESTS, '"allow guest * name @live", "forbid guest * *"'], [GUESTS, '"allow guest get name @live", "forbid guest list,get name"'],
  [GUESTS, '"allow guest get name @live", "forbid guest list name", "forbid staff get name"', 'exposure customer.name guest get @live'],
  [KEY, '"id": "uuid pii generated", "name"',
    'exposure customer.id staff list @shop', 'exposure customer.id staff get @shop', 'exposure customer.id guest get @live'],
  ['"id": "uuid public generated", "buyer"', '"id": "uuid secret generated", "buyer"'],
  ['"id": "uuid public generated", "buyer"', '"id": "uuid secret generated", "delete": "text public", "buyer"'],
  [OWNER, '"allow owner delete - @shop", "forbid owner delete id", ', ],
  [BORN, '"born": "timestamptz pii generated", "note": "text pii once default=x"',
    'exposure order.born staff list @mine', 'exposure order.note staff list @mine'],
  ['allow staff list * @mine', 'allow staff create,update * @mine'],
  ['bigint minor_money once', 'bigint pii once'], ['allow staff list * @mine", "forbid staff list total', 'allow staff update * @mine", "forbid staff list id'],
  // Every reference points to the generated uuid of another table, and never in a circle.
  ['ref=customer', 'ref=client', 'foreign-key order.buyer'], ['ref=customer', 'ref=', 'foreign-key order.buyer'],
  ['ref=customer', 'ref=order', 'foreign-key order'],
  [BUYER, 'text internal required ref=customer', 'foreign-key order.buyer'], [BUYER, 'uuid internal generated ref=customer', 'foreign-key order.buyer'],
  ['"phone": "text pii nullable"', '"phone": "uuid pii nullable ref=order"', 'foreign-key customer', 'foreign-key order'],
  [KEY, '"id": "uuid public", "name"', 'foreign-key customer.primaryKey'],
  [KEY, '"id": "timestamptz public generated", "name"', 'foreign-key customer.primaryKey'],
  ['"customers", "primaryKey": "id"', '"customers", "primaryKey": "key"', 'foreign-key customer.primaryKey'],
];
/** What cannot be read, which is never "nothing found". */
const UNREADABLE: readonly Edit[] = [
  ['"edg": 2', '"edg": 3'], ['"edg": 2', '"edg": "2"'], ['"edg": 2, ', ''], ['"tenant": "shop_id", ', ''],
  ...['[[[[[[[[1]]]]]]]]', 'nul', '1.5', '01', '-', '"a\\n"', '"\xe9"', '"a', '[1,]', '{,}', '{"a" 1}', '{a: 1}', '{1: 1}', '[1}', '{"a": 1]', '[1 2]', '',
  ].map((json): Edit => [NOTE, `"note": ${json}`]), [NOTE, '"note" null'], ['total"] } } }', 'total"] } }'],
  ['"staff": ""', '"staff": "boss"'], ['"staff": ""', '"Staff": ""'], ['"staff": ""', '"staff": 1'], ['uuid internal', 'guid internal'],
  ['uuid internal', 'uuid inner'], ['"name": "text internal required"', '"name": "text"'], ['"/orders"', '2'], ['"table": "orders", ', ''],
  [`"${FORBID}"`, '1'], ['"mine": "', '"m i": "'], ['"order": {', '"order ": {'], ['"buyer": "', '"9": "'],
];

test('edg_prove_fast: a graph that keeps its promises, and one planted mistake at a time', () => {
  assert.deepEqual(prove(GRAPH), { exit: 0, out: '{"tool":"edg_prove_fast","ok":true,"tables":2,"fields":8,"violations":[]}\n' });
  for (const [from, to, ...said] of PLANTED) assert.deepEqual(judged(changed(from, to)), [said.length === 0 ? 0 : 1, said], `${from} -> ${to}`);
  for (const [from, to] of UNREADABLE) assert.deepEqual(prove(changed(from, to)), { exit: 2, out: '' }, `${from} -> ${to}`);
  const none = '{"edg":2,"tenant":"a","tiers":{},"entities":{}}';
  for (const bad of ['', '[]', '"a"', `${GRAPH}}`, `${GRAPH}1`, `x${GRAPH}`, none]) assert.deepEqual(prove(bad), { exit: 2, out: '' }, bad);
});

const PACKS = join(HERE, '../../packs/business-starter/packs/industries');
const GRAPHS = [GRAPH, ...readdirSync(PACKS).map((name) => readFileSync(join(PACKS, name, 'edg.json'), 'latin1'))];
/** Tags, actions, tiers, scopes, references, and any word at all. */
const KINDS = [/\b(?:public|internal|pii|secret)\b/g, /\b(?:list|get|create|update|delete)\b/g, /(?<=")(?:privileged|anonymous|)(?=")/g,
  /@\w+/g, /(?<=ref=)\w+/g, /[\w@*=]+/g];
/** A graph with some words in the place of others of their kind, so that most still parse and many break a promise. */
function mistaken(pick: Pick, graph: string, much: number): string {
  let text = graph;
  for (let i = 0; i < much; i++) {
    const all = [...text.matchAll(pick(KINDS))], from = pick(all), to = pick(all)[0];
    text = text.slice(0, from.index) + to + text.slice(from.index + from[0].length);
  }
  return text;
}

test('edg_prove_fast finds what the compiler of packages/edg finds', () => {
  const pick = picks(11), seen = { cells: 0, refused: 0 };
  for (const text of [...GRAPHS, ...times(600, () => mistaken(pick, pick(GRAPHS), pick([1, 2])))]) {
    const [exit, said] = judged(text);
    if (exit === 2 || said.some((v) => v.startsWith('unique-id'))) continue; // the compiler sees only the last of two
    try {
      const { violations } = proveStatic(buildPlan(parseGraph(parseJson(text))));
      const cells = violations.filter((v) => v.check === CHECKS.P1 || v.check === CHECKS.P2 || v.check === CHECKS.P8)
        .map((v) => `exposure ${v.entity}${v.field === undefined ? '' : `.${v.field}`} ${v.tier} ${v.action}${v.scope === undefined ? '' : ` @${v.scope}`}`);
      assert.deepEqual(said.toSorted(), cells.toSorted(), text);
      seen.cells += cells.length;
    } catch (e) {
      if (!(e instanceof EdgSpecError)) throw e;
      if (!['EDG_RELATION', 'EDG_SCOPE'].includes(e.code)) continue; // the rest is about SQL and defaults, which are the compiler's
      assert.equal(exit, 1, `${e.message}\n${text}`);
      seen.refused++;
    }
  }
  assert.ok(seen.cells > 50 && seen.refused > 10, JSON.stringify(seen));
});
