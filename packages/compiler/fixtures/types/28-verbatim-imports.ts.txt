// verbatimModuleSyntax and isolatedModules: a type is not a value.
// @verbatimModuleSyntax: true
// @isolatedModules: true
// @module: esnext
// @moduleResolution: bundler
// @filename: kinds.ts
export interface Kind { id: string }
export class Real { x = 1; }
// @filename: main.ts
// @expect: TS1484, TS1361, TS1205
import { Kind, Real } from './kinds';
import type { Real as OnlyType } from './kinds';
export { Kind } from './kinds';
const k: Kind = { id: 'a' };
new Real();
new OnlyType();
export { k };
