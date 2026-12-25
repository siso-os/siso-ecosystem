// Takes the memo guards out of a compiled component, puts each temporary back where it is used, and checks that what is left is the source,
// piece by piece and in the same order. Anything unknown is a refusal, never a pass.
import {
  bare, boundNames, calleeName, isAst, isFunction, jsxChildren, jsxText, kid, kids, nameOf, present, rawText, statements, text, type Ast,
} from './ast.core.ts';
import { readBack } from './brief.core.ts';
import type { Hint } from './guard-rules.core.ts';
import { blockOf, refuse } from './guards.core.ts';
import { TEMP, type Block, type Compiled, type Unit } from './units.core.ts';

/** Parts of a node that are gone, or mean nothing, when the program runs. */
const IGNORED: ReadonlySet<string> = new Set([
  'type', 'start', 'end', 'range', 'loc', 'parent', 'raw', 'typeAnnotation', 'returnType', 'typeParameters', 'typeArguments', 'superTypeArguments',
  'shorthand', 'selfClosing', 'closingElement', 'closingFragment', 'openingFragment', 'definite', 'accessibility', 'importKind', 'exportKind', 'expression',
  'implements', 'phase', 'hashbang', 'origin', 'comments', 'override', 'readonly', 'abstract', 'method',
]);
const RESERVED = /^(?:t\d+|\$|_c)$/;
const EFFECTS: ReadonlySet<string> = new Set([
  'CallExpression', 'NewExpression', 'TaggedTemplateExpression', 'AwaitExpression', 'YieldExpression', 'AssignmentExpression', 'UpdateExpression',
  'ReturnStatement', 'ThrowStatement', 'ImportExpression',
]);
const LOOPS: ReadonlySet<string> = new Set([
  'ForStatement', 'ForInStatement', 'ForOfStatement', 'WhileStatement', 'DoWhileStatement', 'TryStatement', 'SwitchStatement',
]);
/** Expressions whose keys sit under `expression`, which the generic walk leaves out because a parser uses the same word for a flag. */
const HOLDS_EXPRESSION: ReadonlySet<string> = new Set(['ExpressionStatement', 'JSXExpressionContainer', 'ChainExpression', 'JSXSpreadChild', 'Decorator']);
/** Hooks that hand back a list, so `[a, b]` can be read as `[0]` and `[1]`. */
const LISTS: ReadonlySet<string> = new Set(['useState', 'useReducer', 'useTransition', 'useActionState', 'useOptimistic', 'useFormState']);
const isMemoCall = (node: Ast): boolean => node.type === 'CallExpression' && /^use(?:Memo|Callback)$/.test(calleeName(node));

/** Making it early, or never using it, changes nothing: no call, no property read, no write. */
function inert(node: Ast): boolean {
  if (isFunction(node)) return true;
  if (EFFECTS.has(node.type) || node.type === 'MemberExpression' || node.type === 'SpreadElement' || node.type === 'UnaryExpression') return false;
  return Object.keys(node).every((key) => {
    const value = node[key];
    if (isAst(value)) return inert(value);
    return !Array.isArray(value) || value.every((item: unknown) => !isAst(item) || inert(item));
  });
}

/** `useMemo(() => { const q = x + 1; return { q }; }, [x])` as its declarations and its value. */
function memoParts(call: Ast): { readonly before: readonly Ast[]; readonly value: Ast; readonly fn: Ast; readonly deps: Ast } | null {
  const [fn, deps] = present(kids(call, 'arguments')).map((arg) => bare(arg));
  if (fn === undefined || deps?.type !== 'ArrayExpression' || !isFunction(fn) || fn['async'] === true || fn['generator'] === true) return null;
  if (calleeName(call) === 'useCallback') return { before: [], value: fn, fn, deps };
  const body = kid(fn, 'body');
  if (body === null || kids(fn, 'params').length > 0) return null;
  if (body.type !== 'BlockStatement') return { before: [], value: body, fn, deps };
  const list = statements(kids(body, 'body'));
  const last = list.at(-1);
  const value = last?.type === 'ReturnStatement' ? kid(last, 'argument') : null;
  const before = list.slice(0, -1);
  return value !== null && before.every((node) => node.type === 'VariableDeclaration') ? { before, value, fn, deps } : null;
}

