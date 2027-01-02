// Three questions: is each rule right (tables of an input and what it must say), does every build say the same as the rule (seeded inputs,
// planted mistakes among them), and does the launcher refuse a build it cannot trust. The workflow blood-tools.yml sets SISO_BLOOD_TOOLS to
// the builds it made; without it the native way has a stand-in here, and the wasm beside this file is compared all the same.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { findSecrets, isRecord, parseJson } from '../contract/contract.api.ts';
import { buildPlan, CHECKS, EdgSpecError, parseGraph, proveStatic } from '../edg/index.ts';
import {
  clearWasmCache,
  proveEdgFast,
  run,
  runDietFast,
  runOssGateFast,
  TOOLS,
  verifyWasmIntegrity,
  wasmCacheStats,
  type Tool,
  type Ways,
} from './index.ts';
import { MOST } from './runner.ts';
import { isRandom, SHAPES } from './oss-gate.core.ts';

const HERE = import.meta.dirname, NAMED = process.env['SISO_BLOOD_TOOLS'] ?? '';
// A host names the folder before anything is built into it, so a folder that is not there is no build. The workflow reads its sums after this.
const BUILDS = existsSync(NAMED) ? NAMED : '';
const { diet_fast: diet, oss_gate_fast: gate, edg_prove_fast: prove } = TOOLS;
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
const folder = (t: TestContext): string => {
  const dir = mkdtempSync(join(tmpdir(), 'blood-tools-'));
  t.after(() => { rmSync(dir, { recursive: true }); });
  return dir;
};

// ---- diet_fast ----
const HEADER = { cap: '500', line: '0', exit: '0', handle: 'ab12', label: 'npm-test' };
const log = (body: string, more: Partial<typeof HEADER> = {}): string =>
  `siso.diet/1 ${Object.entries({ ...HEADER, ...more }).map(([k, v]) => `${k}=${v}`).join(' ')}\n${body}`;
const lines = (n: number): string => times(n, (i) => `line ${i + 1}\n`).join('');

test('diet_fast: short output, a failure and an unreadable question', () => {
  for (const whole of ['', 'a\nb', 'x'.repeat(500)]) assert.deepEqual(diet(log(whole)), { exit: 0, out: whole });
  assert.deepEqual(diet(log(lines(900), { exit: '1' })), { exit: 0, out: lines(900) });
  assert.deepEqual(diet(log(lines(99), { cap: '1000' })), { exit: 0, out: lines(99) });
  const heads = [{ cap: '1e3' }, { cap: '' }, { line: '1234567890' }, { exit: '-1' }, { handle: 'AB' }, { handle: '' }, { label: 'a/b' }, { label: 'a b=1' }];
  for (const bad of ['', log('').trimEnd(), `x${log('a')}`, ...heads.map((h) => log('a', h))]) assert.deepEqual(diet(bad), { exit: 2, out: '' }, bad);
});

