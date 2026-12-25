// A recursive type that is too deep, beside one that is only deep.
// @expect: TS2589, TS2322
type Repeat<N extends number, Out extends unknown[] = []> = Out['length'] extends N ? Out : Repeat<N, [...Out, 0]>;
const fifty: Repeat<50>['length'] = 51;
declare const boom: Repeat<2000>;
export { fifty, boom };
