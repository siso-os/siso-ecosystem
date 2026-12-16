#!/usr/bin/env node
// siso-log-extract: shrink a noisy CI / test / Bash log to its failure window, with no LLM.
//   siso-log-extract.ts [--file <path>] [--max-bytes 8192] [--spill-dir <dir>] [--context 3] [--tail 15] [--json] [--no-trim] [--edit-target]
// Reads stdin when --file is absent. Keeps the first 10 lines, every failure line with +-context lines, and the last
// `tail` lines; overlapping windows merge; the result is capped at --max-bytes. The FULL raw log is written to the spill
// file and the header names its exact path and line range, so nothing is lost, only moved out of the model's context.
// Safety: --no-trim, or --edit-target (the text is a source file the agent is about to edit), returns the input untouched.
// A log already within the cap is also returned untouched. Zero dependencies: node:* only.
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

export const HEAD_LINES = 10;
export const DEFAULT_MAX_BYTES = 8192;
/** Longest single line kept verbatim; a longer line (minified bundle, base64) is cut so it cannot eat the whole budget. */
export const MAX_LINE_BYTES = 600;

/** A line that reports a failure. Case-sensitive on the loud words so "0 errors" and "no failures" prose stays out. */
export const FAILURE_RE = /(?:\bFAIL(?:ED|URE|URES)?\b|\bERROR\b|\bError\b|\bAssertionError\b|\b\w*[Ee]xception\b|\bTraceback\b|\bpanic:|\bnot ok\b|✗|✖|\bexit(?:ed)?(?: with)?(?: code| status)?[ :=]+[1-9]\d*\b|\bexit code [1-9]\d*\b|\bnpm ERR!|\bUnhandled(?:Promise)?Rejection\b|\bfatal:|\bSegmentation fault\b|\bkilled\b.*\bOOM\b)/;

export interface ExtractOptions {
  readonly maxBytes?: number;
  readonly contextLines?: number;
  readonly tailLines?: number;
  readonly spillPath?: string;
  /** Return the input untouched (the --no-trim flag). */
  readonly noTrim?: boolean;
  /** The input is a source file the agent will edit: never truncated. */
  readonly editTarget?: boolean;
}

export interface Extraction {
  readonly text: string;
  readonly trimmed: boolean;
  readonly rawBytes: number;
  readonly outBytes: number;
  readonly rawLines: number;
  /** rawBytes / outBytes (1 when untouched). */
  readonly ratio: number;
  /** 1-based line numbers of failure lines found in the raw log. */
  readonly failureLines: readonly number[];
  readonly spillPath: string | null;
  readonly reason: 'trimmed' | 'under-cap' | 'no-trim' | 'edit-target';
}

const bytes = (s: string): number => Buffer.byteLength(s);

const clipLine = (line: string): string => {
  if (bytes(line) <= MAX_LINE_BYTES) return line;
  return `${Buffer.from(line).subarray(0, MAX_LINE_BYTES).toString('utf8').replace(/�$/, '')} …[line cut at ${MAX_LINE_BYTES} B]`;
};

const untouched = (raw: string, reason: Extraction['reason'], failureLines: readonly number[]): Extraction => {
  const b = bytes(raw);
  return { text: raw, trimmed: false, rawBytes: b, outBytes: b, rawLines: raw === '' ? 0 : raw.split('\n').length, ratio: 1, failureLines, spillPath: null, reason };
};

/** Render the kept line indices (ascending) with an omission marker for every gap. */
const render = (lines: readonly string[], keep: readonly number[], header: string): string => {
  const out = [header];
  let prev = -1;
  for (const i of keep) {
    if (i > prev + 1) out.push(`… [${i - prev - 1} line(s) omitted: ${prev + 2}-${i}] …`);
    out.push(clipLine(lines[i] ?? ''));
    prev = i;
  }
  if (prev < lines.length - 1) out.push(`… [${lines.length - 1 - prev} line(s) omitted: ${prev + 2}-${lines.length}] …`);
  return out.join('\n');
};