test('diet_fast: the first lines, how to get the rest, the last lines', () => {
  const mark = (rest: string, size: string): string => `[siso-spill ab12 npm-test ${size}; ${rest}; exact bytes: siso-spill cat ab12]\n`;
  const all = lines(200), last = all.slice(all.indexOf('line 185\n'));
  const middle = mark('elided lines 39-184; More: siso-spill show ab12 --lines 39:119 | --grep PAT', '1,692 B 200 lines');
  assert.deepEqual(diet(log(all)), { exit: 0, out: lines(38) + middle + last });
  assert.equal(diet(log(all, { cap: '1' })).out, diet(log(all)).out, 'a cap below 500 is 500');
  assert.match(diet(log(all, { label: '' })).out, /\n\[siso-spill ab12 1,692 B 200 lines; /);
  assert.match(diet(log(lines(60) + '-'.repeat(200))).out, /elided lines 39-61; More: siso-spill show ab12 --lines 39:61 /, 'no more lines than there are');
  const flat = '0123456789'.repeat(200_000), bytes = mark('showing bytes 0-300; More: siso-spill cat ab12 --bytes 300:4300', '2,000,000 B 1 lines');
  assert.equal(diet(log(flat)).out, `${flat.slice(0, 300)}\n${bytes}`);
  // Long lines are cut, at a place where a character starts, and say how much is gone.
  const wide = `${'a'.repeat(400)}\nab\xc3\xa9\xc3\xa9\n${'\x80'.repeat(300)}`;
  assert.equal(diet(log(wide, { line: '3' })).out, `aaa[+397 B]\nab[+4 B]\n[+300 B]\n${mark('lines cut at 3 B', '708 B 3 lines')}`);
  assert.match(diet(log(wide, { line: '6' })).out, /\nab\xc3\xa9\xc3\xa9\n/, 'a line of exactly that width is whole');
});

// ---- oss_gate_fast ----
const ask = (text: string, ...terms: string[]): string => `siso.oss-gate/1 terms=${terms.length}\n${[...terms, text].join('\n')}`;
const PEM = ['-----BEGIN', 'RSA PRIVATE', 'KEY-----'].join(' ');
const LETTERS = 'ABCDEFGHJKMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789';
const token = (pick: Pick, n: number): string => times(n, () => pick(LETTERS)).join('');
const TOKEN = ['Zq8vN3kP1x', 'R7tY2wM5bC9dF4'].join('');
const found = (question: string): string[] => {
  const { exit, out } = gate(question), said = parseJson(out);
  assert.ok(isRecord(said) && Array.isArray(said['findings']) && said['tool'] === 'oss_gate_fast');
  assert.deepEqual([said['ok'], exit], said['findings'].length === 0 ? [true, 0] : [false, 1]);
  return said['findings'].map((f: unknown) => (isRecord(f) ? Object.values(f).join(' ') : ''));
};

test('oss_gate_fast: says where and what kind, never the value', () => {
  for (const [question, ...want] of [
    [ask('')], [ask('plain words\nand more', 'Osterdam')],
    [ask('one\nfor OSTER dam, now\noster_dam', 'Zed Co', 'Oster-Dam'), '2 private-term term#2', '3 private-term term#2'],
    [ask('Osterdams\nxOsterdam\nOster\nDam\nosterdam\xe9\n9osterdam', 'osterdam')],
    [ask('see zedco/zed.co', 'zed co', 'ZEDCO'), '1 private-term term#1', '1 private-term term#2'],
    [ask('zedzed zed', 'zed'), '1 private-term term#1'], [ask('ze zed_co zed', 'zed'), '1 private-term term#1'],
    [ask(`${PEM}\nPRIVATE KEY -----BEGIN\n-----BEGIN CERTIFICATE-----`), '1 private-key pem'],
    [ask(`a = "${TOKEN}";`), '1 high-entropy token(24)'], [ask(`x ghp_${'a1'.repeat(18)}`), '1 known-token github-token'],
    [ask(`x ghp_${'a1'.repeat(17)}b xghp_${'a1'.repeat(18)} getElementsByClassNameAndMore1 0123456789abcdef0123456789abcdef`)],
  ] as const) assert.deepEqual(found(question), want, question);
  const { out } = gate(ask(`${TOKEN} Osterdam\n`, 'osterdam'));
  assert.equal(out, '{"tool":"oss_gate_fast","ok":false,"bytes":34,"findings":[{"line":1,"rule":"private-term","tag":"term#1"},'
    + '{"line":1,"rule":"high-entropy","tag":"token(24)"}]}\n');
  for (const bad of ['', 'siso.oss-gate/1 terms=0', 'siso.oss-gate/1 terms=1\nzed', ask('x', '--'), ask('x', 'zed', ''), `x${ask('')}`]) {
    assert.deepEqual(gate(bad), { exit: 2, out: '' }, bad);
  }
});

test('oss_gate_fast: every kind of token of the full gate, and few that are none', () => {
  const pick = picks(7);
  for (const [starts, least, tag] of SHAPES) {
    const secret = `${starts}${token(pick, least)}`;
    assert.deepEqual(found(ask(`key: ${secret}`)), [`1 known-token ${tag}`], starts);
    assert.ok(!found(ask(secret.slice(0, -1))).includes(`1 known-token ${tag}`), `${starts} and one letter too few`);
    // The full gate wants capitals in an AWS key, and more than its start of a JWT or an OpenAI key.
    if (tag !== 'jwt' && tag !== 'openai-key') assert.equal(findSecrets(`key: ${tag === 'aws-access-key' ? secret.toUpperCase() : secret}`)[0]?.id, tag);
  }
  assert.ok(times(400, () => isRandom(token(pick, 32))).filter(Boolean).length > 380);
  const twenty = 'aB3dE6gH9jK2mN5pQ8sT';
  assert.ok(isRandom(twenty));
  assert.ok(isRandom(`${twenty.repeat(60).slice(0, 1024)}${'a'.repeat(9000)}`), 'the first 1024 characters decide');
  // Too short; the same three again and again; one kind of letter missing; no digit; three words in a row.
  const none = [twenty.slice(1), 'aB3'.repeat(9), twenty.toLowerCase(), twenty.toUpperCase(), twenty.replace(/\d/g, 'x'), 'abcdefghijKLMNOPQRST0123456789'];
  assert.deepEqual(none.filter(isRandom), []);
  for (const [name, size] of [['sha256-', 43], ['sha384-', 64], ['sha512-', 86]] as const) {
    const sum = token(pick, size);
    assert.deepEqual([name + sum, `${name}${sum}x`, sum].map(isRandom), [false, true, true], `${name} is a lockfile's checksum at its own length only`);
  }
});

// ---- edg_prove_fast ----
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

// ---- every build says what the rule says ----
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
const PIECES = ['a', 'word ', '\n', '\n\n', '\xc3\xa9', '\x80', 'z'.repeat(90), '0123456789 '.repeat(40), '\r\n', '', '\0', '[', '\t'];
const SPOTS = ['Oster', 'dam', '-', ' ', '\n', 'OSTERDAM', 'zed', 'Co', '_', '\xe9', '/', '=', PEM, 'PRIVATE KEY', '-----BEGIN ', 'sha256-', '"',
  ...SHAPES.map(([starts]) => starts)];
const digits = (pick: Pick, most: number): string => String(Number(times(4, () => pick('0123456789')).join('')) % most);

function questions(tool: Tool, pick: Pick): string {
  if (tool === 'edg_prove_fast') {
    const text = mistaken(pick, pick(GRAPHS), pick([0, 1, 1, 2, 3, 9])), at = pick(times(text.length, (i) => i));
    return pick([0, 0, 0, 0, 0, 1]) === 0 ? text : text.slice(0, at) + pick(['', '"', '}', ',', '\\', '\xe9', '1', ' ', '[']) + text.slice(at + 1);
  }
  if (tool === 'oss_gate_fast') {
    const text = times(pick([1, 9, 60, 300]), () => pick([pick(SPOTS), pick(SPOTS), token(pick, pick([1, 5, 19, 20, 40])), '\n'])).join('');
    return ask(text, ...pick([[], ['osterdam'], ['zed co', 'Oster-Dam'], ['\xe9'], ['z!', 'zz'], ['zed', '!']]));
  }
  const body = times(pick([0, 3, 40, 400]), () => pick(PIECES)).join('');
  const exit = pick(['0', '0', '0', '0', '0', '7']), label = pick(['', 'x', 'x', '!']);
  return log(body, { cap: digits(pick, 3000), line: pick(['0', '0', '1', '7', '80', '85']), exit, label });
}
/** The inputs on which a build and the rule differ. */
const differ = (tool: Tool, inputs: readonly string[], ways: Ways, by: string): string[] => inputs.filter((input) => {
  const { exit, out } = TOOLS[tool](input), ran = run(tool, input, ways);
  assert.equal(ran.by, by);
  return ran.exit !== exit || ran.out !== out;
});
const inputsOf = (tool: Tool): string[] => {
  const pick = picks(tool.length * 1009), tables = { diet_fast: [log(lines(200)), log('x', { cap: 'x' })], oss_gate_fast: [ask(TOKEN, 'zed'), ''],
    edg_prove_fast: [...PLANTED, ...UNREADABLE].map(([from, to]) => changed(from, to)) } satisfies Record<Tool, string[]>;
  return [...tables[tool], ...times(400, () => questions(tool, pick))];
};

test('the inputs reach all that the tools can say', () => {
  for (const tool of ['oss_gate_fast', 'edg_prove_fast'] as const) {
    const exits = inputsOf(tool).map((i) => TOOLS[tool](i).exit);
    for (const exit of [0, 1, 2]) assert.ok(exits.filter((e) => e === exit).length > 10, `${tool} ends with ${exit}`);
  }
  const outs = inputsOf('diet_fast').map((i) => diet(i).out);
  for (const way of ['elided lines', 'showing bytes', 'lines cut at']) assert.ok(outs.some((o) => o.includes(way)), way);
});

test('the wasm says what the rule says, and imports nothing', () => {
  // The one that is kept here, and the one that was just built, where one was.
  for (const home of [HERE, ...(existsSync(join(BUILDS, 'edg_prove_fast.wasm')) ? [BUILDS] : [])]) {
    assert.deepEqual(differ('edg_prove_fast', inputsOf('edg_prove_fast'), { builds: '', home }, 'wasm'), [], home);
  }
});

test('the native builds say what the rules say', (t) => {
  if (BUILDS === '') {
    // Nothing was built: a stand-in that answers one question the way the rule does has to be caught on the two others.
    const ways = standIn(t, 'edg_prove_fast', `cat > /dev/null; printf '%s\\n' '${prove(GRAPH).out.trim()}'`);
    assert.equal(differ('edg_prove_fast', [GRAPH, changed('ref=customer', 'ref=client'), ''], ways, 'native').length, 2);
    return;
  }
  for (const tool of ['diet_fast', 'oss_gate_fast', 'edg_prove_fast'] as const) {
    assert.deepEqual(differ(tool, inputsOf(tool), { builds: BUILDS, home: BUILDS }, 'native'), [], tool);
  }
});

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

// ---- the launcher ----
const sums = (dir: string, name: string): string => `${createHash('sha256').update(readFileSync(join(dir, name))).digest('hex')}  ${name}\n`;
/** A native build that is a shell script, and the sums that name it. */
function standIn(t: TestContext, tool: Tool, script = 'IFS= read -r line; eval "$line"'): { builds: string; home: string; file: string } {
  const dir = folder(t), name = `${tool}-${process.platform}-${process.arch}`, file = join(dir, name);
  writeFileSync(file, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  writeFileSync(join(dir, 'SHA256SUMS'), sums(dir, name));
  return { builds: dir, home: dir, file };
}

test('the launcher takes the fastest build there is, and hands it every byte', (t) => {
  const every = times(256, (i) => String.fromCharCode(i)).join(''), home = folder(t), said = standIn(t, 'oss_gate_fast');
  assert.deepEqual(run('diet_fast', every, standIn(t, 'diet_fast', 'cat')), { exit: 0, out: every, by: 'native' });
  assert.deepEqual(run('oss_gate_fast', 'echo "{}"; exit 1\n', said), { exit: 1, out: '{}\n', by: 'native' });
  assert.deepEqual(run('oss_gate_fast', 'exit 2\n', said), { exit: 2, out: '', by: 'native' });
  assert.deepEqual(run('diet_fast', log('a'), { builds: home, home }), { exit: 0, out: 'a', by: 'ts' });
  assert.deepEqual(run('edg_prove_fast', GRAPH, { builds: home, home }), { ...prove(GRAPH), by: 'ts' });
  assert.deepEqual(run('diet_fast', log('x'.repeat(MOST))), { exit: 2, out: '', by: 'ts' }, 'more than any of them reads');
});

test('the launcher refuses a build it cannot trust', (t) => {
  const { file, ...ways } = standIn(t, 'edg_prove_fast');
  for (const script of ['kill -9 $$', 'exit 0', 'echo "{"; exit 1', 'echo "{}"; exit 2', 'echo "{}"; exit 3', '']) {
    assert.throws(() => run('edg_prove_fast', `${script}\n`, ways), /which is no answer/, script);
  }
  assert.throws(() => run('diet_fast', 'echo "{}"; exit 1\n', standIn(t, 'diet_fast')), /which is no answer/);
  writeFileSync(file, 'echo "{}"\n');
  assert.throws(() => run('edg_prove_fast', '', ways), /is not the build that SHA256SUMS names/);
  const home = folder(t), wasm = join(home, 'edg_prove_fast.wasm');
  // The smallest module there is, and one that wants a function from outside.
  for (const [bytes, why] of [[[], /is not edg_prove_fast/], [[1, 4, 1, 0x60, 0, 0, 2, 7, 1, 1, 0x65, 1, 0x66, 0, 0], /Import/]] as const) {
    writeFileSync(wasm, Uint8Array.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, ...bytes]));
    writeFileSync(join(home, 'SHA256SUMS'), sums(home, 'edg_prove_fast.wasm'));
    assert.throws(() => run('edg_prove_fast', GRAPH, { builds: '', home }), why);
  }
});

