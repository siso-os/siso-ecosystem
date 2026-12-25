// When is it safe to skip a step because the values it watches are the same as last time?
// When it reads nothing else that can change, does nothing but make values, and nobody changes those values afterwards.
import { bare, boundNames, calleeName, isFunction, isHookName, kid, kids, nameOf, present, type Ast } from './ast.core.ts';
import { factsOf, memberPath, type Call } from './facts.core.ts';
import { refuse, type Guard } from './guards.core.ts';
import type { Compiled, Unit } from './units.core.ts';

/** A `useMemo` or `useCallback` the compiler took away, and the step that now makes its value. */
export interface Hint { readonly unit: Unit; readonly fn: Ast; readonly deps: readonly Ast[]; readonly made: Ast }

/** Methods and functions that change neither what they are called on nor what they are given. */
const PURE: ReadonlySet<string> = new Set((
  'map filter join slice concat includes indexOf lastIndexOf find findIndex findLast findLastIndex some every reduce reduceRight flatMap flat '
  + 'toString toFixed toLocaleString toLocaleDateString toLocaleTimeString toISOString getTime getFullYear getMonth getDate getDay getHours '
  + 'getMinutes toUpperCase toLowerCase trim trimStart trimEnd split startsWith endsWith at charAt charCodeAt codePointAt padStart padEnd substring '
  + 'repeat localeCompare normalize has keys values entries toSorted toReversed toSpliced with cn clsx cva twMerge classNames classnames cx String '
  + 'Number Boolean parseInt parseFloat isNaN isFinite stringify isArray abs ceil floor round max min pow sqrt sign trunc from of fromEntries '
  + 'forwardRef memo createElement isValidElement Symbol for'
).split(' '));
/** Not the same twice, so not something to keep. */
const RESTLESS: ReadonlySet<string> = new Set([
  'Date.now', 'Math.random', 'performance.now', 'crypto.randomUUID', 'crypto.getRandomValues', 'nanoid', 'uuid', 'uuidv4',
]);
const PRIMITIVE: ReadonlySet<string> = new Set(['Literal', 'TemplateLiteral', 'BinaryExpression', 'UnaryExpression', 'UpdateExpression']);
const MAKES: ReadonlySet<string> = new Set(['ArrayExpression', 'ObjectExpression', 'NewExpression', 'CallExpression', 'TaggedTemplateExpression']);
/** What `new` may be given a value without changing it. */
const BUILT_IN = /^(?:Date|Map|Set|WeakMap|WeakSet|Array|Object|Error|TypeError|RangeError|URL|URLSearchParams|RegExp|Intl\..+)$/;
const STEADY_SECOND: ReadonlySet<string> = new Set(['useState', 'useReducer', 'useTransition', 'useActionState', 'useOptimistic']);

const covers = (dep: string, path: string): boolean => path === dep || path.startsWith(`${dep}.`);

function primitive(node: Ast): boolean {
  const plain = bare(node);
  if (PRIMITIVE.has(plain.type)) return true;
  if (plain.type === 'MemberExpression') return plain['computed'] !== true && nameOf(kid(plain, 'property')) === 'length';
  const sides = plain.type === 'ConditionalExpression' ? ['consequent', 'alternate'] : plain.type === 'LogicalExpression' ? ['left', 'right'] : [];
  return sides.length > 0 && sides.every((side) => {
    const value = kid(plain, side);
    return value !== null && primitive(value);
  });
}

/** Whether the value could be something new that code may still change: a list, an object, whatever a function hands back. */
function makes(node: Ast): boolean {
  const plain = bare(node);
  if (plain.type === 'CallExpression' && isHookName(calleeName(plain))) return false;
  if (MAKES.has(plain.type)) return true;
  if (plain.type === 'ChainExpression') return makes(kid(plain, 'expression') ?? plain);
  return ['consequent', 'alternate', 'left', 'right', 'object'].some((side) => {
    const value = kid(plain, side);
    return value !== null && makes(value);
  });
}

function restless(call: Call): boolean {
  const { path } = memberPath(kid(call.node, 'callee') ?? call.node);
  return RESTLESS.has(path) || (path === 'Date' && present(kids(call.node, 'arguments')).length === 0);
}

class Rules {
  private readonly compiled: Compiled;
  private readonly react: ReadonlySet<string>;
  private readonly params: ReadonlySet<string>;
  /** The step each local name gets its value from. */
  private readonly from = new Map<string, Unit>();
  /** Names that are the same thing on every render. */
  private readonly steady = new Set<string>();
  /** For each local name, the changeable values made in this render that it may lead to. */
  private readonly reach = new Map<string, ReadonlySet<string>>();
  /** For each name, the steps that write to it. */
  private readonly rewrites = new Map<string, number[]>();

