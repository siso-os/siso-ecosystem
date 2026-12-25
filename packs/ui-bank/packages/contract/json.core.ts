// JSON enters only through parseJson; readers narrow unknown values without casts to any.

export class ParseError extends Error {
  override readonly name = "ParseError";
  readonly path: string;
  constructor(path: string, message: string) {
    super(`${path}: ${message}`);
    this.path = path;
  }
}

export function parseJson(text: string, label = "json"): unknown {
  try {
    const value: unknown = JSON.parse(text);
    return value;
  } catch (err) {
    throw new ParseError(label, err instanceof Error ? err.message : "invalid JSON");
  }
}

export const isRecord = (v: unknown): v is { readonly [k: string]: unknown } => typeof v === "object" && v !== null && !Array.isArray(v);
export const isList = (v: unknown): v is readonly unknown[] => Array.isArray(v);
