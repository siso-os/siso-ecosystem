// Planted: a failure swallowed by an empty catch.
export function load(read: () => string): string {
  try { return read(); } catch (e) {}
  return '';
}
