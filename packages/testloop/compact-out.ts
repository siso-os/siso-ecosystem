// Agent-compact output mode (`--compact` / `SISO_COMPACT=1`) for siso-test and siso-check.
// Green runs collapse to 1 line (<= 25 tokens) to protect agent KV caches; red runs keep full error signal + exact rerun command.
import type { FileReport, SuiteResult } from './suite.ts';
export interface CheckStepLike {
  readonly name: string; readonly ok: boolean; readonly ms: number;
  readonly cached?: boolean; readonly exit?: number | null; readonly tail?: string;
}
const MAX_TEST_ERROR_LINES = 12, MAX_CHECK_ACTION_LINES = 10, MAX_LINE_CHARS = 120, MAX_FAILURE_DETAIL_BYTES = 340;
const DIVIDER_RE = /^[-=_*~\u2500-\u257f\s]+$/, NOISE_STACK_RE = /^\s*at\s+(?:node:|.*node:internal\/)/;
function stripAnsi(raw: string): string {
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    if (raw.charCodeAt(i) === 0x1b && raw[i + 1] === '[') {
      i += 2;
      while (i < raw.length && !/[A-Za-z]/.test(raw[i] ?? '')) i += 1;
      continue;
    }
    out += raw[i] ?? '';
  }
  return out;
}
export const estimateCompactTokens = (text: string): number => Math.ceil(Buffer.byteLength(text, 'utf8') / 4);
export const isCompactMode = (flag: boolean | undefined, env: NodeJS.ProcessEnv = process.env): boolean =>
  flag === true || env['SISO_COMPACT'] === '1' || env['SISO_COMPACT'] === 'true';
const cleanLine = (raw: string, maxChars = MAX_LINE_CHARS): string => {
  const plain = stripAnsi(raw).replace(/\r/g, '').trimEnd();
  return plain.length > maxChars ? `${plain.slice(0, maxChars - 3)}...` : plain;
};
const formatDuration = (ms: number): string => { const s = Math.max(0, ms); return s >= 1000 ? `${(s / 1000).toFixed(1)}s` : `${Math.round(s)}ms`; };
function extractTestFailureLines(f: FileReport): string[] {
  const rawLines = f.errors.flatMap((e) => e.split('\n')).map((l) => cleanLine(l)).filter((l) => l.trim() !== '' && !DIVIDER_RE.test(l));
  const primary = rawLines.filter((l) => !NOISE_STACK_RE.test(l));
  const ordered = primary.length > 0 ? primary : rawLines;
  if (ordered.length === 0) return [`  x ${cleanLine(f.reason || 'failed (no error detail)')}`];
  const out: string[] = [];
  let bytes = 0;
  for (const line of ordered) {
    if (out.length >= MAX_TEST_ERROR_LINES) break;
    const formatted = `  x ${line.trimStart()}`;
    const lineBytes = Buffer.byteLength(formatted, 'utf8') + 1;
    if (out.length > 0 && bytes + lineBytes > MAX_FAILURE_DETAIL_BYTES) break;
    out.push(formatted);
    bytes += lineBytes;
  }
  return out;
}
/** Format a siso-test SuiteResult in agent-compact mode (1 line <= 25 tokens when green; <= 150 tokens/failure when red). */
export function formatCompactTestResult(result: SuiteResult, processMs?: number): string {
  const c = result.counts, selected = Math.max(0, c.files - c.unaffected), passed = c.cached + c.pass;
  const skipped = result.files.reduce((n, f) => n + (f.counts?.skip ?? 0) + (f.counts?.todo ?? 0), 0);
  const ms = Math.round(processMs ?? result.wallMs);
  if (result.ok) {
    const extra = c.unaffected > 0 ? `, ${c.unaffected} unaf` : '';
    return `PASS ${passed}/${selected} files (0 fail, ${skipped} skip) ${ms}ms [${c.cached} cached, ${c.ran} ran${extra}]\n`;
  }
  const failed = result.files.filter((f) => f.status === 'fail'), lines: string[] = [];
  for (const f of failed) lines.push(`FAIL ${f.file} (${Math.round(f.ms)}ms)`, ...extractTestFailureLines(f));
  const rerun = failed.length > 0 ? `TZ=UTC node --test ${failed.map((f) => f.file).join(' ')}` : 'TZ=UTC node bin/siso-test.ts --mode=cold';
  lines.push(`rerun: ${rerun}`);
  return `${lines.join('\n')}\n`;
}
function actionableTailLines(tail: string | undefined): string[] {
  if (!tail) return ['  (no output captured)'];
  const picked = tail.split('\n').map((l) => cleanLine(l, 140)).filter((l) => l.trim() !== '' && !DIVIDER_RE.test(l)).slice(0, MAX_CHECK_ACTION_LINES);
  return picked.length > 0 ? picked.map((l) => `  ${l}`) : ['  (no output captured)'];
}
/** Format siso-check step results in agent-compact mode (1 line <= 25 tokens when green; failing steps + 10 lines + --only rerun when red). */
export function formatCompactCheckResult(steps: readonly CheckStepLike[], wallMs?: number): string {
  const dur = formatDuration(wallMs ?? steps.reduce((sum, s) => sum + s.ms, 0));
  const failed = steps.filter((s) => !s.ok);
  if (failed.length === 0) return `VERIFY PASS ${steps.length}/${steps.length} steps ${dur}\n`;
  const lines: string[] = [`VERIFY FAIL ${failed.length}/${steps.length} steps ${dur}`];
  for (const s of failed) {
    const ex = s.exit === undefined || s.exit === null ? 'err' : String(s.exit);
    lines.push(`FAIL ${s.name} (exit ${ex}, ${Math.round(s.ms)}ms)`, ...actionableTailLines(s.tail));
  }
  lines.push(`rerun: TZ=UTC node bin/siso-check.ts --only ${failed.map((s) => s.name).join(',')}`);
  return `${lines.join('\n')}\n`;
}

