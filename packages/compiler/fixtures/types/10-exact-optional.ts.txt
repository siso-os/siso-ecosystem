// Under exactOptionalPropertyTypes undefined is not the same as absent.
// @exactOptionalPropertyTypes: true
// @noUncheckedIndexedAccess: true
// @expect: TS2322, TS2375, TS2412, TS2532
interface Options { size?: number; name: string }
const a: Options = { name: 'x', size: undefined };
const b: Options = { name: 'x' };
b.size = undefined;
const list: string[] = [];
const first: string = list[0];
list[0].length;
export { a, first };
