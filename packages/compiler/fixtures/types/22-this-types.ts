// A fluent builder whose this is narrower at each step.
// @expect: TS2684, TS2339, TS2683
class Query<Has extends string = never> {
  readonly has: { readonly [K in Has]: true } = Object.create(null);
  with<K extends string>(key: K): Query<Has | K> { void key; return new Query(); }
  run(this: Query<'from' | 'select'>): string { return 'x'; }
}
new Query().with('from').with('select').run();
new Query().with('from').run();
function loose() { return this.size; }
const thing = { size: 1, grow() { this.size += 1; return this.width; } };
export { loose, thing };
