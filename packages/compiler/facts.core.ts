// What one statement of a component reads, calls and writes, and when: while React renders, or later, in an event handler or an effect.
// Names a nested scope declares itself are not reported as reads. The proof asks these facts of the compiler's output.
import { bare, boundNames, calleeName, isAst, isFunction, isHookName, kid, kids, nameOf, present, text, type Ast } from './ast.core.ts';

export interface Call {
  readonly node: Ast; readonly name: string; readonly hook: boolean; readonly later: boolean;
  /** Its value is thrown away: it can only be there for what it does. */
  readonly bareStatement: boolean;
  /** The object a method is called on. Null for a plain call. */
  readonly on: Ast | null;
  /** It uses a name that a function around it declares: `rows.map((row) => show(row))`. */
  readonly inner: boolean;
}
/** `count = 1` has no path; `a.b.c = 1` has the root `a`, is a member, and is not direct. */
export interface Write {
  readonly root: string; readonly member: boolean; readonly direct: boolean; readonly prop: string; readonly later: boolean; readonly inner: boolean;
}
export interface Facts {
  /** Each free name, with the paths read from it: `a` and `a.b.c`. */
  readonly reads: Map<string, Set<string>>;
  readonly captured: Set<string>;
  readonly calls: Call[];
  readonly writes: Write[];
  /** Leaves the statement early while rendering: return, throw, await, yield. */
  readonly leaves: Set<string>;
  /** `.current` read while rendering. */
  readonly refReads: Set<string>;
}

const LEAVES: ReadonlySet<string> = new Set(['ReturnStatement', 'ThrowStatement', 'AwaitExpression', 'YieldExpression']);
const LOOPS: ReadonlySet<string> = new Set(['ForStatement', 'ForInStatement', 'ForOfStatement']);

interface At { readonly scopes: readonly ReadonlySet<string>[]; readonly nested: boolean; readonly later: boolean }

/** `a.b.c` as its root and its path. A computed step (`a[i]`) ends the path. */
export function memberPath(node: Ast): { readonly root: string; readonly path: string; readonly steps: number } {
  const props: string[] = [];
  let at = bare(node);
  let steps = 0;
  while (at.type === 'MemberExpression' || at.type === 'ChainExpression') {
    if (at.type === 'MemberExpression') {
      steps += 1;
      if (at['computed'] === true) props.length = 0;
      else props.unshift(nameOf(kid(at, 'property')));
    }
    const next = kid(at, at.type === 'ChainExpression' ? 'expression' : 'object');
    if (next === null) break;
    at = bare(next);
  }
  const root = nameOf(at);
  return { root, path: [root, ...props].join('.'), steps };
}

/** Names a list of statements declares in its own block. */
function declared(nodes: readonly Ast[]): Set<string> {
  const names = new Set<string>();
  for (const node of nodes) {
    if (node.type === 'VariableDeclaration') for (const d of present(kids(node, 'declarations'))) for (const n of boundNames(kid(d, 'id'))) names.add(n);
    if (node.type === 'FunctionDeclaration' || node.type === 'ClassDeclaration') names.add(nameOf(kid(node, 'id')));
  }
  return names;
}

/** What `[a, b.c = 1, ...d] = e` writes to: `a`, `b.c` and `d`. */
function targets(pattern: Ast): readonly Ast[] {
  const parts = pattern.type === 'ArrayPattern' ? kids(pattern, 'elements')
    : pattern.type === 'ObjectPattern' ? present(kids(pattern, 'properties')).map((prop) => (prop.type === 'RestElement' ? prop : kid(prop, 'value')))
      : [kid(pattern, pattern.type === 'AssignmentPattern' ? 'left' : 'argument')];
  return present(parts).flatMap((part) => (/Pattern$|^RestElement$/.test(part.type) ? targets(part) : [part]));
}

class Reader implements Facts {
  readonly reads = new Map<string, Set<string>>();
  readonly captured = new Set<string>();
  readonly calls: Call[] = [];
  readonly writes: Write[] = [];
  readonly leaves = new Set<string>();
  readonly refReads = new Set<string>();
  private innerReads = 0;

  private inner(name: string, at: At): boolean {
    return at.scopes.some((scope) => scope.has(name));
  }

