// Pure option normalization, module filtering, fail-closed result validation and deterministic batch ordering for `oxc-transform-react`.
import { isRecord } from '../contract/contract.api.ts';

export const OXC_REACT_PACKAGE = 'oxc-transform-react';
export const OXC_REACT_PINNED_VERSION = '0.164.0';

export type OxcReactLang = 'js' | 'jsx' | 'ts' | 'tsx';
export type OxcReactSourceType = 'script' | 'module' | 'commonjs' | 'unambiguous';
export type OxcReactErrorCode =
  | 'OXC_BINDING_MISSING'
  | 'OXC_SYNTAX_ERROR'
  | 'OXC_TRANSFORM_ERROR'
  | 'OXC_INVALID_RESULT';

export interface OxcReactJsxOptions {
  readonly runtime?: 'automatic' | 'classic';
  readonly development?: boolean;
  readonly importSource?: string;
  readonly refresh?: boolean;
}

export interface OxcReactCompilerOptions {
  readonly target?: '17' | '18' | '19';
}

export interface OxcReactTransformOptions {
  readonly lang?: OxcReactLang;
  readonly sourceType?: OxcReactSourceType;
  /** Generate a v3 source map. Defaults to true. */
  readonly sourcemap?: boolean;
  /** JSX compilation mode or options. Defaults to automatic runtime. */
  readonly jsx?: 'preserve' | OxcReactJsxOptions;
  /** React Compiler pass inside `oxc-transform-react`. Defaults to true. */
  readonly reactCompiler?: boolean | OxcReactCompilerOptions;
}

export interface OxcSourceMap {
  readonly version: 3;
  readonly file?: string;
  readonly sourceRoot?: string;
  readonly sources: readonly string[];
  readonly sourcesContent?: readonly (string | null)[];
  readonly names: readonly string[];
  readonly mappings: string;
}

export interface OxcDiagnostic {
  readonly message: string;
  readonly severity?: string;
  readonly codeframe?: string;
}

export interface OxcReactOutput {
  readonly code: string;
  readonly map: OxcSourceMap | null;
}

export type OxcBindingTransformFn = (
  filename: string,
  source: string,
  options: Readonly<Record<string, unknown>>,
) => unknown;

export type OxcSyntaxValidator = (
  filename: string,
  source: string,
  lang: OxcReactLang,
) => readonly OxcDiagnostic[];

export interface OxcReactFilterOptions {
  /** Pattern matching files to transform (after stripping Vite query suffixes). Defaults to `.tsx` and `.jsx`. */
  readonly include?: RegExp;
  /** Pattern matching files to skip. Defaults to `node_modules`. */
  readonly exclude?: RegExp;
}

export interface OxcReactBatchItem {
  readonly file: string;
  readonly source: string;
}

export interface OxcReactBatchEntry {
  readonly file: string;
  readonly code: string;
  readonly map: OxcSourceMap | null;
}

const DEFAULT_INCLUDE = /\.[jt]sx$/;
const DEFAULT_EXCLUDE = /(?:^|[\\/])node_modules(?:[\\/]|$)/;

/** Typed fail-closed error thrown when the native binding is missing, syntax is broken, or output is malformed. */
export class OxcReactTransformError extends Error {
  readonly code: OxcReactErrorCode;
  readonly file: string;
  readonly diagnostics: readonly OxcDiagnostic[];

  constructor(
    code: OxcReactErrorCode,
    file: string,
    message: string,
    diagnostics: readonly OxcDiagnostic[] = [],
    cause?: unknown,
  ) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'OxcReactTransformError';
    this.code = code;
    this.file = file;
    this.diagnostics = diagnostics;
  }
}

/** Removes Vite query (`?import`, `?t=...`) and hash (`#...`) suffixes from a module id. */
export function stripQuery(id: string): string {
  const query = id.indexOf('?');
  const hash = id.indexOf('#');
  const cut = query === -1 ? hash : hash === -1 ? query : Math.min(query, hash);
  return cut === -1 ? id : id.slice(0, cut);
}

