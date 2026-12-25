// Reads one memo guard out of a React Compiler's output and checks its bookkeeping:
//   if ($[0] !== a) { x = f(a); $[0] = a; $[1] = x; } else { x = $[1]; }
// Every slot it tests must be stored with the same value, and every value it stores must be restored from the same slot.
import { bare, kid, kids, nameOf, present, statements, text, type Ast } from './ast.core.ts';
import { memberPath } from './facts.core.ts';

/** The compiler's output does not say what the source says, or cannot be shown to. */
export class Refusal extends Error {}
export function refuse(why: string): never {
  throw new Refusal(why);
}

export interface Guard {
  readonly id: number;
  /** What it watches, as paths: `count`, `props.items`. Empty: worked out once and kept. */
  readonly deps: readonly string[];
  /** Names the rest of the component gets from it. */
  readonly outs: readonly string[];
  readonly body: readonly Ast[];
  readonly slots: readonly number[];
}

/** `$[3]` as 3. Null for anything else. */
function slotOf(node: Ast | null): number | null {
  if (node?.type !== 'MemberExpression' || node['computed'] !== true || nameOf(kid(node, 'object')) !== '$') return null;
  const index = kid(node, 'property');
  const value = index?.['value'];
  return typeof value === 'number' ? value : refuse('a memo slot is not a plain number');
}

const isSentinel = (node: Ast | null): boolean => {
  const callee = node === null ? null : kid(node, 'callee');
  const arg = node === null ? undefined : present(kids(node, 'arguments'))[0];
  return node?.type === 'CallExpression' && callee !== null && memberPath(callee).path === 'Symbol.for' && arg?.['value'] === 'react.memo_cache_sentinel';
};

const pathOf = (node: Ast | null): string => {
  const plain = node === null ? null : bare(node);
  if (plain?.type === 'Identifier') return nameOf(plain);
  if (plain?.type !== 'MemberExpression') return refuse('a memo guard watches something that is not a name or a path');
  if (plain['computed'] === true || plain['optional'] === true) return refuse('a memo guard watches a computed or optional path');
  const { path, root, steps } = memberPath(plain);
  return root !== '' && path.split('.').length === steps + 1 ? path : refuse('a memo guard watches something that is not a name or a path');
};

function tests(node: Ast, out: Ast[] = []): Ast[] {
  const left = kid(node, 'left');
  const right = kid(node, 'right');
  if (node.type !== 'LogicalExpression' || left === null || right === null) out.push(node);
  else if (node['operator'] === '||') tests(right, tests(left, out));
  else refuse('a memo guard joins its tests with something other than ||');
  return out;
}

/** `a = b;` as its two sides. */
function assignment(node: Ast): readonly [Ast, Ast] | null {
  const inner = node.type === 'ExpressionStatement' ? kid(node, 'expression') : null;
  if (inner?.type !== 'AssignmentExpression' || inner['operator'] !== '=') return null;
  const left = kid(inner, 'left');
  const right = kid(inner, 'right');
  return left === null || right === null ? null : [bare(left), bare(right)];
}

export const blockOf = (node: Ast | null): readonly Ast[] =>
  statements(node === null ? [] : node.type === 'BlockStatement' ? kids(node, 'body') : [node]);

/** Null when the `if` is one the author wrote. */
export function readGuard(node: Ast, id: number): Guard | null {
  const test = kid(node, 'test');
  if (test === null) return null;
  const checks = tests0(test);
  if (checks === null) return null;
  const watched = new Map<number, string>();
  const kept = new Set<number>();
  for (const check of checks) {
    const slot = slotOf(kid(check, 'left'));
    if (check.type !== 'BinaryExpression' || slot === null) return refuse('a memo guard mixes slot tests with something else');
    if (check['operator'] === '!==') watched.set(slot, pathOf(kid(check, 'right')));
    else if (check['operator'] === '===' && isSentinel(kid(check, 'right')) && checks.length === 1) kept.add(slot);
    else return refuse('a memo guard has a test that is not `$[i] !== value`');
  }
  const body = [...blockOf(kid(node, 'consequent'))];
  const stored = new Map<number, string>();
  for (let last = body.at(-1); last !== undefined; last = body.at(-1)) {
    const pair = assignment(last);
    const slot = pair === null ? null : slotOf(pair[0]);
    if (pair === null || slot === null) break;
    if (stored.has(slot)) return refuse('a memo slot is stored twice');
    stored.set(slot, pathOf(pair[1]));
    body.pop();
  }
  for (const [slot, path] of watched) if (stored.get(slot) !== path) return refuse('a memo guard tests one value and stores another');
  const outs = new Map([...stored].filter(([slot]) => !watched.has(slot)));
  for (const slot of kept) if (!outs.has(slot)) return refuse('a run-once memo guard never fills its slot');
  const restores = blockOf(kid(node, 'alternate'));
  if (restores.length !== outs.size) return refuse('a memo guard does not restore what it stored');
  for (const restore of restores) {
    const pair = assignment(restore);
    const slot = pair === null ? null : slotOf(pair[1]);
    if (pair === null || slot === null || nameOf(pair[0]) === '' || outs.get(slot) !== nameOf(pair[0])) return refuse('a memo guard restores the wrong slot');
    outs.delete(slot);
  }
  return { id, deps: [...watched.values()], outs: restores.map((r) => text(assignment(r)?.[0] ?? r, 'name')), body, slots: [...stored.keys()] };
}

/** The tests of an `if` whose first test looks at a memo slot. */
function tests0(test: Ast): readonly Ast[] | null {
  let first: Ast | null = test;
  while (first?.type === 'LogicalExpression') first = kid(first, 'left');
  const left = first === null ? null : kid(first, 'left');
  return left !== null && slotOf(left) !== null ? tests(test) : null;
}
