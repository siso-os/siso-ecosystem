// Proves that a React Compiler's output is its input plus memoization, one component at a time, or says why it cannot tell.
// same.core.ts takes the memo guards away and compares what is left with the source. guard-rules.core.ts checks that skipping each guarded step is
// safe. Together they are the whole trust in the fast path: brc, the stand-ins and the splicing can all be wrong, and the file still falls back.
import { kid, kids, nameOf, present, type Ast } from './ast.core.ts';
import type { Edit, Stands } from './brief.core.ts';
import { endOf, startOf } from './components.core.ts';
import { Fitting } from './fit.core.ts';
import { checkGuards } from './guard-rules.core.ts';
import { blockOf, refuse, Refusal } from './guards.core.ts';
import { Comparison } from './same.core.ts';
import { readCompiled, type Compiled } from './units.core.ts';

export type Answer<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly why: string };

const bodyOf = (fn: Ast): readonly Ast[] => {
  const body = kid(fn, 'body');
  return body === null || body.type === 'BlockStatement' ? blockOf(body) : [{ type: 'ReturnStatement', argument: body }];
};

/** Names a file imports from React, so a hook of the author's own that happens to be called `useState` is not taken for React's. */
export function reactNames(program: Ast): ReadonlySet<string> {
  const from = present(kids(program, 'body')).filter((node) => node.type === 'ImportDeclaration' && kid(node, 'source')?.['value'] === 'react');
  return new Set(from.flatMap((node) => present(kids(node, 'specifiers'))).filter((s) => {
    const imported = kid(s, 'imported');
    return imported === null || nameOf(imported) === nameOf(kid(s, 'local'));
  }).map((s) => nameOf(kid(s, 'local'))));
}

function answer<T>(run: () => T): Answer<T> {
  try {
    return { ok: true, value: run() };
  } catch (error) {
    if (error instanceof Refusal) return { ok: false, why: error.message };
    throw error;
  }
}

function compiledIn(fn: Ast, output: Ast): Compiled {
  if ((fn.type === 'ArrowFunctionExpression') !== (output.type === 'ArrowFunctionExpression')) refuse('a function of another kind');
  return readCompiled(output) ?? refuse('the component was left as it was');
}

function compare(check: Comparison, fn: Ast, output: Ast, compiled: Compiled): void {
  const head = (node: Ast): Ast => ({ ...node, type: 'Head', id: null, body: null });
  check.same(head(fn), head(output));
  check.block(bodyOf(fn), compiled.block);
  check.finish();
}

/** Where the real words go back into brc's output. */
export const fit = (source: string, fn: Ast, output: Ast, stands: Stands): Answer<readonly Edit[]> => answer(() => {
  const compiled = compiledIn(fn, output);
  const check = new Fitting(compiled, source, stands);
  compare(check, fn, output, compiled);
  // brc was given a name for a function that has none. Inside the function that name could hide the real one.
  const id = kid(output, 'id');
  return id !== null && kid(fn, 'id') === null ? [...check.edits, [startOf(id), endOf(id), '']] : check.edits;
});

/** `react` holds the names the file imports from React. */
export const prove = (fn: Ast, output: Ast, react: ReadonlySet<string>): Answer<null> => answer(() => {
  const compiled = compiledIn(fn, output);
  if (nameOf(kid(fn, 'id')) !== nameOf(kid(output, 'id'))) refuse('the function has another name');
  const check = new Comparison(compiled);
  compare(check, fn, output, compiled);
  checkGuards(fn, compiled, check.hints, react);
  return null;
});
