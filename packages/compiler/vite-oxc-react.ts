// Drop-in `oxc-transform-react` transform API, batch compiler, and Vite plugin.
// Fails closed when the native binding is missing or input TSX/JSX has syntax errors: never silently emits broken JS.
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { isRecord, parseJson } from '../contract/contract.api.ts';
import type { Compiler } from './brc-guard.ts';
import {
  buildNativeOptions,
  extractDiagnostics,
  formatDiagnostics,
  OXC_REACT_PACKAGE,
  OXC_REACT_PINNED_VERSION,
  OxcReactTransformError,
  shouldTransformId,
  sortBatchItems,
  stripQuery,
  validateNativeResult,
  type OxcBindingTransformFn,
  type OxcDiagnostic,
  type OxcReactBatchEntry,
  type OxcReactBatchItem,
  type OxcReactFilterOptions,
  type OxcReactLang,
  type OxcReactOutput,
  type OxcReactTransformOptions,
  type OxcSourceMap,
  type OxcSyntaxValidator,
} from './oxc-react.core.ts';

export interface OxcReactRuntimeOptions extends OxcReactTransformOptions {
  /** Project directory used to resolve `oxc-transform-react`. Defaults to `process.cwd()`. */
  readonly cwd?: string;
  /** Optional injected `transformSync` binding (for custom resolution or deterministic testing). */
  readonly transformSync?: OxcBindingTransformFn;
  /** When true, parses emitted JS with `oxc-parser` and fails closed if any syntax error appears. */
  readonly verifyOutput?: boolean;
  /** Optional custom syntax validator used when `verifyOutput` is true. */
  readonly validateSyntax?: OxcSyntaxValidator;
}

export interface ViteOxcReactOptions extends OxcReactRuntimeOptions, OxcReactFilterOptions {
  /** Eagerly verify the native binding in `buildStart()` so misconfigured apps fail at startup. Defaults to true. */
  readonly failFastOnStart?: boolean;
}

export interface ViteConfigLike {
  readonly command?: 'build' | 'serve';
  readonly mode?: string;
  readonly root?: string;
}

export interface ViteTransformResult {
  readonly code: string;
  readonly map: OxcSourceMap | null;
}

export interface ViteOxcReactPlugin {
  readonly name: 'siso:oxc-react';
  readonly enforce: 'pre';
  configResolved(config: ViteConfigLike): void;
  buildStart(): void;
  transform(code: string, id: string): ViteTransformResult | null;
}

function bindingMissingError(file: string, detail: string, cause?: unknown): OxcReactTransformError {
  const hint = `Install the pinned native binding with: npm install -D ${OXC_REACT_PACKAGE}@${OXC_REACT_PINNED_VERSION}`;
  const message = `${file}: ${OXC_REACT_PACKAGE} native binding is not available (${detail}). ${hint}. `
    + 'Refusing to fall back silently.';
  return new OxcReactTransformError('OXC_BINDING_MISSING', file, message, [], cause);
}

function loadBindingFrom(anchor: string): OxcBindingTransformFn {
  const req = createRequire(anchor);
  const loaded: unknown = req(OXC_REACT_PACKAGE);
  if (!isRecord(loaded) || typeof loaded['transformSync'] !== 'function') {
    throw new Error(`${OXC_REACT_PACKAGE} resolved from ${anchor} does not export transformSync()`);
  }
  const fn = loaded['transformSync'];
  return (filename, source, options) => Reflect.apply(fn, loaded, [filename, source, options]);
}

/**
 * Resolves `oxc-transform-react`'s native `transformSync` binding from `cwd` (or `process.cwd()`).
 * Fails closed with `OxcReactTransformError('OXC_BINDING_MISSING')` if the package or platform binary is missing.
 */
export function resolveOxcReactBinding(cwd?: string): OxcBindingTransformFn {
  const anchors = cwd === undefined
    ? [join(process.cwd(), 'package.json'), import.meta.url]
    : [join(resolve(cwd), 'package.json')];
  let lastError: unknown;
  for (const anchor of anchors) {
    try {
      return loadBindingFrom(anchor);
    } catch (error) {
      lastError = error;
    }
  }
  const detail = lastError instanceof Error ? lastError.message : String(lastError);
  throw bindingMissingError('<binding>', detail, lastError);
}

