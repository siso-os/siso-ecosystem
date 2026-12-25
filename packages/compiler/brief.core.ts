// Writes a component down the way brc 0.4.0 reads best: alone, without types, and with a stand-in name for each thing it has no words for.
//   /\d+/g              ->  _re0_
//   new Map(rows)       ->  _new1_(rows)
//   `${n} items`        ->  _tpl2_(n)        brc reads a template as text, and misses that it uses n
//   async () => {..}    ->  _async3_(() => {..})      brc drops the async
//   await save(n)       ->  _await4_(save(n))
//   throw problem       ->  return _throw5_(problem)
// Fitting (fit.core.ts) puts the real words back. The proof then reads the finished text, so nothing here has to be trusted.
import {
  bare, boundNames, isAst, isErased, isFunction, kid, kids, nameOf, present, text, type Ast,
} from './ast.core.ts';
import { endOf, startOf, type Component } from './components.core.ts';
import { memberPath } from './facts.core.ts';

/** Stand-in names, and the node each one stands for. */
export type Stands = Map<string, Ast>;
export type Edit = readonly [start: number, end: number, put: string];

const STAND = /^_(re|new|tag|tpl|async|await|throw)\d+_$/;
export const standKind = (name: string): string => STAND.exec(name)?.[1] ?? '';

