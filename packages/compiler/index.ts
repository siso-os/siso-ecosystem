// Fast compilers that are not trusted, behind something that is: React's through brc, TypeScript's through a Rust port.
export { compileReactFast } from './brc-guard.ts';
export type { Compiler, Fast, Tools } from './brc-guard.ts';
export { loadBrc } from './brc-wasm.ts';
export { bloodyTsc, fastTypecheck } from './fast-typecheck.ts';
export type { Checked } from './fast-typecheck.ts';