export class Comparison {
  readonly hints: Hint[] = [];
  protected readonly temps = new Map<string, Unit>();
  private readonly used = new Set<Unit>();
  private readonly rewritten = new Set<string>();
  private unit: Unit | null = null;
  private region = 0;
  private regions = 1_000_000;
  private lastEffect = -1;
  private lastRead = -1;

  constructor(compiled: Compiled) {
    for (const unit of compiled.all) {
      if (TEMP.test(unit.name)) this.temps.set(unit.name, unit);
      for (const write of unit.facts.writes) if (!write.member) this.rewritten.add(write.root);
    }
  }

  /** The source does things in this order. The output must too. */
  protected happens(effect: boolean): void {
    if (this.unit === null) return;
    const { index } = this.unit;
    if (index < this.lastEffect || (effect && index < this.lastRead)) refuse('the output does things in another order');
    if (effect) this.lastEffect = index;
    else this.lastRead = Math.max(this.lastRead, index);
  }

  /** Inside, code may run never or many times, so nothing may have been moved out of it that matters. */
  private apart(run: () => void): void {
    const before = this.region;
    this.regions += 1;
    this.region = this.regions;
    run();
    this.region = before;
  }

  private in(unit: Unit, run: () => void): void {
    const before = this.unit;
    this.unit = unit;
    run();
    this.unit = before;
  }

  private use(unit: Unit): void {
    if (this.used.has(unit)) refuse(`${unit.name === '' ? 'a step' : unit.name} is used twice`);
    this.used.add(unit);
  }

  private temp(s: Ast, name: string): void {
    const unit = this.temps.get(name);
    if (unit === undefined || unit.init === null) return refuse(`the output uses ${name}, which it never made`);
    if (this.unit === null) refuse('a value made inside a function was moved out of it');
    this.use(unit);
    const { init } = unit;
    if (unit.region !== this.region && !inert(init)) refuse('the output does work early that the source does only sometimes');
    this.in(unit, () => this.same(s, init));
  }

  same(sRaw: Ast, oRaw: Ast): void {
    const s = bare(sRaw);
    const o = bare(oRaw);
    if (s.type === 'Identifier' && RESERVED.test(nameOf(s))) refuse(`the source uses the name ${nameOf(s)}, which the compiler keeps for itself`);
    if (o.type === 'Identifier' && TEMP.test(nameOf(o))) return this.temp(s, nameOf(o));
    if (this.standIn(s, o)) return undefined;
    if (isMemoCall(s) && !(o.type === 'CallExpression' && calleeName(o) === calleeName(s))) return this.memo(s, o);
    if (o.type === 'JSXExpressionContainer' && (s.type === 'JSXElement' || s.type === 'JSXFragment')) return this.same(s, kid(o, 'expression') ?? o);
    if (s.type !== o.type) refuse(`${s.type} became ${o.type}`);
    if (isFunction(s)) {
      const outer = this.unit;
      this.unit = null;
      this.apart(() => this.parts(s, o));
      this.unit = outer;
      return undefined;
    }
    if (LOOPS.has(s.type)) this.apart(() => this.parts(s, o));
    else this.parts(s, o);
    if (EFFECTS.has(s.type)) this.happens(true);
    else if (s.type === 'MemberExpression' || (s.type === 'Identifier' && this.rewritten.has(nameOf(s)))) this.happens(false);
    return undefined;
  }

  /** Whether `o` is a stand-in for `s`, and has been dealt with. The finished text has none. */
  protected standIn(_s: Ast, _o: Ast): boolean {
    return false;
  }