  private read(name: string, path: string, at: At): void {
    if (name === '') return;
    if (this.inner(name, at)) {
      this.innerReads += 1;
      return;
    }
    const paths = this.reads.get(name);
    if (paths === undefined) this.reads.set(name, new Set([path]));
    else paths.add(path);
    if (at.nested) this.captured.add(name);
  }

  private write(target: Ast, at: At): void {
    const node = bare(target);
    if (node.type === 'Identifier') {
      const root = nameOf(node);
      this.writes.push({ root, member: false, direct: true, prop: '', later: at.later, inner: this.inner(root, at) });
      if (at.nested && !this.inner(root, at)) this.captured.add(root);
    } else if (node.type === 'MemberExpression') {
      const { root, steps } = memberPath(node);
      const prop = node['computed'] === true ? '' : nameOf(kid(node, 'property'));
      this.writes.push({ root, member: true, direct: steps === 1, prop, later: at.later, inner: this.inner(root, at) });
      this.walk(node, at);
    } else {
      this.pattern(node, at);
      for (const each of targets(node)) this.write(each, at);
    }
  }

  private fn(node: Ast, at: At, later: boolean): void {
    const names = new Set(kids(node, 'params').flatMap((param) => boundNames(param)));
    if (node.type === 'FunctionExpression') names.add(nameOf(kid(node, 'id')));
    if (node.type !== 'ArrowFunctionExpression') names.add('arguments');
    const inside: At = { scopes: [...at.scopes, names], nested: true, later };
    for (const param of present(kids(node, 'params'))) this.pattern(param, inside);
    const body = kid(node, 'body');
    if (body !== null) this.walk(body, inside);
  }

  /** The default values and computed keys of a pattern: the only parts of it that read. */
  private pattern(node: Ast | null, at: At): void {
    if (node === null) return;
    if (node.type === 'AssignmentPattern') {
      this.pattern(kid(node, 'left'), at);
      const value = kid(node, 'right');
      if (value !== null) this.walk(value, at);
    } else if (node.type === 'ObjectPattern') {
      for (const prop of present(kids(node, 'properties'))) {
        const key = kid(prop, 'key');
        if (prop['computed'] === true && key !== null) this.walk(key, at);
        this.pattern(kid(prop, prop.type === 'RestElement' ? 'argument' : 'value'), at);
      }
    } else if (node.type === 'ArrayPattern') for (const item of kids(node, 'elements')) this.pattern(item, at);
    else if (node.type === 'RestElement') this.pattern(kid(node, 'argument'), at);
  }

  private call(node: Ast, at: At, bareStatement: boolean): void {
    const callee = kid(node, 'callee');
    const name = calleeName(node);
    const hook = isHookName(name);
    const plain = callee === null ? null : bare(callee);
    const on = plain?.type === 'MemberExpression' ? kid(plain, 'object') : null;
    const seen = this.innerReads;
    const slot = this.calls.length;
    const call = { node, name, hook, later: at.later, bareStatement, on: on === null ? null : bare(on), inner: false };
    this.calls.push(call);
    if (plain !== null && isFunction(plain)) this.fn(plain, at, at.later);
    else if (plain !== null) this.walk(plain, at);
    for (const arg of present(kids(node, 'arguments'))) {
      const value = bare(arg);
      // A function handed to a hook runs later. Handed to anything else (`rows.map(f)`), it may run now.
      if (isFunction(value)) this.fn(value, at, hook || at.later);
      else this.walk(value, at);
    }
    if (this.innerReads !== seen) this.calls[slot] = { ...call, inner: true };
  }

  private jsxName(node: Ast | null, at: At): void {
    let name = node;
    const member = name?.type === 'JSXMemberExpression';
    while (name?.type === 'JSXMemberExpression') name = kid(name, 'object');
    const tag = name === null ? '' : text(name, 'name');
    if (member || /^[A-Z_$]/.test(tag)) this.read(tag, tag, at);
  }

