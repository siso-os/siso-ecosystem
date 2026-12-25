// Unique symbols, index signatures and noPropertyAccessFromIndexSignature.
// @noPropertyAccessFromIndexSignature: true
// @expect: TS4111, TS2411, TS2322, TS7053
const tag: unique symbol = Symbol('tag');
interface Bag { [key: string]: number; [tag]: string; size: number; name: string }
declare const bag: Bag;
bag.size.toFixed();
bag.other.toFixed();
const s: number = bag[tag];
const plain = { a: 1 };
declare const key: string;
plain[key];
export { s };
