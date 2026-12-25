// NodeNext: an exports map, a deep import it forbids, and a missing extension.
// @module: nodenext
// @moduleResolution: nodenext
// @target: es2022
// @filename: package.json
{ "name": "here", "type": "module" }
// @filename: node_modules/kit/package.json
{ "name": "kit", "version": "1.0.0", "type": "module", "exports": { ".": "./index.js", "./sub": { "import": "./sub.js" }, "./old": { "require": "./old.cjs" } } }
// @filename: node_modules/kit/index.d.ts
export const one: number;
// @filename: node_modules/kit/sub.d.ts
export const two: string;
// @filename: node_modules/kit/hidden.d.ts
export const three: boolean;
// @filename: local.ts
export const four = 4;
// @filename: main.ts
// @expect: TS2307, TS2835, TS2322
import { one } from 'kit';
import { two } from 'kit/sub';
import { three } from 'kit/hidden.js';
import { old } from 'kit/old';
import { four } from './local';
import { four as again } from './local.js';
const s: string = one;
const n: number = two;
export { s, n, three, old, four, again };