  walk(raw: Ast, at: At): void {
    const node = bare(raw);
    if (isFunction(node)) {
      this.fn(node, at, true);
      return;
    }
    if (!at.nested && LEAVES.has(node.type)) this.leaves.add(node.type);
    switch (node.type) {
      case 'Identifier': {
        const name = nameOf(node);
        this.read(name, name, at);
        return;
      }
      case 'JSXIdentifier': case 'BreakStatement': case 'ContinueStatement': case 'MetaProperty': case 'JSXText': case 'Literal': return;
      case 'MemberExpression': {
        const { root, path } = memberPath(node);
        this.read(root, path, at);
        if (!at.later && node['computed'] !== true && nameOf(kid(node, 'property')) === 'current') this.refReads.add(root);
        const object = kid(node, 'object');
        const property = kid(node, 'property');
        if (object !== null && bare(object).type !== 'Identifier') this.walk(object, at);
        if (node['computed'] === true && property !== null) this.walk(property, at);
        return;
      }
      case 'CallExpression': case 'NewExpression': this.call(node, at, false); return;
      case 'ExpressionStatement': {
        const inner = kid(node, 'expression');
        const plain = inner === null ? null : bare(inner);
        const called = plain?.type === 'ChainExpression' ? kid(plain, 'expression') : plain;
        if (called?.type === 'CallExpression') this.call(called, at, true);
        else if (called !== null && called !== undefined) this.walk(called, at);
        return;
      }
      case 'AssignmentExpression': {
        const target = kid(node, 'left');
        const value = kid(node, 'right');
        if (target !== null) {
          this.write(target, at);
          if (node['operator'] !== '=') this.walk(target, at);
        }
        if (value !== null) this.walk(value, at);
        return;
      }
      case 'UpdateExpression': case 'UnaryExpression': {
        const target = kid(node, 'argument');
        if (target === null) return;
        if (node.type === 'UpdateExpression' || node['operator'] === 'delete') this.write(target, at);
        this.walk(target, at);
        return;
      }
      case 'VariableDeclaration': {
        for (const d of present(kids(node, 'declarations'))) {
          this.pattern(kid(d, 'id'), at);
          const init = kid(d, 'init');
          if (init !== null) this.walk(init, at);
        }
        return;
      }
      case 'Property': {
        const key = kid(node, 'key');
        const value = kid(node, 'value');
        if (node['computed'] === true && key !== null) this.walk(key, at);
        if (value !== null) this.walk(value, at);
        return;
      }
      case 'BlockStatement': {
        const body = present(kids(node, 'body'));
        this.each(body, { ...at, scopes: [...at.scopes, declared(body)] });
        return;
      }
      case 'SwitchStatement': {
        const cases = present(kids(node, 'cases'));
        const test = kid(node, 'discriminant');
        if (test !== null) this.walk(test, at);
        const inside = { ...at, scopes: [...at.scopes, declared(cases.flatMap((c) => present(kids(c, 'consequent'))))] };
        for (const c of cases) this.each(present([kid(c, 'test'), ...kids(c, 'consequent')]), inside);
        return;
      }
      case 'CatchClause': {
        const body = kid(node, 'body');
        if (body !== null) this.walk(body, { ...at, scopes: [...at.scopes, new Set(boundNames(kid(node, 'param')))] });
        return;
      }
      case 'LabeledStatement': {
        const body = kid(node, 'body');
        if (body !== null) this.walk(body, at);
        return;
      }
      case 'JSXElement': {
        const open = kid(node, 'openingElement');
        if (open !== null) {
          this.jsxName(kid(open, 'name'), at);
          this.each(present(kids(open, 'attributes')).map((a) => kid(a, a.type === 'JSXSpreadAttribute' ? 'argument' : 'value')).filter((v) => v !== null), at);
        }
        this.each(present(kids(node, 'children')), at);
        return;
      }
      default: this.rest(node, at);
    }
  }

  private rest(node: Ast, at: At): void {
    if (node.type.startsWith('TS')) return;
    let inside = at;
    if (LOOPS.has(node.type)) {
      const head = kid(node, node.type === 'ForStatement' ? 'init' : 'left');
      if (head !== null) {
        inside = { ...at, scopes: [...at.scopes, declared([head])] };
        if (node.type !== 'ForStatement' && head.type !== 'VariableDeclaration') this.write(head, at);
      }
    }
    for (const key of Object.keys(node)) {
      if (key === 'type' || key === 'typeAnnotation' || key === 'typeArguments' || key === 'typeParameters' || key === 'returnType') continue;
      const value = node[key];
      if (isAst(value)) this.walk(value, inside);
      else if (Array.isArray(value)) this.each(present(kids(node, key)), inside);
    }
  }

  private each(nodes: readonly Ast[], at: At): void {
    for (const node of nodes) this.walk(node, at);
  }
}

export function factsOf(node: Ast): Facts {
  const reader = new Reader();
  reader.walk(node, { scopes: [], nested: false, later: false });
  return reader;
}
