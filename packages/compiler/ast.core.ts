// The few questions the proof asks of an ESTree syntax tree. Any parser that gives TS-ESTree will do; it is handed in.
export interface Ast { readonly type: string; readonly [key: string]: unknown }

export const isAst = (value: unknown): value is Ast =>
  typeof value === 'object' && value !== null && 'type' in value && typeof value.type === 'string';

export function kid(node: Ast, key: string): Ast | null {
  const value = node[key];
  return isAst(value) ? value : null;
}

/** The nodes in a list. A hole (`[, b]`) keeps its place as null. */
export function kids(node: Ast, key: string): readonly (Ast | null)[] {
  const value = node[key];
  return Array.isArray(value) ? value.map((item: unknown) => (isAst(item) ? item : null)) : [];
}

export const present = (nodes: readonly (Ast | null)[]): readonly Ast[] => nodes.filter((node) => node !== null);

export const text = (node: Ast, key: string): string => {
  const value = node[key];
  return typeof value === 'string' ? value : '';
};

export const nameOf = (node: Ast | null): string => (node?.type === 'Identifier' ? text(node, 'name') : '');

const WRAPPERS: ReadonlySet<string> = new Set([
  'ParenthesizedExpression', 'TSAsExpression', 'TSSatisfiesExpression', 'TSNonNullExpression', 'TSTypeAssertion', 'TSInstantiationExpression',
]);

/** The expression inside brackets and type casts, which are gone when the program runs. */
export function bare(node: Ast): Ast {
  let at = node;
  while (WRAPPERS.has(at.type)) {
    const inner = kid(at, 'expression');
    if (inner === null) return at;
    at = inner;
  }
  return at;
}

const FUNCTIONS: ReadonlySet<string> = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression']);
export const isFunction = (node: Ast): boolean => FUNCTIONS.has(node.type);

const ERASED: ReadonlySet<string> = new Set(['TSInterfaceDeclaration', 'TSTypeAliasDeclaration', 'TSDeclareFunction', 'EmptyStatement']);

/** A statement that leaves nothing behind when the types are taken off. An enum or a namespace is not one: it is code. */
export function isErased(node: Ast): boolean {
  if (ERASED.has(node.type) || node['declare'] === true) return true;
  if (node.type === 'ImportDeclaration') return node['importKind'] === 'type';
  if (node.type !== 'ExportNamedDeclaration') return false;
  if (node['exportKind'] === 'type') return true;
  const inner = kid(node, 'declaration');
  return inner !== null && isErased(inner);
}

export const statements = (nodes: readonly (Ast | null)[]): readonly Ast[] => present(nodes).filter((node) => !isErased(node));

/** What JSX keeps of the text between two tags: a line break and the blanks around it are layout, not text. */
export function jsxText(raw: string): string {
  if (!raw.includes('\n') && !raw.includes('\r')) return raw.replaceAll('\t', ' ');
  const lines = raw.split(/\r\n|\n|\r/);
  const last = lines.findLastIndex((line) => /[^ \t]/.test(line));
  let out = '';
  for (const [i, line] of lines.entries()) {
    let kept = line.replaceAll('\t', ' ');
    if (i !== 0) kept = kept.replace(/^ +/, '');
    if (i !== lines.length - 1) kept = kept.replace(/ +$/, '');
    if (kept !== '') out += i === last ? kept : `${kept} `;
  }
  return out;
}

/** The children that reach React: text that is only layout and `{/* a comment *\/}` do not. */
export function jsxChildren(node: Ast): readonly Ast[] {
  return present(kids(node, 'children')).filter((child) => {
    if (child.type === 'JSXText') return jsxText(rawText(child)) !== '';
    return child.type !== 'JSXExpressionContainer' || kid(child, 'expression')?.type !== 'JSXEmptyExpression';
  });
}

export const rawText = (node: Ast): string => text(node, 'raw') || text(node, 'value');

export const isHookName = (name: string): boolean => name === 'use' || /^use[A-Z0-9]/.test(name);

/** `useMemo` for both `useMemo(..)` and `React.useMemo(..)`; '' for a callee that has no such last name. */
export function calleeName(call: Ast): string {
  const callee = kid(call, 'callee');
  if (callee === null) return '';
  const plain = bare(callee);
  if (plain.type === 'MemberExpression' && plain['computed'] !== true) return nameOf(kid(plain, 'property'));
  return nameOf(plain);
}

/** The names a parameter or a declaration binds, through every pattern. */
export function boundNames(pattern: Ast | null, out: string[] = []): string[] {
  if (pattern === null) return out;
  if (pattern.type === 'Identifier') out.push(text(pattern, 'name'));
  else if (pattern.type === 'ObjectPattern') {
    for (const prop of present(kids(pattern, 'properties'))) boundNames(kid(prop, prop.type === 'RestElement' ? 'argument' : 'value'), out);
  } else if (pattern.type === 'ArrayPattern') for (const item of present(kids(pattern, 'elements'))) boundNames(item, out);
  else if (pattern.type === 'AssignmentPattern') boundNames(kid(pattern, 'left'), out);
  else if (pattern.type === 'RestElement') boundNames(kid(pattern, 'argument'), out);
  else if (pattern.type === 'TSParameterProperty') boundNames(kid(pattern, 'parameter'), out);
  return out;
}