/** Whether a Vite module id should be transformed by `oxc-transform-react`. */
export function shouldTransformId(id: string, filter?: OxcReactFilterOptions): boolean {
  if (id === '' || id.startsWith('\0')) return false;
  const clean = stripQuery(id);
  const exclude = filter?.exclude ?? DEFAULT_EXCLUDE;
  if (exclude.test(clean)) return false;
  const include = filter?.include ?? DEFAULT_INCLUDE;
  return include.test(clean);
}

/** Infers the Oxc language dialect from a filename (ignoring Vite query suffixes). */
export function inferLang(filename: string, explicit?: OxcReactLang): OxcReactLang {
  if (explicit !== undefined) return explicit;
  const lower = stripQuery(filename).toLowerCase();
  if (lower.endsWith('.tsx')) return 'tsx';
  if (lower.endsWith('.jsx')) return 'jsx';
  if (lower.endsWith('.ts') || lower.endsWith('.mts') || lower.endsWith('.cts')) return 'ts';
  if (lower.endsWith('.js') || lower.endsWith('.mjs') || lower.endsWith('.cjs')) return 'jsx';
  return 'tsx';
}

/** Builds deterministic native options for `oxc-transform-react`'s `transformSync`. */
export function buildNativeOptions(
  filename: string,
  options?: OxcReactTransformOptions,
): Readonly<Record<string, unknown>> {
  const jsxInput = options?.jsx;
  const jsx: unknown = jsxInput === 'preserve'
    ? 'preserve'
    : compactRecord({
      runtime: jsxInput?.runtime ?? 'automatic',
      development: jsxInput?.development ?? false,
      importSource: jsxInput?.importSource,
      refresh: jsxInput?.refresh,
    });
  return compactRecord({
    lang: inferLang(filename, options?.lang),
    sourceType: options?.sourceType,
    sourcemap: options?.sourcemap ?? true,
    jsx,
    reactCompiler: options?.reactCompiler ?? true,
  });
}

function compactRecord(entries: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(entries)) {
    if (value !== undefined) out[key] = value;
  }
  return out;
}

/** Extracts structured diagnostics from an `errors` list returned by Oxc. */
export function extractDiagnostics(rawErrors: unknown): readonly OxcDiagnostic[] {
  if (!Array.isArray(rawErrors)) return [];
  return rawErrors.map((entry: unknown): OxcDiagnostic => {
    if (typeof entry === 'string') return { message: entry };
    if (!isRecord(entry)) return { message: String(entry) };
    const message = typeof entry['message'] === 'string' && entry['message'] !== ''
      ? entry['message']
      : 'unknown oxc diagnostic';
    const severity = typeof entry['severity'] === 'string' ? entry['severity'] : undefined;
    const codeframe = typeof entry['codeframe'] === 'string' && entry['codeframe'] !== ''
      ? entry['codeframe']
      : undefined;
    return {
      message,
      ...(severity === undefined ? {} : { severity }),
      ...(codeframe === undefined ? {} : { codeframe }),
    };
  });
}

/** Formats diagnostics into a concise, actionable multi-line message. */
export function formatDiagnostics(file: string, diagnostics: readonly OxcDiagnostic[]): string {
  if (diagnostics.length === 0) return `${file}: oxc-transform-react failed without diagnostic details`;
  const lines = diagnostics.map((diag) => {
    const head = diag.severity === undefined ? diag.message : `[${diag.severity}] ${diag.message}`;
    return diag.codeframe === undefined ? head : `${head}\n${diag.codeframe}`;
  });
  return `${file}: ${lines.join('\n')}`;
}

const isStringArray = (value: unknown): value is readonly string[] =>
  Array.isArray(value) && value.every((item: unknown) => typeof item === 'string');

const isSourcesContent = (value: unknown): value is readonly (string | null)[] =>
  Array.isArray(value) && value.every((item: unknown) => typeof item === 'string' || item === null);