test('without SISO_BLOOD_TOOLS a build is looked for where every native binary is, and one that is not ours is an error', (t) => {
  const { SISO_BLOOD_TOOLS: _named, SISO_NATIVE_OFF: _off, ...rest } = process.env;
  const ask = (env: NodeJS.ProcessEnv): number | null =>
    spawnSync(process.execPath, [join(HERE, 'runner.ts'), 'diet_fast'], { input: log('a'), encoding: 'latin1', env: { ...rest, ...env } }).status;
  const ours = standIn(t, 'diet_fast', 'cat').builds;
  assert.equal(ask({ SISO_ECOSYSTEM_NATIVE_DIR: ours }), 1, 'it is found, and refused: SHA256SUMS does not name it');
  assert.equal(ask({ SISO_ECOSYSTEM_NATIVE_DIR: ours, SISO_NATIVE_OFF: '1' }), 0);
  assert.equal(ask({ SISO_ECOSYSTEM_NATIVE_DIR: ours, SISO_BLOOD_TOOLS: '' }), 0, 'an empty name still means none');
});

test('on the command line it prints and exits like the tool', (t) => {
  const cli = (args: readonly string[], input: string, builds = ''): readonly [number | null, string] => {
    const env = { ...process.env, SISO_BLOOD_TOOLS: builds };
    const ran = spawnSync(process.execPath, [join(HERE, 'runner.ts'), ...args], { input: Buffer.from(input, 'latin1'), encoding: 'latin1', env });
    return [ran.status, ran.stdout];
  };
  assert.deepEqual(cli(['diet_fast'], log('\xff\xc3\xa9')), [0, '\xff\xc3\xa9']);
  assert.deepEqual(cli(['oss_gate_fast'], ask('zed', 'zed')), [1, gate(ask('zed', 'zed')).out]);
  assert.deepEqual([cli(['edg_prove_fast'], '{')[0], cli(['toString'], '')[0], cli([], '')[0]], [2, 2, 2]);
  assert.deepEqual(cli(['diet_fast'], log('a'), standIn(t, 'diet_fast', 'cat').builds), [1, ''], 'a build that is not in our SHA256SUMS');
});

