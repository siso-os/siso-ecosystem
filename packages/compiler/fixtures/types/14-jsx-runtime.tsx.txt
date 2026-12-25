// The automatic JSX runtime is looked up as a module.
// @jsx: react-jsx
// @jsxImportSource: tiny
// @module: esnext
// @moduleResolution: bundler
// @filename: node_modules/tiny/package.json
{ "name": "tiny", "version": "1.0.0", "exports": { "./jsx-runtime": { "types": "./jsx-runtime.d.ts" } } }
// @filename: node_modules/tiny/jsx-runtime.d.ts
export namespace JSX {
  type Element = { readonly made: true };
  interface IntrinsicElements { div: { id: string; children?: unknown } }
}
export function jsx(tag: unknown, props: unknown): JSX.Element;
export function jsxs(tag: unknown, props: unknown): JSX.Element;
export const Fragment: unique symbol;
// @filename: page.tsx
// @expect: TS2322, TS2741
const ok = <div id="a"><><div id="b" /></></div>;
const missing = <div />;
const wrong: string = <div id={'c'} />;
export { ok, missing, wrong };
