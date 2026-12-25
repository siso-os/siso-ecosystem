// A compiled component as a flat list of steps in the order they run, each one knowing which memo guard it sits behind.
import { bare, boundNames, kid, kids, nameOf, present, statements, type Ast } from './ast.core.ts';
import { factsOf, type Facts } from './facts.core.ts';
import { blockOf, readGuard, refuse, type Guard } from './guards.core.ts';

export interface Unit {
  readonly index: number; readonly guard: Guard | null; readonly region: number;
  /** The name it gives a value to, or '' for a step that is only run. */
  readonly name: string;
  readonly init: Ast | null;
  readonly node: Ast;
  readonly facts: Facts;
  /** `const [...t0] = b`: a list, whatever `b` was. */
  readonly list: boolean;
  readonly taken: Block | null; readonly otherwise: Block | null;
}
export interface Block { readonly region: number; readonly steps: readonly Unit[]; readonly named: ReadonlyMap<string, Unit> }
export interface Compiled { readonly block: Block; readonly all: readonly Unit[]; readonly slots: number }

export const TEMP = /^t\d+$/;

class Flattener {
  readonly all: Unit[] = [];
  readonly names = new Set<string>();
  readonly slots = new Set<number>();
  private guards = 0;
  private regions = 0;

  private unit(part: Pick<Unit, 'name' | 'init' | 'node' | 'guard' | 'region'>, reads: Ast, list = false): Unit {
    const made: Unit = { ...part, index: this.all.length, facts: factsOf(reads), list, taken: null, otherwise: null };
    this.all.push(made);
    return made;
  }

  private claim(name: string): void {
    if (this.names.has(name)) refuse(`the name ${name} is declared twice`);
    this.names.add(name);
  }

  block(nodes: readonly Ast[], within: Guard | null): Block {
    this.regions += 1;
    const region = this.regions;
    const steps: Unit[] = [];
    const named = new Map<string, Unit>();
    const waiting = new Set<string>();
    const add = (node: Ast, guard: Guard | null): void => {
      if (node.type === 'VariableDeclaration') {
        for (const d of present(kids(node, 'declarations'))) {
          const id = kid(d, 'id');
          const init = kid(d, 'init');
          const name = nameOf(id);
          for (const bound of boundNames(id)) this.claim(bound);
          const [rest, ...more] = id?.type === 'ArrayPattern' ? kids(id, 'elements') : [];
          const listed = rest?.type === 'RestElement' && more.length === 0 ? nameOf(kid(rest, 'argument')) : '';
          if (TEMP.test(listed) && init !== null) named.set(listed, this.unit({ name: listed, init, node, guard, region }, init, true));
          else if (name === '') steps.push(this.unit({ name: '', init: null, node, guard, region }, node));
          else if (init === null) waiting.add(name);
          else named.set(name, this.unit({ name, init, node, guard, region }, init));
        }
        return;
      }
      const set = node.type === 'ExpressionStatement' ? kid(node, 'expression') : null;
      const target = set?.type === 'AssignmentExpression' && set['operator'] === '=' ? nameOf(kid(set, 'left')) : '';
      const value = set === null ? null : kid(set, 'right');
      if (value !== null && waiting.delete(target)) {
        named.set(target, this.unit({ name: target, init: value, node, guard, region }, value));
        return;
      }
      if (node.type !== 'IfStatement') {
        steps.push(this.unit({ name: '', init: null, node, guard, region }, node));
        return;
      }
      const found = readGuard(node, this.guards);
      if (found !== null) {
        if (guard !== null) refuse('one memo guard sits inside another');
        this.guards += 1;
        for (const slot of found.slots) {
          if (this.slots.has(slot)) refuse('two memo guards share a slot');
          this.slots.add(slot);
        }
        for (const out of found.outs) if (!waiting.has(out)) refuse(`a memo guard restores ${out}, which already had a value`);
        for (const inner of found.body) add(inner, found);
        for (const out of found.outs) if (!named.has(out)) refuse(`a memo guard restores ${out}, which it does not always set`);
        return;
      }
      const test = kid(node, 'test');
      if (test === null) return;
      const at = this.unit({ name: '', init: null, node, guard, region }, test);
      const other = kid(node, 'alternate');
      const taken = this.block(blockOf(kid(node, 'consequent')), guard);
      const whole: Unit = { ...at, taken, otherwise: other === null ? null : this.block(blockOf(other), guard) };
      this.all[at.index] = whole;
      steps.push(whole);
    };
    for (const node of nodes) add(node, within);
    if (waiting.size > 0) refuse(`${[...waiting].join(', ')} never gets a value`);
    return { region, steps, named };
  }
}

/** Null when the compiler left the function alone: no `const $ = _c(n)` at the top. */
export function readCompiled(fn: Ast): Compiled | null {
  const body = kid(fn, 'body');
  if (body?.type !== 'BlockStatement') return null;
  const [first, ...rest] = statements(kids(body, 'body'));
  const d = first?.type === 'VariableDeclaration' ? present(kids(first, 'declarations'))[0] : undefined;
  const init = d === undefined ? null : kid(d, 'init');
  if (d === undefined || nameOf(kid(d, 'id')) !== '$' || init === null || nameOf(kid(bare(init), 'callee')) !== '_c') return null;
  const size = present(kids(bare(init), 'arguments'))[0]?.['value'];
  const flat = new Flattener();
  for (const name of present(kids(fn, 'params')).flatMap((p) => boundNames(p))) flat.names.add(name);
  const block = flat.block(rest, null);
  const slots = typeof size === 'number' ? size : refuse('the memo cache has no plain size');
  for (const slot of flat.slots) if (slot >= slots) refuse('a memo slot is outside the cache');
  return { block, all: flat.all, slots };
}
