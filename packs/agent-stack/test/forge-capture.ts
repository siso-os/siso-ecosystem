// Runs a CLI's main() in process and collects what it wrote, so a test can assert the exact streams and exit code.
export function capture(fn: () => number): { code: number; out: string; err: string } {
  const write = process.stdout.write, log = console.log, error = console.error
  let out = '', err = ''
  process.stdout.write = ((chunk: string | Uint8Array) => { out += String(chunk); return true }) as typeof process.stdout.write
  console.log = (...a: unknown[]) => { out += `${a.join(' ')}\n` }
  console.error = (...a: unknown[]) => { err += `${a.join(' ')}\n` }
  try { return { code: fn(), out, err } } finally { process.stdout.write = write; console.log = log; console.error = error }
}

/** The parsed JSON line without its timing fields, which are the only values that differ between runs. */
export function untimed(line: string): Record<string, unknown> {
  const { wallMs: _wallMs, compileMs: _compileMs, ...rest } = JSON.parse(line) as Record<string, unknown>
  return rest
}
