# ADR-008 · A rule with a contract is proved for every input

Adopted 2026-12-24. `node bin/siso.ts every-input [files]`; with no file, every tracked `.ts` file that has such a comment.

A `/** @requires ... @ensures ... */` comment says what a function means. [ts-prove](https://github.com/Anveio/ts-prove) (MIT)
reads the ordinary TypeScript and asks the Z3 solver for an input that breaks it: none means proved, one is printed. Each tag
is one line; parameters and `result` are in scope. Both tools are pinned by commit or version and sha256 in
`packages/formal/every-input.ts`, fetched into the tools cache, never copied into the tree, never installed.

## Why it earns a place

Measured 2026-12-24, Linux x64, before adoption:

- A shipped half-up rounding rule (bigint) was proved in its own file, unchanged but for the comment, in 64 ms (0.26 s with
  start-up). Six planted bugs, one wrong at a single amount in the trillions, were each refused with exact numbers.
- Eight hand-written copies of one rounding rule in a product repo were compared pairwise in 0.3 s each: the same for every
  value from zero up, two different below zero.

On Bedrock's own rules it found `mapBounded` doing nothing, and passing, when its limit was NaN.

## Limits

- It cannot read `BigInt(x)` or `Number(x)` conversions, regular expressions, closures, `assert`-style calls, most object code.
  Unknown syntax is red, never passed. One unreadable contract makes its whole file unreadable.
- Z3 runs out of memory or time on some claims: a leap-year rule over `%` ran out of its 1 GB, float multiplication and float
  division can pass a minute. Each function has 20 s, and out of time is red.
- A proof covers the model ts-prove gives the function, and the tool is young: one author, not on npm. A proof is one more
  wall, never a reason to delete a test.
