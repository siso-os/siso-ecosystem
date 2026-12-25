// The one presence guard: narrow a value that must exist, and fail loudly at the point where it does not.
export function must<T>(value: T | null | undefined, what = 'value'): T {
  if (value === null || value === undefined) throw new Error(`missing ${what}`)
  return value
}
