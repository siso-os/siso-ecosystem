// One shape for every comms-gate finding across mail auth, receipt reconciliation, and human send-wall checks.
export type Severity = 'error' | 'warn';

export interface Finding {
  readonly rule: string;
  readonly at: string;
  readonly severity: Severity;
  readonly message: string;
  readonly fix: string;
}

export const finding = (
  rule: string,
  at: string,
  message: string,
  fix: string,
  severity: Severity = 'error',
): Finding => ({ rule, at, severity, message, fix });
