// Shared shapes for the 100-signal grader. A signal reads Facts (one pass over the repo) and returns an Outcome:
// a 0..1 score, what it measured, whether it applies to this repo, and the file:line hits behind the number.
export type LayerId = 1 | 2 | 3 | 4 | 5 | 6 | 7;
export type View = 'code' | 'noComments' | 'noStrings' | 'text';
export type FileKind = 'prod' | 'test' | 'fixture' | 'other';
/** How often a hit is a real problem. Only `high` checks may set a hard ceiling; lower ones ask the agent to verify first. */
export type Precision = 'high' | 'medium' | 'low';
/** `safe`: mechanical, apply blind. `review`: mechanical but read the diff. `manual`: needs a design decision. */
export type FixSafety = 'safe' | 'review' | 'manual';

/** Per-signal (or per-ceiling) remediation metadata for agent output. `why` may use {value} {count} {target}. */
export interface Advice {
  readonly precision: Precision;
  readonly fixSafety: FixSafety;
  readonly exactFix: string;
  readonly why: string;
  /** Edits needed to clear the whole signal when that is not one per hit (a config flag, a receipt). */
  readonly edits: number | null;
}

export interface Hit { readonly file: string; readonly line: number }

export interface Outcome {
  readonly score: number; readonly value: string; readonly applicable: boolean; readonly count: number; readonly hits: readonly Hit[]
}

export interface SourceFile {
  readonly rel: string; readonly base: string; readonly ext: string; readonly text: string; readonly code: string; readonly noComments: string
  readonly noStrings: string; readonly loc: number; readonly bytes: number; readonly kind: FileKind; readonly ts: boolean; readonly ui: boolean
}

export type ImportKind = 'static' | 'type' | 'reexport' | 'reexport-type' | 'dynamic' | 'url';

export interface ImportEdge {
  readonly from: string; readonly spec: string; readonly to: string | null; readonly line: number; readonly typeOnly: boolean
  readonly kind: ImportKind; readonly names: readonly string[]; readonly star: boolean
}

export interface Graph {
  readonly edges: readonly ImportEdge[]; readonly out: ReadonlyMap<string, readonly ImportEdge[]>; readonly inbound: ReadonlyMap<string, number>
  readonly entries: readonly string[]; readonly reached: ReadonlySet<string>; readonly cycles: readonly (readonly string[])[]
}

export interface FnInfo { readonly file: string; readonly line: number; readonly length: number; readonly depth: number; readonly complexity: number }

export interface Receipt { readonly rel: string; readonly name: string; readonly data: unknown }

export interface LockStatus {
  readonly locks: readonly string[]; readonly entries: number; readonly ok: number; readonly bad: readonly Hit[]
  readonly specsWithoutLock: readonly string[]
}

export interface GradeConfig {
  readonly exclude: readonly string[];
  readonly liveHosts: readonly string[];
  readonly sliceRoots: readonly string[];
  readonly sliceBudgetLoc: number;
  /** Basename globs a slice may be entered through (L3.03); default `index.ts`, `mod.ts`, `*.api.ts`. */
  readonly frontDoors: readonly string[];
}

export interface Facts {
  readonly root: string; readonly config: GradeConfig; readonly files: readonly SourceFile[]; readonly byRel: ReadonlyMap<string, SourceFile>
  readonly code: readonly SourceFile[]; readonly prod: readonly SourceFile[]; readonly tests: readonly SourceFile[]
  readonly ui: readonly SourceFile[]; readonly sql: readonly SourceFile[]; readonly prodLoc: number; readonly testLoc: number
  readonly refTimeSec: number; readonly receipts: () => readonly Receipt[]; readonly graph: () => Graph; readonly functions: () => readonly FnInfo[]
  readonly lock: () => LockStatus; readonly json: (rel: string) => unknown
}

export interface Signal {
  readonly id: string; readonly key: string; readonly layer: LayerId; readonly title: string; readonly target: string; readonly fix: string
  readonly run: (f: Facts) => Outcome; readonly advice?: Advice
}

export interface SignalResult extends Outcome {
  readonly id: string; readonly key: string; readonly layer: LayerId; readonly title: string; readonly target: string; readonly fix: string
  readonly gain: number; readonly precision: Precision
}

export type CapId = 'prod-stub' | 'skipped-test' | 'injection-or-secret' | 'specs-boundary' | 'lock-integrity';

export interface CapResult {
  readonly id: CapId;
  readonly ceiling: number;
  readonly reason: string;
  readonly count: number;
  readonly hits: readonly Hit[];
  readonly precision: Precision;
  /** False when precision is below `high`: the ceiling is reported but does not lower the score. */
  readonly binding: boolean;
}

export interface LayerResult {
  readonly layer: LayerId; readonly name: string; readonly score: number; readonly applicable: number; readonly total: number
}

export interface FixItem {
  readonly kind: 'cap' | 'signal'; readonly id: string; readonly title: string; readonly gain: number; readonly count: number; readonly fix: string
  readonly hits: readonly Hit[]
}

export interface GradeReport {
  readonly schema: string; readonly repo: string; readonly overall: number; readonly raw: number; readonly grade: string
  readonly layers: readonly LayerResult[]; readonly caps: readonly CapResult[]; readonly topFixes: readonly FixItem[]
  readonly signals: readonly SignalResult[]; readonly counts: Readonly<Record<string, number>>
}

export function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function clamp01(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return n < 0 ? 0 : n > 1 ? 1 : n;
}

export function round2(n: number): number {
  return Math.round(n * 100) / 100;
}