  private memo(s: Ast, o: Ast): void {
    const parts = memoParts(s);
    if (parts === null || parts.before.length > 0) return refuse('a useMemo the proof cannot unfold');
    this.hint(parts.fn, parts.deps, parts.value, o);
    return this.same(parts.value, o);
  }

  private hint(fn: Ast, deps: Ast, value: Ast, made: Ast): void {
    if (this.unit === null) refuse('a useMemo inside a function');
    else this.hints.push({ unit: this.unit, fn, deps: present(kids(deps, 'elements')), made: isFunction(value) ? value : made });
  }

  private parts(s: Ast, o: Ast): void {
    if (s.type === 'JSXText') {
      if (jsxText(readBack(rawText(s))) !== jsxText(readBack(rawText(o)))) refuse('the text between two tags changed');
      return;
    }
    if (s.type === 'JSXElement' || s.type === 'JSXFragment') {
      const [open, other] = [kid(s, 'openingElement'), kid(o, 'openingElement')];
      if (open !== null && other !== null) this.same(open, other);
      return this.list(jsxChildren(s), jsxChildren(o), 'JSX children');
    }
    if (s.type === 'JSXAttribute') return this.attribute(s, o);
    if (HOLDS_EXPRESSION.has(s.type)) this.value(kid(s, 'expression'), kid(o, 'expression'), 'expression');
    if (s.type === 'ConditionalExpression' || s.type === 'LogicalExpression') return this.branches(s, o);
    if (s.type === 'CallExpression') this.callee(kid(s, 'callee'), kid(o, 'callee'));
    for (const key of new Set([...Object.keys(s), ...Object.keys(o)])) {
      if (IGNORED.has(key) || (key === 'callee' && s.type === 'CallExpression')) continue;
      if (key === 'optional' && s.type !== 'CallExpression' && s.type !== 'MemberExpression') continue;
      this.value(s[key], o[key], key);
    }
    return undefined;
  }

  /** `rows.map(..)`: looking up `map` is part of the call, not a read of its own that has to come before the arguments. */
  private callee(s: Ast | null, o: Ast | null): void {
    const [a, b] = [s === null ? null : bare(s), o === null ? null : bare(o)];
    if (a?.type === 'MemberExpression' && b?.type === 'MemberExpression') this.parts(a, b);
    else this.value(a, b, 'callee');
  }

  private branches(s: Ast, o: Ast): void {
    const [first, ...rest] = s.type === 'LogicalExpression' ? ['left', 'right'] : ['test', 'consequent', 'alternate'];
    if (s['operator'] !== o['operator']) refuse('an operator changed');
    if (first !== undefined) this.value(kid(s, first), kid(o, first), first);
    for (const key of rest) this.apart(() => this.value(kid(s, key), kid(o, key), key));
  }

  private attribute(s: Ast, o: Ast): void {
    this.value(kid(s, 'name'), kid(o, 'name'), 'name');
    const plain = (node: Ast): Ast | null => {
      const value = kid(node, 'value');
      const inner = value?.type === 'JSXExpressionContainer' ? kid(value, 'expression') : value;
      return inner === null ? null : bare(inner);
    };
    this.value(plain(s), plain(o), 'value');
  }

  protected value(s: unknown, o: unknown, key: string): void {
    if (isAst(s) && isAst(o)) return this.same(s, o);
    if (Array.isArray(s) && Array.isArray(o)) return this.list(s, o, key);
    const nothing = (value: unknown): boolean => value === undefined || value === null || value === false || (Array.isArray(value) && value.length === 0);
    if (nothing(s) && nothing(o)) return undefined;
    if (typeof s === 'object' && s !== null && typeof o === 'object' && o !== null && !isAst(s) && !isAst(o)) {
      const [a, b] = [new Map(Object.entries(s)), new Map(Object.entries(o))];
      for (const part of new Set([...a.keys(), ...b.keys()])) this.value(a.get(part), b.get(part), part);
      return undefined;
    }
    return Object.is(s, o) ? undefined : refuse(`${key} changed`);
  }

