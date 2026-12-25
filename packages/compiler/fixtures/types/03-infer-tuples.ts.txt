// Recursive infer over tuples, with a wrong length.
// @expect: TS2322
type Reverse<T extends readonly unknown[]> = T extends readonly [infer H, ...infer R] ? [...Reverse<R>, H] : [];
type Last<T extends readonly unknown[]> = T extends readonly [...unknown[], infer L] ? L : never;
const r: Reverse<[1, 'two', true]> = [true, 'two', 1];
const wrong: Reverse<[1, 'two', true]> = [true, 'two'];
const last: Last<[1, 2, 3]> = 2;
export { r, wrong, last };
