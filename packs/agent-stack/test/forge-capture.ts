import { asRecord, parseJson } from '../src/parse-json.ts'

// Runs a CLI's main() in process and collects what it wrote, so a test can assert the exact streams and exit code.
export function capture(fn: () => number): { code: number; out: string; err: string } {
  const write = process.stdout.write.bind(process.stdout), error = process.stderr.write.bind(process.stderr)
  let out = '', err = ''
  process.stdout.write = (chunk: string | Uint8Array) => { out += String(chunk); return true }
  // console.log and console.error write through these two streams, so this catches them too.
  process.stderr.write = (chunk: string | Uint8Array) => { err += String(chunk); return true }
  try { return { code: fn(), out, err } } finally { process.stdout.write = write; process.stderr.write = error }
}

export async function captureAsync(fn: () => Promise<number>): Promise<{ code: number; out: string; err: string }> {
  const write = process.stdout.write.bind(process.stdout), error = process.stderr.write.bind(process.stderr)
  let out = '', err = ''
  process.stdout.write = (chunk: string | Uint8Array) => { out += String(chunk); return true }
  process.stderr.write = (chunk: string | Uint8Array) => { err += String(chunk); return true }
  try { return { code: await fn(), out, err } } finally { process.stdout.write = write; process.stderr.write = error }
}

/** The parsed JSON line without its timing fields, which are the only values that differ between runs. */
export function untimed(line: string): Record<string, unknown> {
  const { wallMs: _wallMs, compileMs: _compileMs, ...rest } = asRecord(parseJson(line))
  return rest
}
