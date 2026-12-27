// Fast compilers that are not trusted, behind something that is: React's through brc, TypeScript's through a Rust port,
// and a fail-closed drop-in `oxc-transform-react` transform API & Vite plugin.
export { compileReactFast } from './brc-guard.ts';
export type { Compiler, Fast, Tools } from './brc-guard.ts';
export { loadBrc } from './brc-wasm.ts';
export { bloodyTsc, fastTypecheck } from './fast-typecheck.ts';
export type { Checked } from './fast-typecheck.ts';
export {
  buildNativeOptions,
  inferLang,
  OXC_REACT_PACKAGE,
  OXC_REACT_PINNED_VERSION,
  OxcReactTransformError,
  shouldTransformId,
  stripQuery,
} from './oxc-react.core.ts';
export type {
  OxcBindingTransformFn,
  OxcDiagnostic,
  OxcReactBatchEntry,
  OxcReactBatchItem,
  OxcReactCompilerOptions,
  OxcReactErrorCode,
  OxcReactFilterOptions,
  OxcReactJsxOptions,
  OxcReactLang,
  OxcReactOutput,
  OxcReactSourceType,
  OxcReactTransformOptions,
  OxcSourceMap,
  OxcSyntaxValidator,
} from './oxc-react.core.ts';
export {
  createOxcSyntaxValidator,
  oxcReactCompiler,
  resolveOxcReactBinding,
  transformOxcReact,
  transformOxcReactBatch,
  viteOxcReact,
} from './vite-oxc-react.ts';
export type {
  OxcReactRuntimeOptions,
  ViteConfigLike,
  ViteOxcReactOptions,
  ViteOxcReactPlugin,
  ViteTransformResult,
} from './vite-oxc-react.ts';
