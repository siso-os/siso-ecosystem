// Runs React Compiler's job through brc (Blood, compiled to wasm) and keeps the answer only when it is proven to be the same program.
// brc 0.4.0 is quick and often wrong: it deletes calls whose value is unused, drops brackets, and reads one branch of a switch.
// So each component goes to it alone, its answer is parsed again and proven by memo-proof.core.ts, and any doubt sends the file to the next compiler.
import type { Brc } from './brc-wasm.ts';
import { kid, kids, present, statements, type Ast } from './ast.core.ts';
import { apply, briefFor, optedOut, Unread, type Edit, type Stands } from './brief.core.ts';
import { componentsOf, endOf, nothingToKeep, startOf, type Component } from './components.core.ts';
import { fit, prove, reactNames } from './memo-proof.core.ts';

export interface Compiler { readonly name: string; readonly compile: (file: string, source: string) => string }

export interface Tools {
  readonly brc: Brc;
  /** An ESTree syntax tree, or null when the text does not parse. */
  readonly parse: (file: string, source: string) => Ast | null;
  /** Asked in order when brc is not trusted with a file. Put the official compiler here. */
  readonly fallbacks: readonly Compiler[];
}

export interface Fast {
  readonly code: string;
  /** `brc`, `none` for a file with nothing to memoize, or the name of the fallback that did it. */
  readonly by: string;
  /** Why brc's answer was not used. */
  readonly why: string | null;
  readonly components: number;
}

const IMPORT = 'import { c as _c } from "react/compiler-runtime";\n';

/** The one function in a statement brc wrote: `function A() {}` or `const A = () => {}`. */
function functionIn(statement: Ast): Ast | null {
  if (statement.type === 'FunctionDeclaration') return statement;
  const [d] = present(kids(statement, 'declarations'));
  return d === undefined ? null : kid(d, 'init');
}

type Attempt = { readonly code: string } | { readonly why: string };

/** Everything outside the components is the author's own text, letter for letter. */
function splice(source: string, program: Ast, swaps: readonly (readonly [Component, string])[]): string {
  const first = present(kids(program, 'body')).find((node) => typeof node['directive'] !== 'string');
  const start = first === undefined ? 0 : startOf(first);
  const edits = swaps.map(([{ fn }, text]): Edit => [startOf(fn), endOf(fn), text]);
  return apply(source, [[start, start, IMPORT], ...edits], 0, source.length);
}

function tryBrc(source: string, program: Ast, components: readonly Component[], tools: Tools): Attempt {
  const no = optedOut(source);
  if (no !== null) return { why: no };
  const stands: Stands = new Map();
  const briefs: string[] = [];
  for (const component of components) {
    try {
      briefs.push(briefFor(component, source, stands));
    } catch (error) {
      if (error instanceof Unread) return { why: `${component.name}: ${error.message}` };
      throw error;
    }
  }
  let output = '';
  try {
    output = tools.brc(briefs.join('\n'));
  } catch (error) {
    return { why: error instanceof Error ? error.message : 'brc failed' };
  }
  const tree = tools.parse('brc.tsx', output);
  if (tree === null) return { why: 'the output is not a program' };
  const made = statements(kids(tree, 'body')).filter((node) => node.type !== 'ImportDeclaration');
  if (made.length !== components.length) return { why: 'the output has another number of functions' };
  const swaps: (readonly [Component, string])[] = [];
  for (const [i, component] of components.entries()) {
    const { name, fn } = component;
    const compiled = functionIn(made[i] ?? fn);
    if (compiled === null) return { why: `${name}: the output is not a function` };
    const fitted = fit(source, fn, compiled, stands);
    if (fitted.ok) swaps.push([component, apply(output, fitted.value, startOf(compiled), endOf(compiled))]);
    else if (!nothingToKeep(kid(fn, 'body') ?? fn)) return { why: `${name}: ${fitted.why}` };
  }
  return swaps.length === 0 ? { code: source } : proven(source, program, components, swaps, tools);
}

/** The text that is returned is the text that is proven: spliced, parsed again, and compared with the source from the start. */
function proven(source: string, program: Ast, components: readonly Component[], swaps: readonly (readonly [Component, string])[], tools: Tools): Attempt {
  const code = splice(source, program, swaps);
  const finished = tools.parse('finished.tsx', code);
  if (finished === null) return { why: 'the finished file does not parse' };
  const made = componentsOf(finished);
  if (made.length !== components.length) return { why: 'the finished file has another number of components' };
  const react = reactNames(program);
  const swapped = new Set(swaps.map(([component]) => component));
  for (const [i, component] of components.entries()) {
    if (!swapped.has(component)) continue;
    const proof = prove(component.fn, made[i]?.fn ?? component.fn, react);
    if (!proof.ok) return { why: `${component.name}: ${proof.why}` };
  }
  return { code };
}

export function compileReactFast(file: string, source: string, tools: Tools): Fast {
  const program = tools.parse(file, source);
  const components = program === null ? [] : componentsOf(program);
  if (program !== null && components.length === 0) return { code: source, by: 'none', why: null, components: 0 };
  const attempt: Attempt = program === null ? { why: 'the source does not parse' } : tryBrc(source, program, components, tools);
  if ('code' in attempt) return { code: attempt.code, by: 'brc', why: null, components: components.length };
  const failures: unknown[] = [];
  for (const { name, compile } of tools.fallbacks) {
    try {
      return { code: compile(file, source), by: name, why: attempt.why, components: components.length };
    } catch (error) {
      failures.push(error);
    }
  }
  throw new AggregateError(failures, `${file}: ${attempt.why}, and no other compiler could take it`);
}
