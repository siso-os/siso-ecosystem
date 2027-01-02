// Compile a JSON {trace, inputs?} from stdin. Coverage must come from the trusted
// caller of the library, never from the trace itself, so writes fail closed here.
import { readFileSync, realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { isRecord, parseStrictJson } from '../packages/contract/contract.api.ts';
import { compileTrace, type Args, type TraceStep } from '../packages/kit/trace-compile/index.ts';

// The strict parser already established finite JSON values throughout the tree.
const args = (value: unknown): value is Args => isRecord(value);
function validStep(value: unknown): value is TraceStep {
  if (!isRecord(value) || !args(value['args']) || !Object.hasOwn(value, 'output')) return false;
  const { step, tool, failed, operation, sideEffect } = value;
  if (typeof step !== 'number' || typeof tool !== 'string' || !tool.trim()) return false;
  if (failed !== undefined && typeof failed !== 'boolean') return false;
  if (operation !== undefined && operation !== 'DECIDE' && operation !== 'GENERATE') return false;
  return sideEffect === 'none' || sideEffect === 'reversible' || sideEffect === 'irreversible';
}

export function compileDocument(text: string) {
  const parsed = parseStrictJson(text);
  if (!parsed.ok || !isRecord(parsed.value)) throw new Error('invalid document');
  const { trace, inputs = {} } = parsed.value;
  if (!Array.isArray(trace) || !trace.every(validStep) || !args(inputs)) throw new Error('invalid trace');
  const result = compileTrace(trace, { inputs });
  if (!result.ok) return { ok: false, reason: result.reason, steps: result.steps };
  return { ok: true, source: result.source, seal: result.seal };
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try {
    const result = compileDocument(readFileSync(0, 'utf8'));
    process.stdout.write(JSON.stringify(result) + '\n');
    process.exitCode = result.ok ? 0 : 1;
  } catch {
    process.stderr.write('Invalid trace document. Expected {trace, inputs?}.\n');
    process.exitCode = 2;
  }
}