/** Strictly validates a v3 source map returned by the native compiler. Fails closed on missing/malformed maps. */
function validateSourceMap(
  raw: unknown,
  file: string,
  parseJsonFn: (text: string) => unknown,
): OxcSourceMap {
  let candidate: unknown = raw;
  if (typeof raw === 'string') {
    try {
      candidate = parseJsonFn(raw);
    } catch (error) {
      throw new OxcReactTransformError(
        'OXC_INVALID_RESULT',
        file,
        `${file}: oxc-transform-react returned an unparseable source map`,
        [],
        error,
      );
    }
  }
  if (!isRecord(candidate)) {
    throw new OxcReactTransformError(
      'OXC_INVALID_RESULT',
      file,
      `${file}: sourcemap was requested but oxc-transform-react returned no source map`,
    );
  }
  if (candidate['version'] !== 3) {
    throw new OxcReactTransformError(
      'OXC_INVALID_RESULT',
      file,
      `${file}: oxc-transform-react returned a source map with unsupported version`,
    );
  }
  if (!isStringArray(candidate['sources']) || typeof candidate['mappings'] !== 'string') {
    throw new OxcReactTransformError(
      'OXC_INVALID_RESULT',
      file,
      `${file}: oxc-transform-react returned a malformed v3 source map (missing sources or mappings)`,
    );
  }
  const namesRaw = candidate['names'];
  const names = namesRaw === undefined ? [] : isStringArray(namesRaw) ? namesRaw : null;
  if (names === null) {
    throw new OxcReactTransformError(
      'OXC_INVALID_RESULT',
      file,
      `${file}: oxc-transform-react returned a malformed v3 source map (invalid names)`,
    );
  }
  const mapFile = typeof candidate['file'] === 'string' ? candidate['file'] : undefined;
  const sourceRoot = typeof candidate['sourceRoot'] === 'string' ? candidate['sourceRoot'] : undefined;
  const sourcesContent = isSourcesContent(candidate['sourcesContent']) ? candidate['sourcesContent'] : undefined;
  return {
    version: 3,
    sources: candidate['sources'],
    names,
    mappings: candidate['mappings'],
    ...(mapFile === undefined ? {} : { file: mapFile }),
    ...(sourceRoot === undefined ? {} : { sourceRoot }),
    ...(sourcesContent === undefined ? {} : { sourcesContent }),
  };
}

/** Fail-closed validation of `transformSync` output: rejects errors, fatal flags, missing code, and broken maps. */
export function validateNativeResult(
  file: string,
  raw: unknown,
  expectSourceMap: boolean,
  parseJsonFn: (text: string) => unknown,
): OxcReactOutput {
  if (!isRecord(raw)) {
    throw new OxcReactTransformError(
      'OXC_INVALID_RESULT',
      file,
      `${file}: oxc-transform-react returned a non-object transform result`,
    );
  }
  const diagnostics = extractDiagnostics(raw['errors']);
  if (diagnostics.length > 0) {
    throw new OxcReactTransformError('OXC_SYNTAX_ERROR', file, formatDiagnostics(file, diagnostics), diagnostics);
  }
  if (raw['fatal'] === true) {
    throw new OxcReactTransformError(
      'OXC_TRANSFORM_ERROR',
      file,
      `${file}: oxc-transform-react reported a fatal transform failure`,
    );
  }
  if (typeof raw['code'] !== 'string') {
    throw new OxcReactTransformError(
      'OXC_INVALID_RESULT',
      file,
      `${file}: oxc-transform-react returned no compiled code`,
    );
  }
  const rawMap = raw['map'];
  const map = expectSourceMap
    ? validateSourceMap(rawMap, file, parseJsonFn)
    : rawMap === undefined || rawMap === null
      ? null
      : validateSourceMap(rawMap, file, parseJsonFn);
  return { code: raw['code'], map };
}

/** Deterministic locale-independent ordering of batch transform inputs by file path. */
export function sortBatchItems(items: readonly OxcReactBatchItem[]): readonly OxcReactBatchItem[] {
  return items.toSorted((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
}
