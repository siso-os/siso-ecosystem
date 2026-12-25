// A conditional type spreads over a union, and does not when it is wrapped.
// @expect: TS2322
type Boxed<T> = T extends string ? { s: T } : { n: T };
type Whole<T> = [T] extends [string] ? 'all' : 'some';
const a: Boxed<'x' | 1> = { s: 'x' };
const b: Boxed<'x' | 1> = { s: 1 };
const c: Whole<'x' | 1> = 'all';
const d: Whole<never> = 'some';
export { a, b, c, d };
