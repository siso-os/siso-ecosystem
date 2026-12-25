// Fail-open paths still say what they skipped: one stderr line, never stdout (callers parse stdout).
const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error))

export function reportError(operation: string, error: unknown): void {
  process.stderr.write(`siso: ${operation}: ${errorText(error)}\n`)
}

const isMissing = (error: unknown): boolean => error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')

/** For optional files and folders: absent is normal and silent, anything else is reported. */
export function reportUnlessMissing(operation: string, error: unknown): void {
  if (!isMissing(error)) reportError(operation, error)
}