  protected list(s: readonly unknown[], o: readonly unknown[], key: string): void {
    const [a, b] = key === 'body' ? [s.filter(isAst).filter(kept), o.filter(isAst).filter(kept)] : [s, o];
    if (a.length !== b.length) refuse(`${key} went from ${a.length} to ${b.length}`);
    for (const [i, item] of a.entries()) this.value(item, b[i], key);
  }

  /** A block the author wrote against the compiled one: every step in order, every name by name, and nothing left over. */
  block(source: readonly Ast[], made: Block): void {
    this.region = made.region;
    const steps = made.steps.values();
    const next = (): Unit => {
      const step = steps.next();
      if (step.done === true) return refuse('the output drops a step');
      this.use(step.value);
      return step.value;
    };
    for (const node of source) {
      if (node.type === 'VariableDeclaration') for (const d of present(kids(node, 'declarations'))) this.declaration(node, d, made, next);
      else if (node.type === 'IfStatement') this.choice(node, next(), made.region);
      else if (node.type === 'FunctionDeclaration') {
        this.named(nameOf(kid(node, 'id')), { ...node, type: 'FunctionExpression', origin: node }, node, made, next);
      }
      else {
        const step = next();
        this.in(step, () => this.same(node, step.node));
      }
    }
    for (const step of steps) refuse(`the output adds a ${step.node.type}`);
    for (const unit of made.named.values()) if (!TEMP.test(unit.name) && !this.used.has(unit)) refuse(`the output adds the name ${unit.name}`);
  }

  private choice(node: Ast, step: Unit, region: number): void {
    const [test, made, other] = [kid(node, 'test'), kid(step.node, 'test'), kid(node, 'alternate')];
    if (step.taken === null || test === null || made === null) return refuse('the output drops an if');
    this.in(step, () => this.same(test, made));
    this.block(blockOf(kid(node, 'consequent')), step.taken);
    if (step.otherwise !== null) this.block(blockOf(other), step.otherwise);
    else if (blockOf(other).length > 0) refuse('the output drops an else');
    this.region = region;
    return undefined;
  }

  private declaration(node: Ast, d: Ast, made: Block, next: () => Unit): void {
    const id = kid(d, 'id');
    const init = kid(d, 'init');
    if (id === null) return;
    for (const name of boundNames(id)) if (RESERVED.test(name)) refuse(`the source uses the name ${name}, which the compiler keeps for itself`);
    if (id.type === 'Identifier') this.named(nameOf(id), init, node, made, next);
    else if (init !== null) this.pattern(id, bare(init), node, made, next);
  }

  private take(name: string, made: Block): Unit {
    const unit = made.named.get(name);
    if (unit === undefined) return refuse(`the output drops the name ${name}`);
    this.use(unit);
    return unit;
  }

  private named(name: string, init: Ast | null, node: Ast, made: Block, next: () => Unit): void {
    const parts = init !== null && isMemoCall(bare(init)) ? memoParts(bare(init)) : null;
    if (parts !== null && parts.before.length > 0 && made.named.has(name)) {
      for (const inner of parts.before) for (const d of present(kids(inner, 'declarations'))) this.declaration(inner, d, made, next);
    }
    const unit = this.take(name, made);
    const value = unit.init;
    if (value === null) return;
    const settled = nodeKind(node) === 'const' || !this.rewritten.has(name);
    if (!settled && nodeKind(unit.node) === 'const') refuse(`${name} is written to but was made a const`);
    this.in(unit, () => {
      if (init === null) {
        if (nameOf(bare(value)) !== 'undefined') refuse(`${name} starts with a value the source does not give it`);
      } else if (parts !== null && parts.before.length > 0) {
        this.hint(parts.fn, parts.deps, parts.value, value);
        this.same(parts.value, value);
      } else this.same(init, value);
    });
  }

