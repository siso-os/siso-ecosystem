// The compilers being compared, loaded from bench/node_modules (`npm ci --prefix packages/compiler/bench`), which the rest of the repo never needs.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { isAst, type Ast } from '../ast.core.ts';
import type { Compiler } from '../brc-guard.ts';
import { OxcReactTransformError } from '../oxc-react.core.ts';
import { oxcReactCompiler } from '../vite-oxc-react.ts';

const need = createRequire(import.meta.url);
type Fn = (...args: readonly unknown[]) => unknown;

const isFn = (value: unknown): value is Fn => typeof value === 'function';
const isObject = (value: unknown): value is Readonly<Record<string, unknown>> => typeof value === 'object' && value !== null;

export function load(name: string): Readonly<Record<string, unknown>> {
  const found: unknown = need(name);
  if (isObject(found)) return found;
  if (isFn(found)) return { ...Object.fromEntries(Object.entries(found)), default: found };
  throw new Error(`${name} exports nothing`);
}
/** Forgets React, so the next `load` starts from one that is in the middle of nothing. */
export function forgetReact(): void {
  for (const path of Object.keys(need.cache)) if (/node_modules[\\/](?:react|react-dom|scheduler)[\\/]/.test(path)) Reflect.deleteProperty(need.cache, path);
}
export function call(module: string, name: string): Fn {
  const found = load(module)[name];
  if (!isFn(found)) throw new Error(`${module} has no ${name}()`);
  return found;
}

const codeOf = (name: string, result: unknown): string => {
  const code = isObject(result) ? result['code'] : null;
  const errors = isObject(result) ? result['errors'] : null;
  if (typeof code !== 'string') throw new Error(`${name} gave no code`);
  if (Array.isArray(errors) && errors.length > 0) throw new Error(`${name}: ${JSON.stringify(errors[0])}`);
  return code;
};

/** React's own compiler: the answer every other one is measured against. */
export function babel(): Compiler {
  const transform = call('@babel/core', 'transformSync');
  const plugin = load('babel-plugin-react-compiler')['default'];
  return {
    name: 'babel',
    compile: (file, source) => codeOf('babel', transform(source, {
      filename: file, babelrc: false, configFile: false, parserOpts: { plugins: ['jsx', 'typescript'] }, plugins: [[plugin, {}]],
    })),
  };
}

/** React's own fixtures are JSX in files called `.js`, which every bundler for React allows and oxc must be told. */
const languageOf = (file: string): Readonly<Record<string, string>> => (file.endsWith('.js') ? { lang: 'jsx' } : {});

/** The same compiler ported to Rust by its maintainers, inside oxc. */
export function oxc(): Compiler {
  const raw = call('oxc-transform-react', 'transformSync');
  const compiler = oxcReactCompiler({
    jsx: 'preserve',
    sourcemap: false,
    transformSync: (file, source, opts) => {
      const result = raw(file, source, { jsx: opts['jsx'], ...languageOf(file) });
      codeOf('oxc', result);
      return result;
    },
  });
  return {
    name: 'oxc',
    compile: (file, source) => {
      try { return compiler.compile(file, source); }
      catch (error) {
        if (error instanceof OxcReactTransformError && error.cause instanceof Error) throw error.cause;
        throw error;
      }
    },
  };
}

export function parser(): (file: string, source: string) => Ast | null {
  const parse = call('oxc-parser', 'parseSync');
  return (file, source) => {
    const result = parse(file, source, { preserveParens: false, rawTransfer: true, ...languageOf(file) });
    if (!isObject(result) || !Array.isArray(result['errors'])) throw new Error('oxc-parser gave no result');
    const { program } = result;
    return result['errors'].length === 0 && isAst(program) ? program : null;
  };
}

export function filesIn(dir: string, wanted: RegExp): readonly string[] {
  return readdirSync(dir).toSorted().flatMap((name) => {
    const path = join(dir, name);
    if (name === 'node_modules' || name.startsWith('.')) return [];
    return statSync(path).isDirectory() ? filesIn(path, wanted) : wanted.test(name) ? [path] : [];
  });
}
export const read = (path: string): string => readFileSync(path, 'utf8');