// ---- cached WASM fast path, planted-bug parity, and fail-closed tamper fallback ----
test('fast-path API: cached WASM hits, large inputs/outputs, and byte-for-byte parity', () => {
  clearWasmCache();
  assert.deepEqual(wasmCacheStats(), { entries: 0, hits: 0, misses: 0 });
  const integrity = verifyWasmIntegrity('edg_prove_fast', HERE);
  assert.equal(integrity.ok, true);
  if (integrity.ok) {
    assert.equal(integrity.sha256, '36b701cb7e6130716772918922954e46420134e5658ba0e606ce18628eca32e7');
    assert.equal(integrity.bytes, 57152);
  }
  for (const graph of GRAPHS) {
    const js = prove(graph), fast = proveEdgFast(graph, { builds: '' });
    assert.equal(fast.by, 'wasm');
    assert.equal(fast.fallbackReason, undefined);
    assert.deepEqual({ exit: fast.exit, out: fast.out }, js);
  }
  const stats = wasmCacheStats();
  assert.equal(stats.entries, 1);
  assert.equal(stats.misses, 1);
  assert.equal(stats.hits, GRAPHS.length - 1);

  // Input larger than the 16 KiB warm scratch buffer exercises dynamic blood_alloc/blood_free.
  const padded = `${' '.repeat(20_000)}${GRAPH}`;
  const bigIn = proveEdgFast(padded, { builds: '' });
  assert.equal(bigIn.by, 'wasm');
  assert.deepEqual({ exit: bigIn.exit, out: bigIn.out }, prove(padded));

  // Output larger than the 16 KiB warm output buffer exercises the second-pass exact-size allocation.
  const manyDupKeys = `{"a":1,${times(500, () => '"dup_field_name_for_large_violation_json":1').join(',')}}`;
  const bigOutSpec = changed(NOTE, `"note":${manyDupKeys}`);
  const bigOutJs = prove(bigOutSpec);
  assert.ok(bigOutJs.out.length > 16_384, `expected >16 KiB violation JSON, got ${bigOutJs.out.length}`);
  const bigOutWasm = proveEdgFast(bigOutSpec, { builds: '' });
  assert.equal(bigOutWasm.by, 'wasm');
  assert.deepEqual({ exit: bigOutWasm.exit, out: bigOutWasm.out }, bigOutJs);

  // Companion fast-path helpers for diet_fast and oss_gate_fast preserve exact JS parity.
  const dietInput = log(lines(200)), dietRes = runDietFast(dietInput, { builds: '' });
  assert.equal(dietRes.by, 'ts');
  assert.equal(dietRes.fallbackReason, undefined);
  assert.deepEqual({ exit: dietRes.exit, out: dietRes.out }, diet(dietInput));
  const ossInput = ask(`${TOKEN} Osterdam\n`, 'osterdam'), ossRes = runOssGateFast(ossInput, { builds: '' });
  assert.equal(ossRes.by, 'ts');
  assert.equal(ossRes.fallbackReason, undefined);
  assert.deepEqual({ exit: ossRes.exit, out: ossRes.out }, gate(ossInput));
});

