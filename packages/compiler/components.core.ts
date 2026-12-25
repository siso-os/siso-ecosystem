// Finds the components and hooks in a file: the functions React Compiler would compile.
import { bare, calleeName, isAst, isFunction, isHookName, kid, kids, nameOf, present, type Ast } from './ast.core.ts';

export interface Component {
  readonly name: string;
  readonly fn: Ast;
}

const at = (node: Ast, key: 'start' | 'end'): number => {
  const value = node[key];
  return typeof value === 'number' ? value : -1;
};
export const startOf = (node: Ast): number => at(node, 'start');
export const endOf = (node: Ast): number => at(node, 'end');

/** Uses JSX or a hook in its own body, not only in a function inside it. */
function rendersOrHooks(node: Ast): boolean {
  if (node.type === 'JSXElement' || node.type === 'JSXFragment') return true;
  if (node.type === 'CallExpression' && isHookName(calleeName(node))) return true;
  for (const key of Object.keys(node)) {
    const value = node[key];
    if (Array.isArray(value)) {
      for (const item of value) if (isAst(item) && !isFunction(item) && rendersOrHooks(item)) return true;
    } else if (isAst(value) && !isFunction(value) && rendersOrHooks(value)) return true;
  }
  return false;
}

/** The functions React Compiler would compile: named like a component or a hook, and doing what one does. */
function wanted(name: string, fn: Ast): boolean {
  const body = kid(fn, 'body');
  if (body === null || fn['async'] === true || fn['generator'] === true) return false;
  if (!isHookName(name) && (!/^[A-Z]/.test(name) || kids(fn, 'params').length > 2)) return false;
  return rendersOrHooks(body);
}

function fromValue(name: string, raw: Ast, out: Component[]): void {
  const node = bare(raw);
  if (isFunction(node)) {
    const own = nameOf(kid(node, 'id')) || name;
    if (wanted(own, node)) out.push({ name: own, fn: node });
  } else if (node.type === 'CallExpression' && /^(?:memo|forwardRef)$/.test(calleeName(node))) {
    const first = present(kids(node, 'arguments'))[0];
    if (first !== undefined) fromValue(name === '' ? 'Component' : name, first, out);
  }
}

export function componentsOf(program: Ast): readonly Component[] {
  const out: Component[] = [];
  for (const statement of present(kids(program, 'body'))) {
    const node = statement.type.startsWith('Export') ? (kid(statement, 'declaration') ?? statement) : statement;
    if (node.type === 'FunctionDeclaration') fromValue(nameOf(kid(node, 'id')), node, out);
    else if (node.type === 'VariableDeclaration') {
      for (const d of present(kids(node, 'declarations'))) {
        const init = kid(d, 'init');
        if (init !== null) fromValue(nameOf(kid(d, 'id')), init, out);
      }
    } else if (statement.type === 'ExportDefaultDeclaration') fromValue('', node, out);
  }
  return out;
}

/** Nothing in it is worth keeping between renders: hooks, names and plain values only. React Compiler leaves such a function alone too. */
export function nothingToKeep(node: Ast): boolean {
  if (node.type === 'ThrowStatement') return true;
  if (node.type === 'CallExpression' && !isHookName(calleeName(node))) return false;
  if (isFunction(node) || /^JSX(?:Element|Fragment)$|^(?:Array|Object|New|TaggedTemplate)Expression$/.test(node.type)) return false;
  return Object.keys(node).every((key) => {
    const value = node[key];
    if (Array.isArray(value)) return value.every((item: unknown) => !isAst(item) || nothingToKeep(item));
    return !isAst(value) || value.type.startsWith('TS') || nothingToKeep(value);
  });
}
