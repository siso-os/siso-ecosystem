// The shapes every gate shares: one finding type with its Fix and See, one context built from one scan.
import type { ScanResult } from '../scan/index.ts';
import type { EngineConfig } from './config.ts';

/** `info` is advisory: shown, never counted against the Trust Tier. */
export type Severity = 'error' | 'warn' | 'info';
/** `rewrite` findings ask for code to move or change, and are skipped inside frozen files; `safety` ones never are. */
export type FindingKind = 'rewrite' | 'safety';

export interface Finding {
  readonly gate: string;
  readonly rule: string;
  readonly file: string;
  readonly line: number;
  readonly message: string;
  readonly fix: string;
  readonly see: string;
  readonly severity: Severity;
  readonly kind: FindingKind;
}

export interface GateContext {
  readonly fileLocal?: boolean;
  readonly root: string;
  readonly scan: ScanResult;
  readonly config: EngineConfig;
  /** Repo paths git tracks (present or not in a sparse checkout); null when not asked for or not a git repo. */
  readonly tracked: ReadonlySet<string> | null;
  /** Today, YYYY-MM-DD, given so a gate never reads the clock. */
  readonly today: string;
  /** Runs one gate on a fixture directory (teeth); null inside such a run, so it never recurses. */
  readonly runFixture: ((dir: string, gate: string) => Promise<readonly Finding[]>) | null;
}

export interface GateOutput {
  readonly findings: readonly Finding[];
  readonly metrics: Readonly<Record<string, number | string | null>>;
}

export interface Gate {
  readonly id: string;
  /** Path, relative to the engine root, of the file that explains the rule (the gate's own header). */
  readonly see: string;
  run(ctx: GateContext): GateOutput | Promise<GateOutput>;
}

/** Builds findings for one gate with its id and See filled in. */
export function finder(gate: string, see: string) {
  return (f: Omit<Finding, 'gate' | 'see' | 'severity' | 'kind'> & { severity?: Severity; kind?: FindingKind }): Finding => ({
    gate,
    see,
    severity: f.severity ?? 'error',
    kind: f.kind ?? 'rewrite',
    rule: f.rule,
    file: f.file,
    line: f.line,
    message: f.message,
    fix: f.fix,
  });
}