export function extractFailureWindow(rawLog: string, options: ExtractOptions = {}): Extraction {
  const { maxBytes = DEFAULT_MAX_BYTES, contextLines = 3, tailLines = 15, spillPath } = options;
  const lines = rawLog.endsWith('\n') ? rawLog.slice(0, -1).split('\n') : rawLog.split('\n');
  const failure: number[] = [];
  for (const [i, l] of lines.entries()) if (FAILURE_RE.test(l)) failure.push(i);
  const failureLines = failure.map((i) => i + 1);
  if (options.editTarget === true) return untouched(rawLog, 'edit-target', failureLines);
  if (options.noTrim === true) return untouched(rawLog, 'no-trim', failureLines);
  const rawBytes = bytes(rawLog);
  if (rawBytes <= maxBytes) return untouched(rawLog, 'under-cap', failureLines);

  // Priority order decides what survives the cap: failure lines, then the tail (the summary lives there), then the
  // context around failures nearest first, then the head. Earlier failures outrank later ones inside a tier.
  const seen = new Set<number>();
  const order: number[] = [];
  const take = (i: number): void => {
    if (i >= 0 && i < lines.length && !seen.has(i)) { seen.add(i); order.push(i); }
  };
  for (const i of failure) take(i);
  for (let i = Math.max(0, lines.length - tailLines); i < lines.length; i++) take(i);
  for (let d = 1; d <= contextLines; d++) for (const i of failure) { take(i - d); take(i + d); }
  for (let i = 0; i < Math.min(HEAD_LINES, lines.length); i++) take(i);

  const rangeEnd = lines.length;
  const header = `[siso-log-extract: ${rawBytes} B / ${rangeEnd} lines cut to the failure window; ${spillPath === undefined ? 'no spill file' : `full log: ${spillPath} (lines 1-${rangeEnd})`}; ${failure.length} failure line(s)]`;
  const fits = (n: number): boolean => bytes(render(lines, order.slice(0, n).toSorted((a, b) => a - b), header)) <= maxBytes;
  let lo = 0;
  let hi = order.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (fits(mid)) lo = mid; else hi = mid - 1;
  }
  const text = render(lines, order.slice(0, lo).toSorted((a, b) => a - b), header);
  if (spillPath !== undefined) {
    mkdirSync(dirname(spillPath), { recursive: true });
    writeFileSync(spillPath, rawLog);
  }
  const outBytes = bytes(text);
  return { text, trimmed: true, rawBytes, outBytes, rawLines: rangeEnd, ratio: rawBytes / outBytes, failureLines, spillPath: spillPath ?? null, reason: 'trimmed' };
}

/** Deterministic spill file name for a log: the same log always spills to the same path. */
export const spillPathFor = (dir: string, raw: string): string => join(resolve(dir), `siso-log-${createHash('sha256').update(raw).digest('hex').slice(0, 12)}.log`);

export function main(argv: readonly string[], stdin: () => string = () => readFileSync(0, 'utf8')): { code: number; out: string } {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      file: { type: 'string' }, 'max-bytes': { type: 'string' }, 'spill-dir': { type: 'string' }, context: { type: 'string' }, tail: { type: 'string' },
      json: { type: 'boolean', default: false }, 'no-trim': { type: 'boolean', default: false }, 'edit-target': { type: 'boolean', default: false },
    },
    strict: true,
  });
  const num = (v: string | undefined, d: number, name: string): number => {
    if (v === undefined) return d;
    const n = Number(v);
    if (!Number.isInteger(n) || n < 0) throw new Error(`--${name} must be a non-negative integer`);
    return n;
  };
  const raw = values.file === undefined ? stdin() : readFileSync(values.file, 'utf8');
  const spillPath = values['spill-dir'] === undefined ? undefined : spillPathFor(values['spill-dir'], raw);
  const r = extractFailureWindow(raw, {
    maxBytes: num(values['max-bytes'], DEFAULT_MAX_BYTES, 'max-bytes'), contextLines: num(values.context, 3, 'context'), tailLines: num(values.tail, 15, 'tail'),
    ...(spillPath === undefined ? {} : { spillPath }), noTrim: values['no-trim'], editTarget: values['edit-target'],
  });
  return { code: 0, out: values.json ? `${JSON.stringify({ ...r }, null, 2)}\n` : r.text.endsWith('\n') ? r.text : `${r.text}\n` };
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try {
    const r = main(process.argv.slice(2));
    process.stdout.write(r.out);
    process.exitCode = r.code;
  } catch (e) {
    process.stderr.write(`siso-log-extract: ${e instanceof Error ? e.message : String(e)}\n`);
    process.exitCode = 2;
  }
}
