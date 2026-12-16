// Shared result shape for every gate in the pack. A gate is a pure function from facts to a report; the caller decides
// how facts are gathered (file system, a database port, a JSON file). `hard` findings fail the build, `soft` ones warn.

export type Severity = 'hard' | 'soft';

export interface Finding {
  readonly gate: string;
  readonly code: string;
  readonly severity: Severity;
  readonly subject: string;
  readonly message: string;
}

export interface GateReport {
  readonly gate: string;
  readonly ok: boolean;
  readonly findings: readonly Finding[];
  readonly stats: Readonly<Record<string, number>>;
}

export function finding(gate: string, code: string, severity: Severity, subject: string, message: string): Finding {
  return { gate, code, severity, subject, message };
}

/** A report is ok only when it carries zero hard findings. */
export function report(gate: string, findings: readonly Finding[], stats: Readonly<Record<string, number>>): GateReport {
  return { gate, ok: !findings.some((f) => f.severity === 'hard'), findings, stats };
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function stringField(value: Record<string, unknown>, key: string): string | undefined {
  const v = value[key];
  return typeof v === 'string' ? v : undefined;
}

/** One line per finding, stable order, for CLIs and CI logs. */
export function formatReport(r: GateReport): string {
  const head = `${r.ok ? 'PASS' : 'FAIL'} ${r.gate} (${r.findings.length} finding(s))`;
  const lines = [...r.findings]
    .toSorted((a, b) => a.subject.localeCompare(b.subject) || a.code.localeCompare(b.code))
    .map((f) => `  ${f.severity.toUpperCase()} ${f.code} ${f.subject}: ${f.message}`);
  return [head, ...lines].join('\n');
}
