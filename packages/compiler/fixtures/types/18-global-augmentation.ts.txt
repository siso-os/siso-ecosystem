// A module widens a global and another interface.
// @lib: es2022,dom
// @filename: grow.ts
declare global {
  interface Array<T> { second(): T | undefined }
  interface Window { readonly app: { readonly name: string } }
}
export interface Plugin { name: string }
// @filename: more.ts
import type { Plugin } from './grow';
declare module './grow' { interface Plugin { version: number } }
export const p: Plugin = { name: 'a' };
// @filename: main.ts
// @expect: TS2741, TS2322, TS2540, TS2532
import './grow';
const n: number = ['a'].second();
window.app.name = 'x';
[1].second().toFixed();
export { n };
