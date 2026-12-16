// What the scanner reads out of each file, once. Gates consume these facts and never re-read or re-lex a file.

export type FileKind = 'source' | 'bundle' | 'sql' | 'markdown' | 'text';

/** One thing a gate may turn into a finding: which rule shape matched, where, and a short detail (never a secret). */
export interface Fact {
  readonly rule: string;
  readonly line: number;
  readonly detail: string;
}

export interface ImportRef {
  readonly spec: string;
  readonly line: number;
  readonly typeOnly: boolean;
  readonly kind: 'import' | 'export' | 'dynamic' | 'require';
}

export interface LinkRef {
  readonly target: string;
  readonly line: number;
}

export interface FileFacts {
  readonly path: string;
  readonly kind: FileKind;
  readonly bytes: number;
  readonly loc: number;
  readonly codeLoc: number;
  readonly isTest: boolean;
  readonly imports: readonly ImportRef[];
  readonly exports: readonly string[];
  readonly suppressions: readonly Fact[];
  readonly flakyCalls: readonly Fact[];
  readonly moneySuspects: readonly Fact[];
  readonly roleChecks: readonly Fact[];
  readonly secretsSuspects: readonly Fact[];
  /** Ambient clock, randomness, timers and process reads; filled only for files the spec calls pure. */
  readonly ambient: readonly Fact[];
  /** Retired-claim hits: rule is the claim id, one fact per matching line. */
  readonly claimHits: readonly Fact[];
  readonly links: readonly LinkRef[];
  /** Raw text, kept only for kinds the spec asks for (SQL, for the migrations gate). */
  readonly text?: string;
}

/** Everything the extractors need, as plain data so it can cross into a worker thread. */
export interface ScanSpec {
  /** Regex source: a test or fixture file. */
  readonly testPattern: string;
  /** Source files larger than this, or minified, are counted as bundles and not lexed. */
  readonly bundleBytes: number;
  /** Text files larger than this are listed but not read. */
  readonly maxTextBytes: number;
  readonly pureGlobs: readonly string[];
  readonly keepTextKinds: readonly FileKind[];
  readonly money: { readonly words: readonly string[]; readonly notAmountWords: readonly string[]; readonly exemptMarker: string };
  readonly roles: {
    readonly identifierWords: readonly string[];
    readonly names: readonly string[];
    readonly calls: readonly string[];
    readonly exemptMarker: string;
  };
  readonly flaky: { readonly fakeClockMarkers: readonly string[]; readonly sleepMinMs: number };
  readonly claims: readonly { readonly id: string; readonly wrong: string }[];
  readonly claimSkip: readonly string[];
  readonly secrets: {
    readonly allowMarker: string;
    readonly realCreators: { readonly salt: string; readonly hashes: readonly string[]; readonly allFiles?: boolean } | null;
  };
}

const SOURCE_EXT = /\.(?:[cm]?[jt]sx?)$/;
const TEXT_EXT = /\.(?:json|ya?ml|sh|bash|html|txt|toml|py|css|env\.example)$/;

export function kindOf(path: string): FileKind | null {
  if (SOURCE_EXT.test(path)) return 'source';
  if (path.endsWith('.sql')) return 'sql';
  if (path.endsWith('.md') || path.endsWith('.mdx')) return 'markdown';
  if (TEXT_EXT.test(path)) return 'text';
  return null;
}
