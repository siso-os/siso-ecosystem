import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, matchesGlob, relative, resolve } from 'node:path';
import { isRecord, parseStrictJson, unknownKeys } from '../../contract/contract.api.ts';

export type Issue = { code: string; path: string; message: string };
export type Rule<T> = (value: unknown, path: string, errors: Issue[]) => value is T;
export type Output<R> = R extends Rule<infer T> ? T : never;
type Fields = Record<string, Rule<unknown>>;
type RequiredKeys<F extends Fields> = { [K in keyof F]: undefined extends Output<F[K]> ? never : K }[keyof F];
type Row<F extends Fields> = { [K in RequiredKeys<F>]: Output<F[K]> }
  & { [K in Exclude<keyof F, RequiredKeys<F>>]?: Exclude<Output<F[K]>, undefined> };

export function reject(errors: Issue[], path: string, message: string, code = 'invalid'): false {
  errors.push({ code, path, message });
  return false;
}

export function object<F extends Fields>(fields: F): Rule<Row<F>> {
  return (value, path, errors): value is Row<F> => {
    if (!isRecord(value)) return reject(errors, path, 'expected object');
    const count = errors.length;
    for (const key of unknownKeys(value, Object.keys(fields))) reject(errors, path + '.' + key, 'unknown field');
    for (const [key, rule] of Object.entries(fields)) rule(value[key], path + '.' + key, errors);
    return count === errors.length;
  };
}

export function optional<T>(rule: Rule<T>): Rule<T | undefined> {
  return (v, p, e): v is T | undefined => v === undefined || rule(v, p, e);
}

export function list<T>(rule: Rule<T>, min = 1): Rule<T[]> {
  return (v, p, e): v is T[] => {
    if (!Array.isArray(v) || v.length < min) return reject(e, p, `expected array with at least ${min} entries`);
    const count = e.length;
    for (let i = 0; i < v.length; i++) rule(v[i], `${p}[${i}]`, e);
    return count === e.length;
  };
}

export function choice<const T extends string>(...values: T[]): Rule<T> {
  return (v, p, e): v is T => values.some(x => x === v) || reject(e, p, 'expected ' + values.join(' | '));
}

export function stringWhere(test: (s: string) => boolean, expected: string): Rule<string> {
  return (v, p, e): v is string => (typeof v === 'string' && test(v)) || reject(e, p, 'expected ' + expected);
}

export const text = stringWhere(s => s.trim().length > 0, 'nonblank text');
export function integer(min: number, max = Number.MAX_SAFE_INTEGER): Rule<number> {
  return (v, p, e): v is number => (typeof v === 'number' && Number.isSafeInteger(v) && min <= v && v <= max)
    || reject(e, p, `expected integer ${min}..${max}`);
}

export function json(textInput: string): unknown {
  const parsed = parseStrictJson(textInput);
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.value;
}

export const read = (file: string) => readFileSync(file, 'utf8');

export function capture<T>(errors: Issue[], path: string, run: () => T): T | undefined {
  try {
    return run();
  } catch (error) {
    reject(errors, path, error instanceof Error ? error.message : 'read failed', 'input');
    return undefined;
  }
}

// Stable traversal with explicit errors. Never follow directory symlinks.
export function walk(root: string, directories = false, depth = Infinity): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (!directories && entry.isFile()) files.push(path);
    if (!entry.isDirectory() || ['.git', 'node_modules', '.out'].includes(entry.name)) continue;
    if (directories) files.push(path);
    if (depth > 1) {
      for (const child of walk(path, directories, depth - 1)) files.push(child);
    }
  }
  return files.toSorted();
}

export function globRoot(absolute: string) {
  const wildcard = absolute.search(/[*?{[]/);
  return wildcard < 0 ? undefined : dirname(absolute.slice(0, wildcard + 1));
}

export function expand(base: string, pattern: string, directories = false): string[] {
  const absolute = resolve(base, pattern);
  const root = globRoot(absolute);
  if (!root) {
    const stat = statSync(absolute);
    if (directories ? stat.isDirectory() : stat.isFile()) return [absolute];
    throw new Error('unexpected input type for ' + pattern);
  }
  const glob = relative(root, absolute);
  const depth = glob.includes('**') ? Infinity : glob.split('/').length;
  const paths = walk(root, directories, depth).filter(path => matchesGlob(relative(root, path), glob));
  if (!paths.length) throw new Error('no matches for ' + pattern);
  return paths;
}