/** Characters brc takes for the start of a string or a comment, even in the text between two tags. */
const SPELLED: ReadonlyMap<string, string> = new Map([["'", '&apos;'], ['"', '&quot;'], ['`', '&#96;'], ['/', '&#47;'], [' ', '&#32;']]);
/** It also drops a lone space between two values: `{first} {last}`. */
const spellOut = (raw: string): string => (/^ +$/.test(raw) ? raw.replaceAll(' ', '&#32;') : raw.replace(/['"`/]/g, (char) => SPELLED.get(char) ?? char));
export function readBack(raw: string): string {
  let out = raw;
  for (const [char, spelled] of SPELLED) out = out.replaceAll(spelled, char);
  return out;
}

const TYPES: readonly string[] = ['typeAnnotation', 'returnType', 'typeParameters', 'typeArguments'];
/** What brc 0.4.0 cannot read and has no stand-in. Asking would only waste time: the proof turns every one of these down. */
const UNREAD: ReadonlyMap<string, string> = new Map([
  ['TryStatement', 'try/catch'], ['SwitchStatement', 'switch'], ['ClassDeclaration', 'a class'], ['ClassExpression', 'a class'], ['ForInStatement', 'for..in'],
  ['DoWhileStatement', 'do..while'], ['LabeledStatement', 'a label'], ['SequenceExpression', 'a comma expression'], ['ImportExpression', 'import()'],
  ['ThisExpression', 'this'], ['MetaProperty', 'import.meta'], ['TSEnumDeclaration', 'an enum'], ['YieldExpression', 'yield'],
]);

/** Thrown for a component brc should not be asked about. */
export class Unread extends Error {}

export function apply(source: string, edits: readonly Edit[], from: number, to: number): string {
  let out = '';
  let at = from;
  for (const [start, end, put] of edits.toSorted((a, b) => a[0] - b[0] || a[1] - b[1])) {
    if (start < at || end > to) continue;
    out += source.slice(at, start) + put;
    at = end;
  }
  return out + source.slice(at, to);
}

class Brief {
  readonly cuts: Edit[] = [];
  private readonly source: string;
  private readonly stands: Stands;
  private readonly bound = new Set<string>();
  /** Names that stand-ins hide from brc. A name of the component's own among them would hide something it must watch. */
  private readonly hidden = new Set<string>();

  constructor(source: string, stands: Stands) {
    this.source = source;
    this.stands = stands;
  }

  private stand(kind: string, node: Ast): string {
    const name = `_${kind}${this.stands.size}_`;
    this.stands.set(name, node);
    return name;
  }

  private cut(start: number, end: number, put: string): void {
    this.cuts.push([start, end, put]);
  }

  private hide(callee: Ast | null): void {
    const { root } = callee === null ? { root: '' } : memberPath(callee);
    if (root === '') throw new Unread('something called that has no name');
    this.hidden.add(root);
  }

  /** `=> ( <li /> )` as `=> <li />`: brc loses the closing bracket when it copies such a function. */
  private unwrapBody(arrow: Ast): void {
    const body = kid(arrow, 'body');
    if (body === null || !bare(body).type.startsWith('JSX')) return;
    const inner = bare(body);
    const open = this.source.lastIndexOf('=>', startOf(inner) - 1) + 2;
    if (!this.source.slice(open, startOf(inner)).trimStart().startsWith('(')) return;
    this.cut(open, startOf(inner), ' ');
    this.cut(endOf(inner), endOf(arrow), '');
  }

  private fn(node: Ast): void {
    if (node['generator'] === true) throw new Unread('a generator');
    for (const param of present(kids(node, 'params'))) for (const name of boundNames(param)) this.bound.add(name);
    if (node.type === 'FunctionDeclaration') this.bound.add(nameOf(kid(node, 'id')));
    const lead = node.type === 'FunctionDeclaration' ? `const ${nameOf(kid(node, 'id'))} = ` : '';
    const start = startOf(node);
    if (node['async'] === true) {
      if (!this.source.startsWith('async', start)) throw new Unread('an async method');
      this.cut(start, start + 5, `${lead}${this.stand('async', node)}(`);
    } else if (lead !== '') this.cut(start, start, lead);
    if (node.type === 'ArrowFunctionExpression') this.unwrapBody(node);
    const tail = `${node['async'] === true ? ')' : ''}${lead === '' ? '' : ';'}`;
    if (tail !== '') this.cut(endOf(node), endOf(node), tail);
  }

  private template(node: Ast): void {
    const quasi = node.type === 'TaggedTemplateExpression' ? kid(node, 'quasi') : node;
    const values = quasi === null ? [] : present(kids(quasi, 'expressions'));
    if (node.type === 'TaggedTemplateExpression') this.hide(kid(node, 'tag'));
    else if (values.length === 0) return;
    const name = this.stand(node.type === 'TaggedTemplateExpression' ? 'tag' : 'tpl', node);
    let from = startOf(node);
    for (const [i, value] of values.entries()) {
      this.cut(from, startOf(value), i === 0 ? `${name}((` : '), (');
      from = endOf(value);
    }
    this.cut(from, endOf(node), values.length === 0 ? `${name}()` : '))');
  }

  private construct(node: Ast): void {
    const callee = kid(node, 'callee');
    this.hide(callee);
    if (callee === null) return;
    const bareNew = present(kids(node, 'arguments')).length === 0;
    const name = this.stand('new', node);
    this.cut(startOf(node), bareNew ? endOf(node) : endOf(callee), bareNew ? `${name}()` : name);
  }

  private types(node: Ast): void {
    if (node.type === 'TSNonNullExpression') this.cut(endOf(node) - 1, endOf(node), '');
    if (node.type === 'TSAsExpression' || node.type === 'TSSatisfiesExpression') {
      const type = kid(node, 'typeAnnotation');
      const word = type === null ? -1 : this.source.lastIndexOf(node.type === 'TSAsExpression' ? 'as' : 'satisfies', startOf(type) - 1);
      if (word > 0) this.cut(word, endOf(node), '');
      return;
    }
    for (const key of TYPES) {
      const type = kid(node, key);
      const asked = node.type === 'Identifier' && node['optional'] === true;
      if (type !== null) this.cut(asked ? startOf(node) + text(node, 'name').length : startOf(type), endOf(type), '');
    }
  }

  walk(node: Ast, outer = false): void {
    const why = UNREAD.get(node.type);
    if (why !== undefined) throw new Unread(why);
    if (isErased(node)) {
      if (node.type !== 'EmptyStatement') this.cut(startOf(node), endOf(node), '');
      return;
    }
    switch (node.type) {
      case 'JSXText': {
        const raw = this.source.slice(startOf(node), endOf(node));
        const spelled = spellOut(raw);
        if (spelled !== raw) this.cut(startOf(node), endOf(node), spelled);
        return;
      }
      case 'Literal':
        if (typeof node['bigint'] === 'string' || (typeof node['regex'] === 'object' && node['regex'] !== null)) {
          this.cut(startOf(node), endOf(node), this.stand('re', node));
        }
        return;
      case 'VariableDeclarator': for (const name of boundNames(kid(node, 'id'))) this.bound.add(name); break;
      case 'TemplateLiteral': case 'TaggedTemplateExpression': this.template(node); break;
      case 'NewExpression': this.construct(node); break;
      case 'AwaitExpression': {
        const value = kid(node, 'argument');
        if (value !== null) this.cut(startOf(node), startOf(value), `${this.stand('await', node)}((`);
        if (value !== null) this.cut(endOf(value), endOf(node), '))');
        break;
      }
      case 'ForOfStatement': if (node['await'] === true) throw new Unread('for await'); break;
      case 'ThrowStatement': {
        const value = kid(node, 'argument');
        if (value !== null) this.cut(startOf(node), startOf(value), `return ${this.stand('throw', node)}((`);
        if (value !== null) this.cut(endOf(value), endOf(node), '));');
        break;
      }
      default: if (isFunction(node)) {
        if (outer) this.outer(node);
        else this.fn(node);
      }
    }
    this.types(node);
    const typed = node.type === 'TaggedTemplateExpression' ? kid(node, 'quasi') : null;
    for (const key of Object.keys(node)) {
      if (TYPES.includes(key) || (typed !== null && key !== 'quasi')) continue;
      const value = node[key];
      if (value === typed && typed !== null) for (const item of present(kids(typed, 'expressions'))) this.walk(item);
      else if (Array.isArray(value)) for (const item of value) this.child(item);
      else this.child(value);
    }
  }

  private child(value: unknown): void {
    if (isAst(value)) this.walk(value);
  }

  private outer(node: Ast): void {
    for (const param of present(kids(node, 'params'))) for (const name of boundNames(param)) this.bound.add(name);
  }

  check(): void {
    for (const name of this.hidden) if (this.bound.has(name)) throw new Unread(`${name}, which is the component's own, called with new or as a tag`);
  }
}

/** One component as brc is given it: `function Name(..) {..}` or `const Name = (..) => ..;`. */
export function briefFor({ name, fn }: Component, source: string, stands: Stands): string {
  const brief = new Brief(source, stands);
  brief.walk(fn, true);
  brief.check();
  const out = apply(source, brief.cuts, startOf(fn), endOf(fn));
  if (fn.type === 'ArrowFunctionExpression') return `const ${name} = ${out};\n`;
  return kid(fn, 'id') === null ? `${out.replace(/^function\s*/, `function ${name}`)}\n` : `${out}\n`;
}

/** The author said no, or already uses a name that is spoken for. Null when the file may go to brc. */
export function optedOut(source: string): string | null {
  if (/['"]use no (?:memo|forget)['"]|eslint-disable[^\n]*react-hooks/.test(source)) return 'the author opted out';
  return /\b_(?:(?:re|new|tag|tpl|async|await|throw)\d+_|c)\b/.test(source) ? 'the source uses a name kept for the compiler' : null;
}
