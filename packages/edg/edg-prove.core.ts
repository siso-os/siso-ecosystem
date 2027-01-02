// The rule of edg_prove_fast.blood (packages/blood-tools) in TypeScript: is this data graph ("edg": 2) safe to compile? Four questions, in
// one read of its JSON: is every name used once, has every table a tenant and a rule, can a tier reach a field it must never see, does every
// reference point somewhere. The compiler (packages/edg) stays the full gate; this answers without Node, and in a wasm that imports nothing.

/** 0: fine. 1: something was found. 2: the input could not be read, which is never a pass; nothing is printed then. */
interface Answer { readonly exit: number; readonly out: string }
const UNREAD: Answer = { exit: 2, out: '' };

interface Node { readonly key: string; readonly kind: '{' | '[' | '"' | '0'; readonly text: string; readonly kids: readonly Node[] }
interface Finding { readonly rule: 'unique-id' | 'tenancy' | 'exposure' | 'foreign-key'; readonly at: string }

/** JSON as a graph needs it: printable ASCII without escapes, whole numbers. The last token of a text that was read to its end is empty. */
const TOKEN = /[ \t\r\n]*(?:([{}[\],:])|"([ !#-[\]-~]*)"|(-?(?:0|[1-9]\d*)|true|false|null)|$)/gy;
const MAX_DEPTH = 8, NAME = /^[a-z_][a-z0-9_]{0,47}$/;
const TYPES = new Set(['uuid', 'text', 'int', 'bigint', 'bool', 'timestamptz', 'enum', 'float']);
const TAGS = new Set(['public', 'internal', 'pii', 'secret', 'minor_money']), TIERS = new Set(['', 'privileged', 'anonymous']);
const ACTIONS = ['list', 'get', 'create', 'update', 'delete'];
const TARGETS = new Set(['true', 'false', 'claim:subject_id', 'claim:team_id', 'claim:assigned_ids']);

function need(ok: boolean): asserts ok { if (!ok) throw new Error('this is not a graph'); }

/** Every entry in the order it was written, so a name that is there twice is seen twice; JSON.parse keeps the last one only. */
function read(source: string): Node {
  const tokens = [...source.matchAll(TOKEN)];
  let at = 0;
  const value = (key: string, depth: number): Node => {
    const [, mark, text, word] = tokens[at++] ?? [];
    if (text !== undefined) return { key, kind: '"', text, kids: [] };
    if (word !== undefined) return { key, kind: '0', text: word, kids: [] };
    need((mark === '{' || mark === '[') && depth < MAX_DEPTH);
    const kids: Node[] = [], close = mark === '{' ? '}' : ']';
    let after = tokens[at]?.[1] === close ? tokens[at++]?.[1] : ',';
    while (after === ',') {
      let name = String(kids.length + 1);
      if (mark === '{') {
        name = tokens[at]?.[2] ?? '"';
        need(name !== '"' && tokens[at + 1]?.[1] === ':');
        at += 2;
      }
      kids.push(value(name, depth + 1));
      after = tokens[at++]?.[1];
    }
    need(after === close);
    return { key, kind: mark, text: '', kids };
  };
  const root = value('', 0);
  need(tokens[at]?.[0].trim() === '');
  return root;
}

function kid(of: Node, key: string, kind: Node['kind']): Node {
  const found = of.kids.find((k) => k.key === key);
  need(found?.kind === kind);
  return found;
}
/** The entries of an object whose keys are all names. */
function named(of: Node, key: string, kind: Node['kind']): readonly Node[] {
  const { kids } = kid(of, key, '{');
  need(kids.every((k) => NAME.test(k.key) && k.kind === kind));
  return kids;
}
const words = (text: string): string[] => text.split(' ').filter((w) => w !== '');
const holds = (list: string, name: string): boolean => list === '*' || list.split(',').includes(name);
const known = (list: string, names: readonly string[]): boolean => list === '*' || list === '-' || list.split(',').every((n) => names.includes(n));

interface Field {
  readonly name: string; readonly type: string; readonly tag: string; readonly generated: boolean; readonly once: boolean; readonly ref: string | undefined;
}
interface Rule { readonly kind: string; readonly tier: string; readonly actions: string; readonly fields: string; readonly scope: string }
interface Entity {
  readonly name: string; readonly path: string; readonly table: string; readonly key: string; readonly fields: readonly Field[];
  readonly scopes: readonly Node[]; readonly rules: readonly Node[];
}

function fieldOf(node: Node): Field {
  const [type = '', tag = '', ...options] = words(node.text), ref = options.find((o) => o.startsWith('ref='));
  need(TYPES.has(type) && TAGS.has(tag));
  return { name: node.key, type, tag, generated: options.includes('generated'), once: options.includes('once'), ref: ref?.slice(4) };
}

function entityOf(node: Node): Entity {
  const rules = kid(node, 'rules', '[').kids, text = (key: string): string => kid(node, key, '"').text;
  need(rules.every((r) => r.kind === '"'));
  const fields = named(node, 'fields', '"').map(fieldOf), scopes = named(node, 'scopes', '"');
  return { name: node.key, path: text('path'), table: text('table'), key: text('primaryKey'), fields, scopes, rules };
}

/** `<column> = claim:subject_id`, `<column> in claim:assigned_ids`, `<column> = true`, or nothing: the whole tenant. */
function goodScope(text: string, fields: readonly string[]): boolean {
  const [column = '', op = '', target = '', ...more] = words(text);
  return column === '' || (fields.includes(column) && TARGETS.has(target) && op === (target === 'claim:assigned_ids' ? 'in' : '=') && more.length === 0);
}

