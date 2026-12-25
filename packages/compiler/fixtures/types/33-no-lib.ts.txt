// A program that brings its own globals.
// @noLib: true
// @expect: TS2322, TS2583
interface Array<T> { length: number; [n: number]: T }
interface Boolean {} interface CallableFunction {} interface Function {} interface IArguments {} interface NewableFunction {} interface Number {} interface Object {} interface RegExp {}
interface String { readonly size: number }
const n: number = 'x'.size;
const s: string = 'x'.size;
Promise;
