// A constraint reached through two inferred parameters.
// @expect: TS2345, TS2322
function pluck<T, K extends keyof T>(from: T, key: K): T[K] { return from[key]; }
function pipe<A, B, C>(f: (a: A) => B, g: (b: B) => C): (a: A) => C { return (a) => g(f(a)); }
const user = { id: 1, name: 'a', tags: ['x'] };
const fine: string = pluck(user, 'name');
const bad: string = pluck(user, 'id');
const len = pipe((s: string) => s.length, (n: number) => n.toFixed(1));
const back: number = len('x');
pluck(user, 'missing');
export { fine, bad, back };
