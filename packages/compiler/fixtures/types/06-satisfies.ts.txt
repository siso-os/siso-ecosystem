// satisfies checks the value and keeps its own type.
// @expect: TS2322, TS2339, TS1360
type Colour = string | { r: number };
const theme = { ink: '#000', paper: { r: 255 } } satisfies Record<string, Colour>;
theme.ink.toUpperCase();
theme.paper.r.toFixed();
theme.paper.toUpperCase();
const odd = { ink: 1 } satisfies Record<string, Colour>;
const flat = 'x' satisfies number;
export { odd, flat };
