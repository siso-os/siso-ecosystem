// Abstract, override, private names and accessors.
// @noImplicitOverride: true
// @target: es2022
// @useDefineForClassFields: true
// @expect: TS2515, TS4114, TS4113, TS18013, TS2511, TS2540, TS2564
abstract class Base { abstract area(): number; name = 'x'; #secret = 1; peek(other: Base): number { return other.#secret; } get half(): number { return 1; } }
class Square extends Base { side: number; area(): number { return this.side; } }
class Empty extends Base {}
class Odd extends Base { override area(): number { return 1; } override nothing(): void {} }
class Quiet extends Base { area(): number { return 1; } name = 'y'; }
const made = new Base();
const square = new Square();
square.half = 2;
square.#secret;
export { Empty, Odd, Quiet, made };