  constructor(fn: Ast, compiled: Compiled, react: ReadonlySet<string>) {
    this.compiled = compiled;
    this.react = react;
    this.params = new Set(present(kids(fn, 'params')).flatMap((p) => boundNames(p)));
    for (const unit of compiled.all) {
      if (unit.name !== '') this.from.set(unit.name, unit);
      else if (unit.node.type === 'VariableDeclaration') {
        for (const d of present(kids(unit.node, 'declarations'))) for (const name of boundNames(kid(d, 'id'))) this.from.set(name, unit);
      }
      for (const write of unit.facts.writes) {
        if (write.member || write.inner) continue;
        const seen = this.rewrites.get(write.root);
        if (seen === undefined) this.rewrites.set(write.root, [unit.index]);
        else seen.push(unit.index);
      }
    }
    for (const unit of compiled.all) if (unit.name !== '') this.learn(unit, unit.name);
  }

  private local(name: string): boolean {
    return this.params.has(name) || this.from.has(name);
  }

  /** `useState(..)` written in this step, if it is React's. */
  private hook(node: Ast): string {
    const plain = bare(node);
    const name = plain.type === 'CallExpression' ? calleeName(plain) : '';
    const callee = kid(plain, 'callee');
    const own = callee !== null && bare(callee).type === 'Identifier' ? this.react.has(name) : callee !== null && this.react.has(memberPath(callee).root);
    return own ? name : '';
  }

  private isSteady(unit: Unit, init: Ast): boolean {
    if (this.rewrites.has(unit.name)) return false;
    const plain = bare(init);
    if (this.hook(plain) === 'useRef' || this.lasting(unit)) return true;
    const base = plain.type === 'MemberExpression' && plain['computed'] === true ? this.from.get(nameOf(kid(plain, 'object')))?.init : null;
    return base !== null && base !== undefined && kid(plain, 'property')?.['value'] === 1 && STEADY_SECOND.has(this.hook(base));
  }

  /** Worked out from nothing that changes, so an earlier render's answer is as good as this one's. React Compiler keeps these for ever. */
  private lasting({ facts }: Unit): boolean {
    if (facts.refReads.size > 0 || facts.calls.some((call) => call.hook || restless(call))) return false;
    return [...facts.reads.keys()].every((name) => !this.local(name) || this.steady.has(name));
  }

  private learn(unit: Unit, name: string): void {
    const init = unit.init === null ? null : bare(unit.init);
    if (init === null) return;
    if (this.isSteady(unit, init)) this.steady.add(name);
    const led = new Set<string>();
    if (!primitive(init) && !(init.type === 'CallExpression' && isHookName(calleeName(init)))) {
      if (makes(init)) led.add(name);
      for (const read of unit.facts.reads.keys()) for (const further of this.reach.get(read) ?? []) led.add(further);
    }
    this.reach.set(name, led);
  }

  private reached(names: Iterable<string>): Set<string> {
    const all = new Set<string>();
    for (const name of names) for (const further of this.reach.get(name) ?? []) all.add(further);
    return all;
  }

  /** May this step change a value that was made in that one? Only if they always run together. */
  private together(name: string, unit: Unit): boolean {
    const maker = this.from.get(name)?.guard ?? null;
    if (maker === null || maker === unit.guard) return true;
    if (unit.guard === null) return false;
    return unit.guard.deps.every((dep) => maker.deps.some((d) => covers(d, dep)) || maker.outs.includes(dep.split('.')[0] ?? ''));
  }

  private call(unit: Unit, call: Call): void {
    const { path } = memberPath(kid(call.node, 'callee') ?? call.node);
    if (call.later) return;
    if (call.hook) {
      if (unit.guard !== null) refuse(`the hook ${call.name} is behind a memo guard`);
      return;
    }
    if (unit.guard !== null && restless(call)) refuse(`${path} would be kept from an earlier render`);
    const receiver = call.on === null ? '' : memberPath(call.on).root;
    if (unit.guard !== null && call.bareStatement) {
      const own = this.reach.get(receiver) ?? new Set<string>();
      const outside = own.size === 0 || [...own].some((name) => this.from.get(name)?.guard !== unit.guard);
      if (outside) refuse(`${call.name}() runs for what it does, and a memo guard would skip it`);
    }
    if (PURE.has(call.name) || (call.node.type === 'NewExpression' && BUILT_IN.test(path))) return;
    const touched = this.reached(call.inner ? unit.facts.reads.keys() : factsOf(call.node).reads.keys());
    for (const name of touched) if (!this.together(name, unit)) refuse(`${call.name}() could change ${name}, which is kept from an earlier render`);
  }

