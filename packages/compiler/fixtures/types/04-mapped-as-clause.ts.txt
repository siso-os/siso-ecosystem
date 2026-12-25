// Keys renamed and removed inside a mapped type.
// @expect: TS2339, TS2322
type Getters<T> = { [K in keyof T as T[K] extends () => unknown ? never : `get${Capitalize<string & K>}`]: () => T[K] };
declare const g: Getters<{ name: string; age: number; run(): void }>;
const n: string = g.getName();
const m: string = g.getAge();
g.getRun();
export { n, m };