function resolveOxcParserSync(cwd?: string): (file: string, source: string, opts: Readonly<Record<string, unknown>>) => unknown {
  const anchors = cwd === undefined
    ? [join(process.cwd(), 'package.json'), import.meta.url]
    : [join(resolve(cwd), 'package.json'), import.meta.url];
  let lastError: unknown;
  for (const anchor of anchors) {
    try {
      const req = createRequire(anchor);
      let loaded: unknown;
      try {
        loaded = req('oxc-parser');
      } catch {
        const knipReq = createRequire(req.resolve('knip'));
        loaded = knipReq('oxc-parser');
      }
      if (isRecord(loaded) && typeof loaded['parseSync'] === 'function') {
        const fn = loaded['parseSync'];
        return (file, source, opts) => Reflect.apply(fn, loaded, [file, source, opts]);
      }
    } catch (error) {
      lastError = error;
    }
  }
  const detail = lastError instanceof Error ? lastError.message : String(lastError);
  throw new OxcReactTransformError(
    'OXC_BINDING_MISSING',
    '<parser>',
    `oxc-parser is not available for output verification (${detail})`,
    [],
    lastError,
  );
}

/** Creates a strict syntax validator backed by Rust `oxc-parser`. */
export function createOxcSyntaxValidator(cwd?: string): OxcSyntaxValidator {
  const parseSync = resolveOxcParserSync(cwd);
  return (filename: string, source: string, lang: OxcReactLang): readonly OxcDiagnostic[] => {
    const raw = parseSync(filename, source, { lang });
    if (!isRecord(raw) || !Array.isArray(raw['errors'])) {
      throw new OxcReactTransformError('OXC_INVALID_RESULT', filename, `${filename}: oxc-parser returned no errors array`);
    }
    return extractDiagnostics(raw['errors']);
  };
}

/**
 * Transforms a single `.tsx`/`.jsx` file with `oxc-transform-react`.
 * Preserves source maps and React automatic JSX runtime by default, and fails closed on missing bindings or errors.
 */
export function transformOxcReact(
  file: string,
  source: string,
  options?: OxcReactRuntimeOptions,
): OxcReactOutput {
  const cleanFile = stripQuery(file);
  let transformSync: OxcBindingTransformFn;
  if (options?.transformSync !== undefined) {
    transformSync = options.transformSync;
  } else {
    try {
      transformSync = resolveOxcReactBinding(options?.cwd);
    } catch (error) {
      if (error instanceof OxcReactTransformError && error.code === 'OXC_BINDING_MISSING') {
        throw bindingMissingError(cleanFile, error.cause instanceof Error ? error.cause.message : error.message, error.cause);
      }
      throw error;
    }
  }

  const nativeOptions = buildNativeOptions(cleanFile, options);
  const expectSourceMap = options?.sourcemap ?? true;
  let raw: unknown;
  try {
    raw = transformSync(cleanFile, source, nativeOptions);
  } catch (error) {
    if (error instanceof OxcReactTransformError) throw error;
    const message = error instanceof Error ? error.message : String(error);
    throw new OxcReactTransformError('OXC_TRANSFORM_ERROR', cleanFile, `${cleanFile}: ${message}`, [{ message }], error);
  }

  const output = validateNativeResult(cleanFile, raw, expectSourceMap, parseJson);
  if (options?.verifyOutput === true) {
    const validate = options.validateSyntax ?? createOxcSyntaxValidator(options.cwd);
    const emittedLang: OxcReactLang = options.jsx === 'preserve' ? 'jsx' : 'js';
    const emittedFile = cleanFile.replace(/\.[jt]sx?$/i, emittedLang === 'jsx' ? '.jsx' : '.js');
    const diagnostics = validate(emittedFile, output.code, emittedLang);
    if (diagnostics.length > 0) {
      throw new OxcReactTransformError(
        'OXC_INVALID_RESULT',
        cleanFile,
        `emitted JavaScript failed syntax verification for ${formatDiagnostics(cleanFile, diagnostics)}`,
        diagnostics,
      );
    }
  }
  return output;
}

