// Ambient modules, wildcards and a clash of versions.
// @filename: env.d.ts
declare module '*.svg' { const url: string; export default url; }
declare module 'old-lib' { export function make(size: number): { size: number }; export = make; }
declare module 'plain';
declare const VERSION: `${number}.${number}`;
// @filename: main.ts
// @expect: TS2307, TS2309, TS2322
import logo from './logo.svg';
import { anything } from 'plain';
import nothing from './logo.png';
const size: number = logo;
const v: '1.x' = VERSION;
anything.at.all();
export { size, v, nothing };