  /** `const { a, b } = props` against `const a = props.a; const b = props.b`. */
  private pattern(id: Ast, init: Ast, node: Ast, made: Block, next: () => Unit): void {
    const names = boundNames(id);
    if (!names.some((name) => made.named.has(name))) {
      const step = next();
      this.in(step, () => this.same({ ...node, declarations: [{ type: 'VariableDeclarator', id, init }] }, step.node));
      return;
    }
    let base = '';
    const list = id.type === 'ArrayPattern';
    const known = init.type === 'CallExpression' && LISTS.has(calleeName(init));
    for (const [i, part] of (list ? kids(id, 'elements') : kids(id, 'properties')).entries()) {
      if (part === null) continue;
      const [key, given] = list ? [null, part] : [kid(part, 'key'), kid(part, 'value')];
      const spare = given?.type === 'AssignmentPattern' ? kid(given, 'right') : null;
      const target = spare === null || given === null ? given : kid(given, 'left');
      const name = nameOf(target);
      const plain = list || (part.type === 'Property' && part['computed'] !== true && key?.type === 'Identifier');
      if (name === '' || !plain) refuse('a pattern the proof cannot unfold');
      const unit = this.take(name, made);
      const read = unit.init === null ? null : bare(unit.init);
      const object = read?.type === 'MemberExpression' ? kid(read, 'object') : null;
      const prop = read === null ? null : kid(read, 'property');
      if (read === null || object === null || prop === null || read['optional'] === true) return refuse(`${name} is not read the way the source reads it`);
      const right = list ? read['computed'] === true && prop['value'] === i : read['computed'] !== true && nameOf(prop) === nameOf(key);
      if (!right) refuse(`${name} is read from the wrong place`);
      const from = nameOf(bare(object));
      if (base === '') {
        base = from;
        if (list && !known) this.listed(from);
        this.in(unit, () => this.same(init, object));
        if (!TEMP.test(from) && init.type !== 'Identifier') refuse('a pattern works its value out more than once');
      } else if (base !== from) refuse(`${name} is read from another value`);
      this.in(unit, () => this.happens(false));
      if (spare !== null) this.spare(name, spare, next());
    }
    if (base === '') refuse('an empty pattern');
  }

  /** `const [a] = b` takes anything it can loop over, `b[0]` only a list. `const [...t0] = b` makes the list first. */
  protected listed(name: string): void {
    if (this.temps.get(name)?.list !== true) refuse('a list is taken apart by index, and it may not be a list');
  }

  /** `const { a = 1 } = props`: the output reads `a`, then `if (a === undefined) a = 1`. */
  private spare(name: string, value: Ast, step: Unit): void {
    const test = kid(step.node, 'test');
    const [set, ...rest] = step.taken?.steps ?? [];
    const inner = set === undefined ? null : kid(set.node, 'expression');
    const right = inner === null ? null : kid(inner, 'right');
    if (test === null || set === undefined || inner === null || right === null || rest.length > 0 || step.otherwise !== null) {
      return refuse('a default the proof cannot unfold');
    }
    const asked = test['operator'] === '===' && nameOf(kid(test, 'left')) === name && nameOf(kid(test, 'right')) === 'undefined';
    if (!asked || inner['operator'] !== '=' || nameOf(kid(inner, 'left')) !== name) refuse('a default the proof cannot unfold');
    this.use(set);
    return this.apart(() => this.in(set, () => this.same(value, right)));
  }

  finish(): void {
    for (const unit of this.temps.values()) {
      if (!this.used.has(unit) && !(unit.init !== null && inert(unit.init))) refuse('the output works out a value the source does not');
    }
  }
}

const kept = (node: Ast): boolean => statements([node]).length === 1;
const nodeKind = (node: Ast): string => text(node, 'kind');
