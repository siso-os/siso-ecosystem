// The one JSON boundary. Parsed text is `unknown` until a guard here (or beside its type) narrows it.
export function parseJson(text: string): unknown {
  const value: unknown = JSON.parse(text)
  return value
}

/** The parsed value, or undefined when the text is not JSON (a torn JSONL line, a command that printed prose). */
export function tryParseJson(text: string): unknown {
  try {
    return parseJson(text)
  } catch (error) {
    if (error instanceof SyntaxError) return undefined
    throw error
  }
}

export const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

/** Read fields off a value that may not be an object: anything else has no fields. */
export const asRecord = (value: unknown): Record<string, unknown> => (isRecord(value) ? value : {})

export const asArray = (value: unknown): unknown[] => (Array.isArray(value) ? value : [])

export const records = (value: unknown): Record<string, unknown>[] => asArray(value).filter(isRecord)

export const strings = (value: unknown): string[] => asArray(value).filter((item): item is string => typeof item === 'string')

export const isStringArray = (value: unknown): value is string[] => Array.isArray(value) && value.every((item) => typeof item === 'string')

export const stringOr = <T>(value: unknown, fallback: T): string | T => (typeof value === 'string' ? value : fallback)

export const numberOr = <T>(value: unknown, fallback: T): number | T => (typeof value === 'number' ? value : fallback)
