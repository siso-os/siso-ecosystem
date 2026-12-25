// Stand-ins for everything a real file imports, so that a component can be drawn without its app.
// A stand-in is a function with every property you ask for. The same path always gives the same stand-in, and its text says where it came from:
// if a compiler hands an old value to `cn(size, className)`, the text on the page is different.
type Made = ((...args: readonly unknown[]) => unknown) & object;

const known = new Map<string, Made>();

export function say(value: unknown, depth = 0): string {
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'function') return known.get(pathOf(value)) === value ? pathOf(value) : 'fn';
  if (typeof value !== 'object' || value === null) return String(value);
  if (depth > 3) return '..';
  if (Array.isArray(value)) return `[${value.map((item: unknown) => say(item, depth + 1)).join(',')}]`;
  if ('$$typeof' in value) return `<${say(Reflect.get(value, 'type'), depth + 1)} ${say(Reflect.get(value, 'props'), depth + 1)}>`;
  if (value instanceof Map || value instanceof Set) return `${value.constructor.name}${say([...value], depth + 1)}`;
  if (value instanceof Date) return `Date(${value.getTime()})`;
  if ('nodeType' in value) return 'node';
  // React counts its own work under that name, and the count is of everything drawn before.
  return `{${Object.entries(value).filter(([key]) => key !== 'recentlyCreatedOwnerStacks').map(([key, item]) => `${key}:${say(item, depth + 1)}`).join(',')}}`;
}

const pathOf = (value: object): string => {
  const path: unknown = Reflect.get(value, 'stubPath');
  return typeof path === 'string' ? path : '';
};

const isMade = (value: unknown): value is Made => typeof value === 'function';

/** What a property of a stand-in is. Anything a list or a text has must behave like one, or most components stop at their first line. */
function property(path: string, key: string): unknown {
  if (key === 'stubPath') return path;
  if (key === 'length' || key === 'size') return 2;
  if (key === 'then' || key === 'prototype' || key === '$$typeof' || key === 'toJSON' || key === 'nodeType' || key === 'current') return undefined;
  if (key === 'toString' || key === 'valueOf') return () => path;
  const items = [stub(`${path}[0]`), stub(`${path}[1]`)];
  const list: unknown = Reflect.get(Array.prototype, key);
  if (isMade(list) && key !== 'constructor') return list.bind(items);
  return stub(`${path}.${key}`);
}

export function stub(path: string): Made {
  const before = known.get(path);
  if (before !== undefined) return before;
  const made = new Proxy((): void => undefined, {
    get(_target, key) {
      if (key === Symbol.toPrimitive) return () => path;
      if (key === Symbol.iterator) return () => [stub(`${path}[0]`), stub(`${path}[1]`)][Symbol.iterator]();
      return typeof key === 'symbol' ? undefined : property(path, key);
    },
    has: () => true,
    apply(_target, _self, args: unknown[]) {
      const said = `${path}(${args.map((arg) => say(arg)).join(',')})`;
      return /(?:^|\.)use[A-Z]/.test(path) || said.length > 400 ? stub(`${path}()`) : said;
    },
  });
  known.set(path, made);
  return made;
}