test('fast-path API: planted EDG violations across all four rules match identically in JS and Blood WASM', () => {
  const cases: ReadonlyArray<readonly [label: string, spec: string, wantExit: number, wantRule: string]> = [
    ['unique-id duplicate key', changed(NOTE, '"tenant": "shop_id"'), 1, 'unique-id'],
    ['unique-id duplicate path', changed('"/orders"', '"/customers"'), 1, 'unique-id'],
    ['tenancy bad tenant name', changed('"shop_id"', '"Shop"'), 1, 'tenancy'],
    ['tenancy missing allow rule', changed(`${OWNER}${LIST}"${FORBID}"`, ''), 1, 'tenancy'],
    ['exposure secret field to staff', changed(STAFF, 'list id,card @shop'), 1, 'exposure'],
    ['exposure anonymous write', changed(GUEST, 'guest create id @live'), 1, 'exposure'],
    ['foreign-key dangling ref', changed('ref=customer', 'ref=client'), 1, 'foreign-key'],
    ['foreign-key reference cycle', changed('"phone": "text pii nullable"', '"phone": "uuid pii nullable ref=order"'), 1, 'foreign-key'],
    ['unread unsupported version', changed('"edg": 2', '"edg": 3'), 2, ''],
    ['unread truncated json', '{', 2, ''],
  ];
  for (const [label, spec, wantExit, wantRule] of cases) {
    const js = prove(spec), wasm = proveEdgFast(spec, { builds: '' });
    assert.equal(wasm.by, 'wasm', label);
    assert.equal(wasm.fallbackReason, undefined, label);
    assert.equal(wasm.exit, wantExit, label);
    assert.deepEqual({ exit: wasm.exit, out: wasm.out }, js, label);
    if (wantRule !== '') assert.ok(wasm.out.includes(`"rule":"${wantRule}"`), `${label}: ${wasm.out}`);
  }
});