export const CI_TELEMETRY_SCHEMA = 'siso.ci-telemetry/1';

export interface CiTelemetry {
  readonly schema: typeof CI_TELEMETRY_SCHEMA;
  readonly ok: boolean;
  readonly wallMs: number;
  readonly passed: number;
  readonly failed: number;
  readonly cached: number;
  readonly ran: number;
  readonly tokens: number;
}

export function telemetryFromSuite(result: SuiteResult, processMs?: number): CiTelemetry {
  const c = result.counts, tokens = estimateCompactTokens(formatCompactTestResult(result, processMs));
  const wallMs = Math.round(processMs ?? result.wallMs);
  return { schema: CI_TELEMETRY_SCHEMA, ok: result.ok, wallMs, passed: c.cached + c.pass, failed: c.fail, cached: c.cached, ran: c.ran, tokens };
}

export function telemetryFromCheck(steps: readonly CheckStepLike[], wallMs?: number): CiTelemetry {
  const failed = steps.filter((s) => !s.ok).length, cached = steps.filter((s) => s.cached === true).length;
  const tokens = estimateCompactTokens(formatCompactCheckResult(steps, wallMs));
  const dur = Math.round(wallMs ?? steps.reduce((sum, s) => sum + s.ms, 0));
  return { schema: CI_TELEMETRY_SCHEMA, ok: failed === 0, wallMs: dur, passed: steps.length - failed, failed, cached, ran: steps.length - cached, tokens };
}

export const formatCiTelemetry = (t: CiTelemetry): string => `CI_TELEMETRY ${JSON.stringify(t)}\n`;

/** Measure exactly the bytes sent to stdout, including the newline, in the chosen output mode. */
export function formatSuiteTelemetry(result: SuiteResult, ms: number, output: string): string {
  const telemetry = { ...telemetryFromSuite(result, ms), rawBytes: Buffer.byteLength(output), tokens: estimateCompactTokens(output), tokenUnit: 'est.' };
  return formatCiTelemetry(telemetry);
}
