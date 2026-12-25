// Overloads that do not fit what is written under them.
// @expect: TS2394, TS2769, TS2322
function parse(input: string): number;
function parse(input: string[]): number[];
function parse(input: boolean): boolean;
function parse(input: string | string[]): number | number[] { return Array.isArray(input) ? input.map(Number) : Number(input); }
const one: number = parse('1');
const many: string[] = parse(['1']);
parse({});
declare const either: string | string[];
parse(either);
export { one, many };
