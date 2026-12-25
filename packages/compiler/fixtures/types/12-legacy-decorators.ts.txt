// The older decorators, with metadata.
// @experimentalDecorators: true
// @emitDecoratorMetadata: true
// @target: es2022
// @expect: TS1241, TS1239
declare function prop(target: object, key: string): void;
declare function method(target: object, key: string, descriptor: TypedPropertyDescriptor<() => number>): void;
declare function param(target: object, key: string, index: number): void;
class Service {
  @prop name = 'x';
  @method run(): number { return 1; }
  @method say(): string { return 'x'; }
  call(@param id: number): void { void id; }
  constructor(@param private readonly id: number) { void this.id; }
}
export { Service };
