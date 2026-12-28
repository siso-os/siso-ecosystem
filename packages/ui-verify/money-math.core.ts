// Which float arithmetic in a screen is about money. A bar's width, a coordinate or a duration divided by 100 is not.
// Money is what a name says it is: the value itself, what it is put into, or what it is handed to.
const MONEY = new Set(('cents minor price prices amount amt cost total subtotal due paid owed balance fee tax revenue salary wage '
  + 'pay payout refund money cash currency invoice charge earnings income profit spend budget deposit').split(' '));
/** A name the result is put into that says it is a drawing, a share or a time. */
const DRAWN = new Set(('percent pct ratio progress opacity width height left top right bottom x y cx cy scale angle '
  + 'duration delay ms seconds style transform focus share offset size').split(' '));

const words = (name: string): string[] => name.split(/(?<=[a-z0-9])(?=[A-Z])|_/).map((w) => w.toLowerCase());
const says = (names: readonly string[], set: ReadonlySet<string>): boolean => names.some((n) => words(n).some((w) => set.has(w)));
const NAMES = /[A-Za-z_]\w*/g;
/** A name that ends like this holds a share, so a hundredth of it is not a sum. */
const SHARE = /(?:bps|percent|pct)\W*$/i;

/** Where the expression that ends just before `end` begins: a name chain, with any calls and brackets in it. */
function operandStart(code: string, end: number): number {
  let at = end;
  let depth = 0;
  while (at > 0) {
    const c = code[at - 1] ?? '';
    if (c === ')' || c === ']') depth++;
    else if (c === '(' || c === '[') {
      if (depth === 0) break;
      depth--;
    } else if (depth === 0 && !/[\w.!?\s]/.test(c)) break;
    else if (depth === 0 && c === '\n') break;
    at--;
  }
  return at;
}

/** The calls the expression at `from` sits inside, and the first name it is put into (`x =`, `x:`). */
function around(code: string, from: number): { readonly calls: string[]; readonly target: string } {
  const calls: string[] = [];
  let depth = 0;
  let target = '';
  for (let at = from - 1; at >= 0; at--) {
    const c = code[at] ?? '';
    if (c === ')' || c === ']' || c === '}') depth++;
    else if (depth > 0) {
      if (c === '(' || c === '[' || c === '{') depth--;
    } else if (c === ';' || c === '{' || c === '\n') break;
    else if (c === '(') calls.push(/([A-Za-z_]\w*)\s*$/.exec(code.slice(0, at))?.[1] ?? '');
    else if (target === '' && (c === ':' || (c === '=' && !/[=<>!]/.test(code[at - 1] ?? '') && !/[=>]/.test(code[at + 1] ?? '')))) {
      target = /([A-Za-z_]\w*)['"]?\s*(?:\?)?\s*$/.exec(code.slice(0, at))?.[1] ?? '';
    }
  }
  return { calls, target };
}

/** Whether the `.toFixed(2)` or `/ 100` at `offset` handles money. `code` has its comments and strings blanked, `raw` not. */
export function isMoneyMath(code: string, raw: string, offset: number): boolean {
  const start = operandStart(code, offset);
  const { calls, target } = around(code, start);
  const value = code.slice(start, offset);
  if (says([target], DRAWN) || SHARE.test(value)) return false;
  const operand = value.match(NAMES) ?? [];
  if (says(operand, MONEY) || says([target], MONEY) || says(calls, MONEY)) return true;
  return /(?:[£€₫]\s*\$?\{?|\$\$\{|>\s*\$\{)[\s(]*$/.test(raw.slice(Math.max(0, start - 8), start));
}
