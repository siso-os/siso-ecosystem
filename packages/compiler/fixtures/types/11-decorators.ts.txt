// Standard decorators know what they decorate.
// @target: es2022
// @experimentalDecorators: false
// @expect: TS1240, TS1270
function logged<This, Args extends unknown[], R>(run: (this: This, ...args: Args) => R, context: ClassMethodDecoratorContext<This, (this: This, ...args: Args) => R>) {
  return function (this: This, ...args: Args): R { void context.name; return run.call(this, ...args); };
}
function onlyNumbers(_: undefined, _context: ClassFieldDecoratorContext<unknown, number>) { return (value: number): number => value; }
function wrongShape(_run: () => void, _context: ClassMethodDecoratorContext): string { return 'x'; }
class Desk {
  @logged add(a: number, b: number): number { return a + b; }
  @logged size = 1;
  @onlyNumbers count = 1;
  @onlyNumbers label = 'x';
  @wrongShape run(): void {}
}
export { Desk };
