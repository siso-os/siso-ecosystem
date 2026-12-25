// A const type parameter keeps literals.
// @expect: TS2322
declare function literal<const T extends readonly unknown[]>(value: T): T;
declare function loose<T extends readonly unknown[]>(value: T): T;
const kept: readonly ['a', 1] = literal(['a', 1]);
const lost: readonly ['a', 1] = loose(['a', 1]);
const other: readonly ['b', 1] = literal(['a', 1]);
export { kept, lost, other };
