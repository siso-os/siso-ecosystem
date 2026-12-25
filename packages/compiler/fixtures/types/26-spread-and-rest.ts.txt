// Rest parameters, spreads and labelled tuples.
// @expect: TS2322, TS2345, TS2555, TS2556
type Args = [name: string, size?: number, ...tags: boolean[]];
declare function make(...args: Args): void;
make('a');
make('a', 1, true, false);
make('a', 1, 'no');
make();
const some = ['a', 1];
make(...some);
const { a, ...rest } = { a: 1, b: 'x', c: true };
const r: { b: string; c: string } = rest;
export { a, r };
