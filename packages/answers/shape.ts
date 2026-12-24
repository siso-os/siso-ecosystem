// shape: what a parameter's type lets in, as data a generator can follow. A type it cannot make values of is refused by name.
import type ts from 'typescript';

export type Shape =
  | { readonly k: 'num' | 'str' | 'bool' | 'big' | 'json' | 'date' }
  | { readonly k: 'one'; readonly of: readonly (string | number | boolean | bigint | null | undefined)[] }
  | { readonly k: 'arr' | 'set'; of: Shape }
  | { readonly k: 'tup'; readonly of: Shape[] }
  | { readonly k: 'rec'; readonly of: { readonly name: string; readonly maybe: boolean; shape: Shape }[] }
  | { readonly k: 'dict'; of: Shape }
  | { readonly k: 'map'; key: Shape; of: Shape }
  | { readonly k: 'any1'; readonly of: Shape[] }
  | { readonly k: 'text'; readonly parts: readonly string[]; readonly of: Shape[] };

export class NoShape extends Error {}

export function shapeOf(t: typeof ts, checker: ts.TypeChecker, program: ts.Program, type: ts.Type, seen = new Map<ts.Type, Shape>()): Shape {
  const F = t.TypeFlags,
    go = (x: ts.Type): Shape => shapeOf(t, checker, program, x, seen);
  const had = seen.get(type);
  if (had) return had;
  if (type.flags & F.Any && type !== checker.getAnyType()) throw new NoShape('an input whose type is not to be found here');
  if (type.flags & (F.Any | F.Unknown)) return { k: 'json' };
  if (type.flags & F.TypeParameter) {
    const c = checker.getBaseConstraintOfType(type);
    return c && c !== type ? go(c) : { k: 'json' };
  }
  if (type.isStringLiteral() || type.isNumberLiteral()) return { k: 'one', of: [type.value] };
  if (type.flags & F.BigIntLiteral) {
    const v = (type as ts.BigIntLiteralType).value;
    return { k: 'one', of: [BigInt(v.base10Value) * (v.negative ? -1n : 1n)] };
  }
  if (type.flags & F.BooleanLiteral) return { k: 'one', of: [checker.typeToString(type) === 'true'] };
  if (type.flags & F.Null) return { k: 'one', of: [null] };
  if (type.flags & (F.Undefined | F.Void)) return { k: 'one', of: [undefined] };
  if (type.flags & F.TemplateLiteral) {
    const x = type as ts.TemplateLiteralType;
    return { k: 'text', parts: x.texts, of: x.types.map(go) };
  }
  if (type.flags & F.Never) throw new NoShape('a value of type never');
  if (type.flags & F.Boolean) return { k: 'bool' };
  if (type.isUnion()) {
    const one: (string | number | boolean | bigint | null | undefined)[] = [],
      more: Shape[] = [];
    let last: NoShape | undefined;
    for (const p of type.types) {
      try {
        const s = go(p);
        if (s.k === 'one') one.push(...s.of);
        else more.push(s);
      } catch (e) {
        if (!(e instanceof NoShape)) throw e;
        last = e;
      }
    }
    if (one.length === 2 && one.includes(true) && one.includes(false) && !more.length) return { k: 'bool' };
    if (!one.length && !more.length) throw last ?? new NoShape('a union of nothing');
    // An alternative that cannot be made leaves the others: the caller is told of it only when it is all there is.
    if (last && !type.types.some((p) => p.flags & (F.Undefined | F.Null))) throw last;
    if (one.length) more.unshift({ k: 'one', of: one });
    return more.length === 1 && more[0] ? more[0] : { k: 'any1', of: more };
  }
  if (type.flags & F.StringLike) return { k: 'str' };
  if (type.flags & F.NumberLike) return { k: 'num' };
  if (type.flags & F.BigIntLike) return { k: 'big' };
  if (type.isIntersection()) {
    const base = type.types.find((p) => p.flags & (F.StringLike | F.NumberLike | F.BigIntLike | F.BooleanLike));
    if (base) return go(base);
  } // a branded value
  if (!(type.flags & (F.Object | F.Intersection))) throw new NoShape(`the type ${checker.typeToString(type).slice(0, 60)}`);
  if (checker.isTupleType(type)) {
    const s: Shape = { k: 'tup', of: [] };
    seen.set(type, s);
    s.of.push(...checker.getTypeArguments(type as ts.TypeReference).map(go));
    return s;
  }
  if (checker.isArrayType(type)) {
    const s: Shape = { k: 'arr', of: { k: 'json' } };
    seen.set(type, s);
    s.of = go(checker.getTypeArguments(type as ts.TypeReference)[0] ?? checker.getAnyType());
    return s;
  }
  const decl = type.symbol?.declarations?.[0],
    name = type.symbol?.name ?? '';
  if (type.getCallSignatures().length || type.getConstructSignatures().length) throw new NoShape('a function as an input');
  if (decl?.getSourceFile().isDeclarationFile && !t.isTypeLiteralNode(decl) && !t.isMappedTypeNode(decl)) {
    const args = checker.getTypeArguments(type as ts.TypeReference);
    if (name === 'Date') return { k: 'date' };
    if ((name === 'Set' || name === 'ReadonlySet') && args[0]) {
      const s: Shape = { k: 'set', of: { k: 'json' } };
      seen.set(type, s);
      s.of = go(args[0]);
      return s;
    }
    if ((name === 'Map' || name === 'ReadonlyMap') && args[0] && args[1]) {
      const s: Shape = { k: 'map', key: { k: 'str' }, of: { k: 'json' } };
      seen.set(type, s);
      s.key = go(args[0]);
      s.of = go(args[1]);
      return s;
    }
    if (name === 'Iterable' && args[0]) {
      const s: Shape = { k: 'arr', of: { k: 'json' } };
      seen.set(type, s);
      s.of = go(args[0]);
      return s;
    }
    if (program.isSourceFileDefaultLibrary(decl.getSourceFile()) || /@types\/node\//.test(decl.getSourceFile().fileName))
      throw new NoShape(`an input of type ${name}`);
  }
  if (decl && t.isClassLike(decl)) throw new NoShape(`an input of class ${name}`);
  const props = checker.getPropertiesOfType(type),
    index = checker.getIndexInfosOfType(type)[0];
  if (props.length === 0 && index) {
    const s: Shape = { k: 'dict', of: { k: 'json' } };
    seen.set(type, s);
    s.of = go(index.type);
    return s;
  }
  if (props.length === 0) return { k: 'rec', of: [] };
  const s: Shape = { k: 'rec', of: [] };
  seen.set(type, s);
  for (const p of props) {
    const maybe = (p.flags & t.SymbolFlags.Optional) !== 0;
    try {
      s.of.push({ name: p.name, maybe, shape: go(checker.getTypeOfSymbol(p)) });
    } catch (e) {
      if (!maybe || !(e instanceof NoShape)) throw e;
    }
  }
  return s;
}

/** One shape both versions can be given: fields of either, words of either. Undefined when the two do not speak of the same thing. */
export function both(a: Shape, b: Shape, known = new Map<Shape, Map<Shape, Shape>>()): Shape | undefined {
  if (a === b) return b;
  const had = known.get(a)?.get(b);
  if (had) return had; // also a type that holds itself: its answer is being made further up
  const keep = <T extends Shape>(s: T): T => {
    let m = known.get(a);
    if (!m) known.set(a, (m = new Map()));
    m.set(b, s);
    return s;
  };
  const all = (x: readonly Shape[], y: readonly Shape[], into: Shape[]): boolean =>
    y.every((s, i) => {
      const l = x[i],
        m = l && both(l, s, known);
      if (m) into.push(m);
      return m !== undefined;
    });
  if (a.k === 'rec' && b.k === 'rec') {
    const out = keep<Extract<Shape, { k: 'rec' }>>({ k: 'rec', of: [] }),
      was = new Map(a.of.map((f) => [f.name, f])),
      names = new Set(b.of.map((f) => f.name));
    for (const f of b.of) {
      const g = was.get(f.name),
        s = g ? both(g.shape, f.shape, known) : f.shape;
      if (!s) return undefined;
      out.of.push({ name: f.name, maybe: f.maybe && (g?.maybe ?? true), shape: s });
    }
    for (const g of a.of) if (!names.has(g.name)) out.of.push(g);
    return out;
  }
  if (a.k === 'one' && b.k === 'one') return keep({ k: 'one', of: [...new Set([...b.of, ...a.of])] });
  if ((a.k === 'arr' && b.k === 'arr') || (a.k === 'set' && b.k === 'set') || (a.k === 'dict' && b.k === 'dict')) {
    const out = keep({ ...b }),
      s = both(a.of, b.of, known);
    if (!s) return undefined;
    out.of = s;
    return out;
  }
  if (a.k === 'map' && b.k === 'map') {
    const out = keep({ ...b }),
      key = both(a.key, b.key, known),
      of = both(a.of, b.of, known);
    if (!key || !of) return undefined;
    out.key = key;
    out.of = of;
    return out;
  }
  if ((a.k === 'tup' && b.k === 'tup') || (a.k === 'any1' && b.k === 'any1')) {
    if (a.of.length !== b.of.length) return undefined;
    const out = keep({ k: b.k, of: [] as Shape[] });
    return all(a.of, b.of, out.of) ? out : undefined;
  }
  if (a.k === b.k) return b;
  // One side allows more than the other: only what both allow is a fair question.
  if (a.k === 'json') return b;
  if (b.k === 'json') return a;
  if (a.k === 'any1' && b.k !== 'any1') return a.of.some((x) => x.k === b.k) ? b : undefined;
  if (b.k === 'any1' && a.k !== 'any1') return b.of.some((x) => x.k === a.k) ? a : undefined;
  if (a.k === 'one' && ((b.k === 'str' && a.of.every((x) => typeof x === 'string')) || (b.k === 'num' && a.of.every((x) => typeof x === 'number')))) return a;
  if (b.k === 'one' && ((a.k === 'str' && b.of.every((x) => typeof x === 'string')) || (a.k === 'num' && b.of.every((x) => typeof x === 'number')))) return b;
  return undefined;
}
