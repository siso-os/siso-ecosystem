// Hard code with nothing wrong in it: a checker that says anything here is wrong.
// @target: es2022
// @expect: none
type Json = string | number | boolean | null | { readonly [key: string]: Json } | readonly Json[];
type Paths<T> = T extends object ? { [K in keyof T & string]: K | `${K}.${Paths<T[K]>}` }[keyof T & string] : never;
type At<T, P extends string> = P extends `${infer K}.${infer R}` ? (K extends keyof T ? At<T[K], R> : never) : P extends keyof T ? T[P] : never;
declare function at<T, P extends Paths<T>>(from: T, path: P): At<T, P>;
const tree = { a: { b: { c: 1 }, d: 'x' }, e: true };
const c: number = at(tree, 'a.b.c');
const d: string = at(tree, 'a.d');
const json: Json = { list: [1, 'a', { deep: null }] };
function isKey<T extends object>(of: T, key: PropertyKey): key is keyof T { return key in of; }
const key: string = 'a';
export const seen = isKey(tree, key) ? tree[key] : null;
export { c, d, json };
