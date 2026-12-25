// Narrowing by tag, by in, by typeof, and lost in a callback.
// @expect: TS18047, TS18048, TS2322, TS2339
type Shape = { kind: 'dot' } | { kind: 'line'; to: number } | { kind: 'box'; size: { w: number } | null };
function area(shape: Shape): number {
  switch (shape.kind) {
    case 'dot': return shape.to;
    case 'line': return shape.to;
    default: return shape.size.w;
  }
}
function late(value: string | undefined): () => number {
  if (value === undefined) return () => 0;
  value.length;
  const read = () => value.length;
  value = Math.random() > 0.5 ? undefined : 'x';
  return read;
}
function all(shape: Shape): string {
  if (shape.kind === 'dot') return 'dot';
  if (shape.kind === 'line') return 'line';
  const never: never = shape;
  return never;
}
export { area, late, all };