/**
 * Transforms a batch of files deterministically (sorted by file path) using one resolved `oxc-transform-react` binding.
 * Fails closed if the binding is missing or if any file fails to compile.
 */
export function transformOxcReactBatch(
  items: readonly OxcReactBatchItem[],
  options?: OxcReactRuntimeOptions,
): readonly OxcReactBatchEntry[] {
  const transformSync = options?.transformSync ?? resolveOxcReactBinding(options?.cwd);
  const validateSyntax = options?.verifyOutput === true
    ? (options.validateSyntax ?? createOxcSyntaxValidator(options.cwd))
    : undefined;
  const shared: OxcReactRuntimeOptions = {
    ...options,
    transformSync,
    ...(validateSyntax === undefined ? {} : { validateSyntax }),
  };
  return sortBatchItems(items).map(({ file, source }): OxcReactBatchEntry => {
    const out = transformOxcReact(file, source, shared);
    return { file, code: out.code, map: out.map };
  });
}

/** Wraps `oxc-transform-react` as a `Compiler` compatible with `compileReactFast`'s fallback chain. */
export function oxcReactCompiler(options?: OxcReactRuntimeOptions): Compiler {
  let cached: OxcBindingTransformFn | null = options?.transformSync ?? null;
  return {
    name: OXC_REACT_PACKAGE,
    compile(file: string, source: string): string {
      cached ??= resolveOxcReactBinding(options?.cwd);
      return transformOxcReact(file, source, { ...options, transformSync: cached }).code;
    },
  };
}

/**
 * Zero-boilerplate Vite plugin backed by `oxc-transform-react` (Rust React Compiler + TS/JSX transform).
 * Runs `enforce: 'pre'`, defaults to automatic JSX runtime and v3 source maps, and fails closed on missing bindings.
 */
export function viteOxcReact(options?: ViteOxcReactOptions): ViteOxcReactPlugin {
  let resolvedCwd = options?.cwd;
  let resolvedDev = false;
  let cachedBinding: OxcBindingTransformFn | null = options?.transformSync ?? null;
  let cachedValidator: OxcSyntaxValidator | null = options?.validateSyntax ?? null;

  const ensureBinding = (file: string): OxcBindingTransformFn => {
    if (cachedBinding !== null) return cachedBinding;
    try {
      cachedBinding = resolveOxcReactBinding(resolvedCwd);
      return cachedBinding;
    } catch (error) {
      if (error instanceof OxcReactTransformError && error.code === 'OXC_BINDING_MISSING') {
        throw bindingMissingError(file, error.cause instanceof Error ? error.cause.message : error.message, error.cause);
      }
      throw error;
    }
  };

  return {
    name: 'siso:oxc-react',
    enforce: 'pre',
    configResolved(config: ViteConfigLike): void {
      if (options?.cwd === undefined && config.root !== undefined) resolvedCwd = config.root;
      resolvedDev = config.command === 'serve' || config.mode === 'development';
    },
    buildStart(): void {
      if (options?.failFastOnStart !== false) ensureBinding('<vite:buildStart>');
    },
    transform(code: string, id: string): ViteTransformResult | null {
      if (!shouldTransformId(id, options)) return null;
      const transformSync = ensureBinding(stripQuery(id));
      const jsx = options?.jsx === 'preserve'
        ? 'preserve'
        : { runtime: 'automatic' as const, development: resolvedDev, ...options?.jsx };
      if (options?.verifyOutput === true && cachedValidator === null) {
        cachedValidator = createOxcSyntaxValidator(resolvedCwd);
      }
      const out = transformOxcReact(id, code, {
        ...options,
        ...(resolvedCwd === undefined ? {} : { cwd: resolvedCwd }),
        transformSync,
        jsx,
        ...(cachedValidator === null ? {} : { validateSyntax: cachedValidator }),
      });
      return { code: out.code, map: out.map };
    },
  };
}
