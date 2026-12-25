# compiler

Two fast compilers nobody should trust alone, each behind something that decides whether to believe it.

```ts
import { compileReactFast, fastTypecheck, loadBrc } from '../compiler/index.ts';

const { code, by, why } = compileReactFast(file, source, { brc: loadBrc(bytes), parse, fallbacks: [oxc, babel] });
const { code: exit, output, by: checker } = await fastTypecheck({ cwd, project: 'tsconfig.json' });
```

- **`compileReactFast`** does React Compiler's job with [brc](https://github.com/saadel/blood-react-compiler) 0.4.0. It keeps brc's answer
  only when that answer is proven to be the author's program with memo guards around it. Any doubt sends the file to the next compiler.
- **`fastTypecheck`** runs `tsc-rs` 0.9.0 in place of `tsgo`. It hears the answer only from the version that was measured, and only if the same
  binary sees a mistake planted beside the project. Otherwise `tsgo` answers.

Every number below is from [run 51782201715](https://github.com/siso-os/siso-ecosystem/actions/runs/51782201715) of
[`compiler-bench.yml`](../../.github/workflows/compiler-bench.yml), on GitHub's clean runners.

## React: is brc's 258x real?

**The speed is real. The answer is not worth it: use `oxc-transform-react`, which is React's own compiler in Rust.**

| warm, one process, 1,600 files of shadcn/ui, n=10 | ms a file, p50 | against Babel | on the files brc answered |
|---|---|---|---|
| babel-plugin-react-compiler 1.x | 16.248 | 1x | 1x |
| **oxc-transform-react** | **0.735** | **22.1x** | **22.3x** |
| brc.wasm alone, unchecked | 0.121 | 134.8x | 138.4x |
| native brc alone, unchecked, its own timer | 0.056 | 291x | |
| `compileReactFast`, then oxc for the 6.7% it cannot prove | 1.038 | 15.7x | 16.8x |

brc claims 258x. On its own 600 files we measured 168x as wasm and 469x native, so that is fair. Three things take the gain away:

1. **Most of what it writes is wrong.** Everything was drawn with React 19, every prop changed and every handler pressed, and the pages compared with
   those of the uncompiled source. 2,387 files: 29 hard cases of our own, React's own fixtures, brc's bench, shadcn/ui and Excalidraw.

   | compiler | as the source | as React's own compiler, not the source | wrong | does not run | refused |
   |---|---|---|---|---|---|
   | babel-plugin-react-compiler | 2368 | 19 | | | |
   | oxc-transform-react | 2371 | 9 | 0 | 0 | 7 |
   | brc, native or wasm | 1475 | 4 | **296** | **611** | 1 |
   | brc with [`brc.patch`](brc.patch) | 1701 | 4 | 310 | 371 | 1 |
   | `compileReactFast`, the 1,507 files brc answered | 1506 | 1 | **0** | **0** | |

2. **Checking it costs more than asking a better compiler.** With its answer proven, brc is slower than oxc alone, even on the files it gets right.
3. **It saves less.** It puts everything before a return in one guard, so one changed prop makes everything again. Imported components were drawn
   this often, on the files brc answered:

   | | no compiler | Babel | oxc | brc |
   |---|---|---|---|---|
   | shadcn/ui, 894 files | 86,624 | 30,942 | 30,894 | 63,147 |
   | brc's own bench, 400 files | 9,160 | 2,400 | 2,400 | 8,460 |
   | Excalidraw, 61 files | 205 | 144 | 144 | 175 |

**Native or wasm makes no difference.** brc built from its source on Linux and on an Apple chip wrote the same text as the released `brc.wasm` for
3,784 of 3,784 files. The faults are in the source both are built from. Native adds one of its own: a folder with one file it cannot take ends the whole run.

The six failures of the first probe, and what `compileReactFast` does with each:

| construct | brc alone | here |
|---|---|---|
| regex literal | does not run | brc: the literal is handed over as a name and put back |
| tagged template | loses its tag | brc: the same way |
| exported generic arrow | drops `export` | brc: it never sees the word |
| `try`/`catch` | runs both halves, one after the other | next compiler |
| `props.items.push(1)` | leaves the line out | next compiler |
| alias made in one branch | does not redraw when the list changes | next compiler |

`brc.patch` mends the four smallest faults in brc's source at commit `5f03696`: an arrow whose body is in brackets loses the last one, a regex is
read as two divisions, `async` is dropped from arrows, and `export` from everything that is not a component. It passes brc's own 14 tests and
mends 226 of the 2,387 files. What stays broken is how brc decides what depends on what, and that is not a patch.

How the proof works is at the top of [`brc-guard.ts`](brc-guard.ts), [`memo-proof.core.ts`](memo-proof.core.ts) and [`same.core.ts`](same.core.ts).
`brc-guard.test.ts` puts more than 1,200 lies into brc's recorded answers, and none is believed.

## TypeScript: tsgo, or one of the ports?

**`tsc-rs` is the fastest, and in 12,523 programs no port passed one that `tsgo` refuses.** This repo, ten times each, taking turns:

| checker | wall ms, p50 / p95 | CPU ms, p50 / p95 | peak MB, p50 / p95 | wall | CPU | memory |
|---|---|---|---|---|---|---|
| tsgo 7.1.2, Microsoft's | 1188 / 1378 | 4460 / 4670 | 508 / 528 | 1x | 1x | 1x |
| **tsc-rs 0.9.0** | **325 / 426** | **1140 / 1140** | 278 / 280 | **3.66x** | **3.91x** | 1.83x |
| tsc-rs 0.9.0 `--fast` | 325 / 340 | 1130 / 1140 | 278 / 280 | 3.66x | 3.95x | 1.83x |
| bloody-tsc 0.2.2 | 438 / 568 | 1580 / 1600 | 344 / 346 | 2.71x | 2.82x | 1.47x |
| tsrs 7.1.0 | 449 / 459 | 1570 / 1570 | 219 / 221 | 2.65x | 2.84x | 2.31x |
| tsrs 7.1.0 `--fast` | 431 / 465 | 1560 / 1570 | 216 / 218 | 2.75x | 2.86x | 2.35x |

Asked about TypeScript's own 12,441 test programs (7,089 of them wrong, 35,249 errors), 34 hard cases of ours, and this repo with one mistake
planted in it, 48 times:

| checker | wrong, but passed | same bytes | same lines, another order | the errors themselves differ |
|---|---|---|---|---|
| tsc-rs, with and without `--fast` | **0** | 12,427 | 4 | 3, each exactly what TypeScript 7.2 says |
| tsrs, with and without `--fast` | **0** | 12,429 | 4 | 1, how it words "permission denied" |
| bloody-tsc | **0** | 12,425 | 13 | **0** |

The last three columns are TypeScript's own programs; all of them gave the same bytes on the other 82. What is not counted there differs only in the
notes of `--traceResolution`, which `tsgo` itself does not write the same way twice. `tsc-rs` copies 7.2.0-dev, so it refuses two programs with a stray
invalid character that 7.1.2 lets through.

`bloody-tsc` calls itself an experiment, so it is only used when asked for: `fastTypecheck({ cwd, project, fast: bloodyTsc(path) })`. It is heard
only if the file at that path is, byte for byte, the one measured here.

## Run it again

```sh
npm ci --prefix packages/compiler/bench
packages/compiler/bench/fetch.sh /tmp/bench linux-x86_64
node packages/compiler/bin/react-differential.ts --wasm /tmp/bench/brc.wasm --native /tmp/bench/brc-native \
  --react /tmp/bench/react --real /tmp/bench/shadcn/apps/v4/registry
node packages/compiler/bin/react-speed.ts --wasm /tmp/bench/brc.wasm --rounds 10 /tmp/bench/shadcn/apps/v4/registry
packages/compiler/bench/fetch.sh /tmp/types types
node packages/compiler/bin/types-race.ts parity --typescript /tmp/types/typescript --bloody /tmp/types/bloody-tsc
node packages/compiler/bin/types-race.ts repo "$PWD" --rounds 10 --planted 48 --bloody /tmp/types/bloody-tsc
node packages/compiler/bin/fast-typecheck.ts -p tsconfig.json
```
