// JavaScript checked through its comments.
// @allowJs: true
// @checkJs: true
// @filename: lib.js
/** @template T @param {T[]} items @param {(item: T) => boolean} keep @returns {T | undefined} */
export function find(items, keep) { return items.find(keep); }
/** @typedef {{ id: number, name?: string }} Row */
/** @type {Row} */
export const row = { id: 'x' };
// @filename: main.ts
// @expect: TS2322, TS2532
import { find, row } from './lib.js';
find([1, 2], (n) => n > 1).toFixed();
const s: string = row.id;
export { s };