/** `allow <tier> <actions> <fields> @<scope>` or `forbid <tier> <actions> <fields>`; null when it names something that is not there. */
function ruleOf(text: string, tiers: readonly Node[], e: Entity): Rule | null {
  const [kind = '', tier = '', actions = '', fields = '', scope = '', ...more] = words(text);
  const end = kind === 'allow' ? e.scopes.some((s) => scope === `@${s.key}`) : kind === 'forbid' && scope === '';
  const good = end && more.length === 0 && tiers.some((t) => t.key === tier) && known(actions, ACTIONS) && known(fields, e.fields.map((f) => f.name));
  return good ? { kind, tier, actions, fields, scope } : null;
}

const maySee = (tier: string, tag: string, subject: boolean): boolean => {
  if (tag === 'pii') return tier === 'privileged' || subject;
  return tag === 'public' || (tag !== 'secret' && tier !== 'anonymous');
};

/** What a tier can reach, for one action: every field its rules give it, under every scope they give it. */
function exposed(e: Entity, rules: readonly Rule[], tier: Node, action: string): string[] {
  const own = rules.filter((r) => r.tier === tier.key && holds(r.actions, action)), out: string[] = [];
  const allow = own.filter((r) => r.kind === 'allow'), forbid = own.filter((r) => r.kind === 'forbid');
  if (allow.length === 0 || forbid.some((r) => r.fields === '*')) return [];
  const writes = action !== 'list' && action !== 'get';
  if (writes && tier.text === 'anonymous') out.push(`${e.name} ${tier.key} ${action}`);
  for (const f of e.fields) {
    const isKey = f.name === e.key, inStar = f.tag !== 'secret' && !(writes && (isKey || f.generated || (action === 'update' && f.once)));
    const given = allow.some((r) => r.fields === '*' ? inStar : holds(r.fields, f.name)) && !forbid.some((r) => holds(r.fields, f.name));
    if (!(action === 'delete' ? isKey : given)) continue;
    for (const s of e.scopes) {
      if (!allow.some((r) => r.scope === `@${s.key}`) || maySee(tier.text, f.tag, words(s.text)[2] === 'claim:subject_id')) continue;
      out.push(`${e.name}.${f.name} ${tier.key} ${action} @${s.key}`);
    }
  }
  return out;
}

/** The entities that no order puts after everything they point to: those in a circle, and those that hang on one. */
function circles(all: readonly Entity[]): readonly Entity[] {
  const left = all.filter((e) => e.fields.some((f) => all.some((x) => x.name === f.ref)));
  return left.length === all.length ? left : circles(left);
}

function judge(root: Node): Answer {
  const violations: Finding[] = [];
  const add = (rule: Finding['rule'], at: string): void => { violations.push({ rule, at }); };
  const twice = (of: Node, path: string): void => {
    const seen = new Set<string>();
    for (const k of of.kids) {
      if (seen.has(k.key)) add('unique-id', path + k.key);
      seen.add(k.key);
      twice(k, `${path}${k.key}.`);
    }
  };
  const tiers = named(root, 'tiers', '"'), entities = named(root, 'entities', '{').map(entityOf), tenant = kid(root, 'tenant', '"').text;
  need(kid(root, 'edg', '0').text === '2' && tiers.every((t) => TIERS.has(t.text)) && entities.length > 0);
  twice(root, '');
  if (!NAME.test(tenant)) add('tenancy', 'tenant');
  for (const [i, e] of entities.entries()) {
    const before = entities.slice(0, i), names = e.fields.map((f) => f.name);
    for (const key of ['path', 'table'] as const) if (before.some((b) => b[key] === e[key])) add('unique-id', `${e.name}.${key}`);
    if (names.includes(tenant)) add('tenancy', `${e.name}.${tenant}`); // the compiler adds that column, with its wall
    if (!e.fields.some((f) => f.name === e.key && f.type === 'uuid' && f.generated)) add('foreign-key', `${e.name}.primaryKey`);
    for (const s of e.scopes) if (!goodScope(s.text, names)) add('tenancy', `${e.name}.scopes.${s.key}`);
    const rules = e.rules.map((r) => ruleOf(r.text, tiers, e));
    for (const [n, r] of rules.entries()) if (r === null) add('tenancy', `${e.name}.rules.${n + 1}`);
    if (!rules.some((r) => r?.kind === 'allow')) add('tenancy', `${e.name}.rules`);
    for (const f of e.fields) {
      if (f.ref !== undefined && !(f.type === 'uuid' && !f.generated && entities.some((x) => x.name === f.ref))) add('foreign-key', `${e.name}.${f.name}`);
    }
    const good = rules.filter((r) => r !== null);
    for (const t of tiers) for (const action of ACTIONS) for (const at of exposed(e, good, t, action)) add('exposure', at);
  }
  for (const e of circles(entities)) add('foreign-key', e.name);
  const ok = violations.length === 0, fields = entities.reduce((n, e) => n + e.fields.length, 0);
  return { exit: ok ? 0 : 1, out: `${JSON.stringify({ tool: 'edg_prove_fast', ok, tables: entities.length, fields, violations })}\n` };
}

export function edgProve(input: string): Answer {
  try { return judge(read(input)); } catch { return UNREAD; }
}