  private writes(unit: Unit): void {
    for (const write of unit.facts.writes) {
      if (write.inner) continue;
      if (!write.member) {
        if (write.later && this.local(write.root)) refuse(`${write.root} is written to after the render`);
        if (!write.later && !this.local(write.root)) refuse(`${write.root} is written to while rendering`);
        if (unit.guard !== null) refuse(`${write.root} is written to behind a memo guard`);
        continue;
      }
      const made = this.reach.get(write.root) ?? new Set<string>();
      if (write.later) {
        if (made.size > 0 && write.prop !== 'current') refuse(`${write.root} is changed after the render`);
        continue;
      }
      if (made.size === 0) refuse(`${write.root} is changed while rendering`);
      for (const name of made) if (this.from.get(name)?.guard !== unit.guard) refuse(`${name} is changed outside the step that made it`);
    }
  }

  private guarded(unit: Unit, guard: Guard): void {
    if (unit.facts.leaves.size > 0) refuse('a memo guard holds a return, a throw or an await');
    for (const [name, paths] of unit.facts.reads) {
      if (name === 'arguments') refuse('arguments is read behind a memo guard');
      if (!this.local(name) || this.steady.has(name) || this.from.get(name)?.guard === guard) continue;
      for (const path of paths) if (!guard.deps.some((dep) => covers(dep, path))) refuse(`a memo guard reads ${path} but does not watch it`);
    }
  }

  private watched(guard: Guard, first: Unit): void {
    for (const dep of guard.deps) {
      const [root = '', ...rest] = dep.split('.');
      const unit = this.from.get(root);
      if (!this.params.has(root) && unit === undefined) refuse(`a memo guard watches ${root}, which is not the component's`);
      if (unit !== undefined && (unit.index >= first.index || unit.guard === guard)) refuse(`a memo guard watches ${root} before it has a value`);
      if (rest.length > (this.params.has(root) ? 1 : 0)) refuse('a memo guard looks inside a value that may not be there');
      if ((this.rewrites.get(root) ?? []).some((index) => index >= first.index)) refuse(`${root} is written to after a memo guard looked at it`);
    }
  }

  private names(unit: Unit): void {
    if (unit.facts.refReads.size > 0) refuse('a ref is read while rendering');
    for (const name of unit.facts.reads.keys()) {
      const from = this.from.get(name);
      if (from === undefined) continue;
      if (from.index >= unit.index && !(unit.facts.captured.has(name) && !this.readNow(unit, name))) refuse(`${name} is used before it has a value`);
      if (from.guard !== null && from.guard !== unit.guard && !from.guard.outs.includes(name)) refuse(`${name} never leaves its memo guard`);
      const later = (this.rewrites.get(name) ?? []).some((index) => index >= unit.index);
      if (later && unit.facts.captured.has(name)) refuse(`a function holds ${name}, which is written to later`);
    }
  }

  /** Read by the step itself, not only by a function it makes for later. */
  private readNow(unit: Unit, name: string): boolean {
    return !(unit.init !== null && isFunction(bare(unit.init))) && unit.facts.reads.has(name);
  }

  /** A `useMemo` the author asked for must still hold for as long as they asked, and no longer. */
  private hint(hint: Hint): void {
    const deps = hint.deps.map((dep) => {
      const { path, root } = memberPath(dep);
      return root === '' ? refuse('a useMemo watches something that is not a path') : path;
    });
    for (const [name, paths] of factsOf(hint.fn).reads) {
      if (!this.local(name) || this.steady.has(name)) continue;
      for (const path of paths) if (!deps.some((dep) => covers(dep, path))) refuse(`the author's useMemo leaves out ${path}`);
    }
    const { guard } = hint.unit;
    if (primitive(hint.made)) return;
    if (guard === null) return refuse('a value the author kept is made on every render');
    for (const dep of guard.deps) {
      if (!this.steady.has(dep) && !deps.some((d) => covers(d, dep))) refuse(`a value the author kept is now made again when ${dep} changes`);
    }
  }

  check(hints: readonly Hint[]): void {
    const seen = new Set<Guard>();
    for (const unit of this.compiled.all) {
      this.names(unit);
      for (const call of unit.facts.calls) this.call(unit, call);
      this.writes(unit);
      if (unit.guard === null) continue;
      if (!seen.has(unit.guard)) this.watched(unit.guard, unit);
      seen.add(unit.guard);
      this.guarded(unit, unit.guard);
    }
    for (const hint of hints) this.hint(hint);
  }
}

export function checkGuards(fn: Ast, compiled: Compiled, hints: readonly Hint[], react: ReadonlySet<string>): void {
  new Rules(fn, compiled, react).check(hints);
}
