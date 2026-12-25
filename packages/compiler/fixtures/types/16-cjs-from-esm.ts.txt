// A CommonJS file may not take from an ES module that waits.
// @module: node16
// @moduleResolution: node16
// @target: es2022
// @filename: esm.mts
export const value = 1;
export default function run(): string { return 'x'; }
// @filename: cjs.cts
import esm = require('./esm.mjs');
import { value } from './esm.mjs';
const later = import('./esm.mjs').then((m) => m.default().toFixed());
export { esm, value, later };
// @filename: use.mts
// @expect: TS1471, TS1479, TS2339, TS2551
import cjs from './cjs.cjs';
cjs.later.then((x: number) => x);
cjs.nothing;
export {};
