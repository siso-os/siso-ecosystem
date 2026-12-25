// asserts and is narrow what follows them.
// @expect: TS2322, TS2775
function assertString(value: unknown): asserts value is string { if (typeof value !== 'string') throw new Error(); }
const loose = (value: unknown): asserts value is number => { if (typeof value !== 'number') throw new Error(); };
function use(value: unknown): number {
  assertString(value);
  return value;
}
const quiet = { check: (value: unknown): asserts value is number => { void value; } };
function other(value: unknown): void { quiet.check(value); loose(value); }
export { use, other };
