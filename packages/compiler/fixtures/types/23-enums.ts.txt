// Enums, const enums and numbers that are not in them.
// @isolatedModules: true
// @expect: TS1061, TS2322, TS2365, TS2367
enum Level { Low, High = 10, Top }
enum Name { A = 'a', B = 'b' }
enum Mixed { A = 'x'.length, B }
const l: Level = 10;
const m: Level = 5;
const n: Name = 'a';
if (l === Name.A) void 0;
const sum = Name.A > Level.Low;
export { m, n, sum, Mixed };
