#!/usr/bin/env node
// tool-output-cap: PostToolUse hook that caps a Bash result at 8 KB with the failure-window extractor (no LLM).
// Measured over 400 real Claude sessions, Bash is 77.3% of tool bytes (MCP 0.9%), so this is the one tool worth capping.
// Reads the hook JSON on stdin; when the Bash output is over the cap it prints
//   {"hookSpecificOutput":{"hookEventName":"PostToolUse","updatedToolOutput":"<window>"}}
// and spills the full output to $SISO_SPILL_DIR (default <tmpdir>/siso-spill) so the window names exactly where the rest is.
// It never touches: a command that reads a source file (cat/head/tail/sed -n of a code file: that is an edit target), a
// command carrying --no-trim, or output already within the cap. It is advisory: it exits 0 on every path and on any
// parse failure prints nothing, so a hook bug can never block a tool call.
// NOTE: whether the host replaces the output from `updatedToolOutput` for Bash is a host capability; the pure function
// `capToolOutput` is what the tests prove, and the hook falls back to a no-op where the host ignores the field.
import { readFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DEFAULT_MAX_BYTES, extractFailureWindow, spillPathFor } from '../../bin/log-extract.api.ts';
import { parseJson } from '../../packages/contract/contract.api.ts';

const SOURCE_EXT = '(?:ts|tsx|js|jsx|mjs|cjs|py|rs|go|java|kt|rb|php|c|h|cc|cpp|hpp|cs|swift|sql|sh|css|scss|html|vue|svelte|json|ya?ml|toml|md)';
/** `cat src/a.ts`, `head -n 50 a.py`, `sed -n '1,80p' x.rs`, `tail a.go`: the agent is reading a file to edit it. */
const SOURCE_READ_RE = new RegExp(`^\\s*(?:cat|head|tail|sed\\s+-n\\s+(?:'[^']*'|"[^"]*"|\\S+)|nl|bat)\\b[^|;&]*\\.${SOURCE_EXT}\\b\\s*(?:$|[|;&])`);
export const isSourceRead = (command: string): boolean => SOURCE_READ_RE.test(command);

export interface HookPayload { readonly tool_name?: unknown; readonly tool_input?: unknown; readonly tool_response?: unknown }
export interface CapResult { readonly updated: string | null; readonly why: 'capped' | 'under-cap' | 'not-bash' | 'source-read' | 'no-trim' | 'no-output' }

const outputOf = (resp: unknown): string | null => {
  if (typeof resp === 'string') return resp;
  if (typeof resp !== 'object' || resp === null) return null;
  const r = resp as Record<string, unknown>;
  const parts = [r['stdout'], r['stderr'], r['output']].filter((x): x is string => typeof x === 'string' && x !== '');
  return parts.length === 0 ? null : parts.join('\n');
};

export function capToolOutput(payload: HookPayload, opts: { maxBytes?: number; spillDir?: string } = {}): CapResult {
  if (payload.tool_name !== 'Bash') return { updated: null, why: 'not-bash' };
  const input = typeof payload.tool_input === 'object' && payload.tool_input !== null ? (payload.tool_input as Record<string, unknown>) : {};
  const command = typeof input['command'] === 'string' ? input['command'] : '';
  if (/(?:^|\s)--no-trim(?:\s|$)/.test(command)) return { updated: null, why: 'no-trim' };
  if (isSourceRead(command)) return { updated: null, why: 'source-read' };
  const out = outputOf(payload.tool_response);
  if (out === null) return { updated: null, why: 'no-output' };
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
  if (Buffer.byteLength(out) <= maxBytes) return { updated: null, why: 'under-cap' };
  const spillDir = opts.spillDir ?? process.env['SISO_SPILL_DIR'] ?? join(tmpdir(), 'siso-spill');
  const r = extractFailureWindow(out, { maxBytes, spillPath: spillPathFor(spillDir, out) });
  return { updated: r.text, why: 'capped' };
}

export function runHook(stdin: string, opts: { maxBytes?: number; spillDir?: string } = {}): string {
  let payload: unknown;
  try { payload = parseJson(stdin); } catch (e) {
    if (e instanceof SyntaxError) return ''; // not a hook payload: nothing to cap
    throw e;
  }
  if (typeof payload !== 'object' || payload === null) return '';
  const r = capToolOutput(payload, opts);
  return r.updated === null ? '' : `${JSON.stringify({ hookSpecificOutput: { hookEventName: 'PostToolUse', updatedToolOutput: r.updated } })}\n`;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  // advisory: a hook bug is reported on stderr and the tool result passes through untouched (exit 0 on every path)
  try { process.stdout.write(runHook(readFileSync(0, 'utf8'))); } catch (e) { process.stderr.write(`tool-output-cap: ${e instanceof Error ? e.message : String(e)}\n`); }
}