test('fast-path API: corrupted WASM, mismatched hash, missing SHA256SUMS, or bad native fail closed to JS', (t) => {
  const home = folder(t), wasmPath = join(home, 'edg_prove_fast.wasm'), sumsPath = join(home, 'SHA256SUMS');
  const origWasm = readFileSync(join(HERE, 'edg_prove_fast.wasm'));
  copyFileSync(join(HERE, 'edg_prove_fast.wasm'), wasmPath);
  copyFileSync(join(HERE, 'SHA256SUMS'), sumsPath);
  const planted = changed(STAFF, 'list id,card @shop'), expected = prove(planted);
  assert.equal(expected.exit, 1);

  // Warm the cache for this temp home first.
  const clean = proveEdgFast(planted, { builds: '', home });
  assert.equal(clean.by, 'wasm');
  assert.deepEqual({ exit: clean.exit, out: clean.out }, expected);

  // 1. Corrupt 1 byte of the WASM binary in place: cache stamp invalidates and fails closed to JS.
  const flipped = Uint8Array.from(origWasm);
  flipped[flipped.length - 1] = (flipped[flipped.length - 1] ?? 0) ^ 0xff;
  writeFileSync(wasmPath, flipped);
  const badIntegrity = verifyWasmIntegrity('edg_prove_fast', home);
  assert.equal(badIntegrity.ok, false);
  if (!badIntegrity.ok) assert.match(badIntegrity.reason, /is not the build that SHA256SUMS names/);
  assert.throws(() => run('edg_prove_fast', planted, { builds: '', home }), /is not the build that SHA256SUMS names/);
  const afterFlip = proveEdgFast(planted, { builds: '', home });
  assert.equal(afterFlip.by, 'ts');
  assert.match(afterFlip.fallbackReason ?? '', /is not the build that SHA256SUMS names/);
  assert.deepEqual({ exit: afterFlip.exit, out: afterFlip.out }, expected);

  // 2. Restore valid WASM, corrupt SHA256SUMS entry: fails closed to JS and still catches planted bug.
  writeFileSync(wasmPath, origWasm);
  writeFileSync(sumsPath, `${'0'.repeat(64)}  edg_prove_fast.wasm\n`);
  const afterBadSum = proveEdgFast(planted, { builds: '', home });
  assert.equal(afterBadSum.by, 'ts');
  assert.match(afterBadSum.fallbackReason ?? '', /is not the build that SHA256SUMS names/);
  assert.deepEqual({ exit: afterBadSum.exit, out: afterBadSum.out }, expected);

  // 3. Remove SHA256SUMS altogether while WASM is present: fails closed to JS.
  rmSync(sumsPath);
  assert.equal(verifyWasmIntegrity('edg_prove_fast', home).ok, false);
  const afterNoSums = proveEdgFast(planted, { builds: '', home });
  assert.equal(afterNoSums.by, 'ts');
  assert.ok((afterNoSums.fallbackReason ?? '').length > 0);
  assert.deepEqual({ exit: afterNoSums.exit, out: afterNoSums.out }, expected);

  // 4. Corrupt non-WASM garbage with matching SHA256SUMS: compile fails and falls back to JS.
  writeFileSync(wasmPath, Buffer.from('not-a-valid-wasm-binary'));
  writeFileSync(sumsPath, sums(home, 'edg_prove_fast.wasm'));
  const afterGarbage = proveEdgFast(planted, { builds: '', home });
  assert.equal(afterGarbage.by, 'ts');
  assert.ok((afterGarbage.fallbackReason ?? '').length > 0);
  assert.deepEqual({ exit: afterGarbage.exit, out: afterGarbage.out }, expected);

  // 5. WASM requesting host imports with matching SHA256SUMS: rejected and falls back to JS.
  writeFileSync(wasmPath, Uint8Array.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, 1, 4, 1, 0x60, 0, 0, 2, 7, 1, 1, 0x65, 1, 0x66, 0, 0]));
  writeFileSync(sumsPath, sums(home, 'edg_prove_fast.wasm'));
  const afterImport = proveEdgFast(planted, { builds: '', home });
  assert.equal(afterImport.by, 'ts');
  assert.match(afterImport.fallbackReason ?? '', /Import/);
  assert.deepEqual({ exit: afterImport.exit, out: afterImport.out }, expected);

  // 6. Tampered native builds for diet_fast and oss_gate_fast fail closed to JS reference.
  const dietTampered = standIn(t, 'diet_fast', 'cat');
  writeFileSync(dietTampered.file, '#!/bin/sh\necho tampered\n');
  const dietFallback = runDietFast(log('clean'), { builds: dietTampered.builds, home: dietTampered.home });
  assert.equal(dietFallback.by, 'ts');
  assert.match(dietFallback.fallbackReason ?? '', /is not the build that SHA256SUMS names/);
  assert.deepEqual({ exit: dietFallback.exit, out: dietFallback.out }, diet(log('clean')));

  const ossTampered = standIn(t, 'oss_gate_fast', 'echo "{}"');
  writeFileSync(ossTampered.file, '#!/bin/sh\necho tampered\n');
  const secretInput = ask(`key = "${TOKEN}"`, 'zed');
  const ossFallback = runOssGateFast(secretInput, { builds: ossTampered.builds, home: ossTampered.home });
  assert.equal(ossFallback.by, 'ts');
  assert.match(ossFallback.fallbackReason ?? '', /is not the build that SHA256SUMS names/);
  assert.deepEqual({ exit: ossFallback.exit, out: ossFallback.out }, gate(secretInput));
  assert.equal(ossFallback.exit, 1);
});
