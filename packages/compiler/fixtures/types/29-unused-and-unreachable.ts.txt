// The strict extras: unused, unreachable, fall-through, implicit any and returns.
// @noUnusedLocals: true
// @noUnusedParameters: true
// @noImplicitReturns: true
// @noFallthroughCasesInSwitch: true
// @allowUnreachableCode: false
// @erasableSyntaxOnly: true
// @expect: TS6133, TS7030, TS7029, TS7027, TS7006, TS1294
export function pick(value: number, unused: string) {
  const spare = 1;
  switch (value) {
    case 1: value += 1;
    case 2: return 'x';
  }
}
export function stop(): number { return 1; void 0; }
export const loose = (thing) => thing;
export enum Gone { A }
