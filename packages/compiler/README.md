# compiler

Two fast compilers nobody should trust alone, each behind something that decides whether to believe it.

```ts
import { compileReactFast, fastTypecheck, loadBrc, transformOxcReact, viteOxcReact } from '../compiler/index.ts';

const { code, by, why } = compileReactFast(file, source, { brc: loadBrc(bytes), parse, fallbacks: [oxc, babel] });
const { code: exit, output, by: checker } = await fastTypecheck({ cwd, project: 'tsconfig.json' });
const plugin = viteOxcReact(); // Drop-in Vite plugin: automatic JSX runtime, v3 sourcemaps, fail-closed on missing binding or syntax errors
const compiled = transformOxcReact('App.tsx', source);
```

- **`viteOxcReact` / `transformOxcReact` / `transformOxcReactBatch`** provide a zero-boilerplate Vite plugin and deterministic single/batch
  transform API over `oxc-transform-react` (`0.164.0`). Defaults to React automatic JSX runtime, v3 source maps, and fail-closed diagnostics
  when the native binding is absent or input TSX/JSX has syntax errors.

- **`compileReactFast`** does React Compiler's job with [brc](https://github.com/saadel/blood-react-compiler) 0.4.0. It keeps brc's answer
  only when that answer is proven to be the author's program with memo guards around it. Any doubt sends the file to the next compiler.
- **`fastTypecheck`** runs `tsc-rs` 0.9.0 in place of `tsgo`. It hears the answer only from the version that was measured, and only if the same
  binary sees a mistake planted beside the project. Otherwise `tsgo` answers. What `tsc-rs` learnt is kept for the next run in
  `.out/tsc-rs/<project>.tsbuildinfo`, which no other checker reads or writes; `--no-incremental` (`incremental: false`) starts from nothing.

Unless it says otherwise, every number below is from [run 51789976454](https://github.com/siso-os/siso-ecosystem/actions/runs/51789976454) of
[`compiler-bench.yml`](../../.github/workflows/compiler-bench.yml), on GitHub's clean runners.

## React: is brc as fast as it says?

**Yes, but its answer is not worth having: use `oxc-transform-react`, which is React's own compiler in Rust.**

| shadcn/ui, 1,600 files, one warm process on `ubuntu-24.04`, n=10 | all of it, ms, p50 / p95 | ms a file |
|---|---|---|
| babel-plugin-react-compiler 1.0.0 | 23,541 / 24,046 | 14.713 |
| **oxc-transform-react 0.164.0** | **1,061 / 1,073** | **0.663** |
| brc.wasm alone, unchecked | 181 / 183 | 0.113 |
| native brc alone, unchecked, by its own clock | | 0.054 |
| `compileReactFast`, with oxc behind it | 1,498 / 1,507 | 0.936 |

oxc is 22.2x as fast as Babel, brc.wasm 129.8x, native brc 271x and `compileReactFast` 15.7x. It believed brc for 93.3% of the files that have
something to memoize, for 66.7% of brc's own bench and for 46.4% of Excalidraw. [MEASURED: compiler-bench run 51789976454]

brc claims 258x [VENDOR_CLAIM]. On its own bench we saw 141x as wasm and 356x native, so that is fair [MEASURED: compiler-bench run 51789976454].
Three things take the gain away:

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

### oxc on our own code

`react-differential.ts --real <dir>` needs no brc: it then holds `oxc-transform-react` against the source and against Babel, and ends with 1 if
one answer of oxc's told another story or did not run. siso at `826d2e03`, files with a component
to draw:

| folder | files | as the source | as React's own compiler, not the source | wrong | does not run | refused |
|---|---|---|---|---|---|---|
| `packages/siso-blocks/bos/src` | 268 | 268 | 0 | 0 | 0 | 0 |
| `packages/siso-blocks/bos/workspace/src` | 610 | 606 | 4 | 0 | 0 | 0 |
| `packages/ui/packages/siso-charts/src` | 299 | 299 | 0 | 0 | 0 | 0 |

[MEASURED: 2026-12-25, Apple M4, oxc-transform-react 0.164.0]. The files are drawn with stand-ins for all they import, and 968 of the 1,720 components
were drawn to the end without an error. For the rest this says only that both stop at the same step in the same way.

Two faults of the harness had to go first, and run 51789976454 was made before they were mended: a stand-in's `displayName` was not text, which stopped React
half way through drawing it again, and Node's wording of a `TypeError`, which holds the names of a compiler's own variables, counted as part of the story.

## TypeScript: tsgo, or one of the ports?

**`tsc-rs` is the fastest, and in 12,523 programs no port passed one that `tsgo` refuses.** This repo, ten times each, taking turns:

| checker | wall ms, p50 / p95 | CPU ms, p50 / p95 | peak MB, p50 / p95 |
|---|---|---|---|
| tsgo 7.1.2, Microsoft's | 1204 / 1410 | 4530 / 4790 | 508 / 527 |
| **tsc-rs 0.9.0** | **336 / 362** | **1170 / 1180** | 278 / 280 |
| tsc-rs 0.9.0 `--fast` | 335 / 346 | 1170 / 1190 | 278 / 280 |
| tsrs 7.1.0 | 463 / 473 | 1600 / 1620 | 219 / 222 |
| tsrs 7.1.0 `--fast` | 444 / 512 | 1610 / 1640 | 216 / 220 |
| bloody-tsc 0.2.2 | 445 / 584 | 1630 / 1640 | 342 / 346 |
| **`fastTypecheck`**: Node, the planted mistake and tsc-rs | **430 / 493** | **1280 / 1300** | 278 / 280 |

Against `tsgo`, `tsc-rs` is 3.59x as fast on 3.87x less CPU. `fastTypecheck` is 2.80x as fast on 3.54x less [MEASURED: compiler-bench run 51789976454].

Everybody above starts from nothing. With what each learnt last time (`--incremental`, a build-info file each), on an Apple M4 with other work
going on, wall ms, median / p95, each going first in turn:

| this repo | n | `tsgo --incremental` | **`fast-typecheck.ts`** | `tsc-rs --incremental` alone | `fast-typecheck.ts` before `tsgo` |
|---|---|---|---|---|---|
| no build info yet | 3 | 636 / 875 | **281 / 314** | 220 / 228 | 3 of 3 |
| nothing edited | 10 | 257 / 286 | **149 / 182** | 84 / 109 | 10 of 10 |
| a comment in `quantile.core.ts` | 10 | 348 / 611 | **213 / 274** | 110 / 304 | 10 of 10 |
| a new export in `contract.api.ts` | 10 | 841 / 1509 | **321 / 735** | 265 / 448 | 10 of 10 |

[MEASURED: 2026-12-25, this package's change on `d17a9b92`, Node 22.23.3, `tsgo` through its npm launcher as `npm run typecheck` starts it]

Old notes must not hide a new mistake. 48 mistakes were planted in this repo one at a time and taken away again, with one build-info file kept
throughout: every answer was, byte for byte, that of a `tsgo` that started from nothing, 45 of them errors, and all 48 times it was green again after
[MEASURED: 2026-12-25, the same machine and commit].

Asked about TypeScript's own 12,441 test programs (7,089 of them wrong, 35,249 errors), 34 hard cases of ours, and this repo with one mistake
planted in it, 48 times:

| checker | wrong, but passed | same bytes | same lines, another order | the errors themselves differ |
|---|---|---|---|---|
| tsc-rs, with and without `--fast` | **0** | 12,429 | 5 | 3, each exactly what TypeScript 7.2 says |
| tsrs, with and without `--fast` | **0** | 12,432 | 5 | 1, how it words "permission denied" |
| bloody-tsc | **0** | 12,426 | 11 | **0** |

The last three columns are TypeScript's own programs; all of them gave the same bytes on the other 82. What is not counted there differs only in the
notes of `--traceResolution`, which `tsgo` itself does not write the same way twice. `tsc-rs` copies 7.2.0-dev, so it refuses two programs with a stray
invalid character that 7.1.2 lets through.

`bloody-tsc` calls itself an experiment, so it is only used when asked for: `fastTypecheck({ cwd, project, fast: bloodyTsc(path) })`. It is heard
only if the file at that path is, byte for byte, the one measured here.

## Run it again

On GitHub: `gh workflow run compiler-bench.yml --ref <branch>`. By hand, on Linux:

```sh
npm ci --prefix packages/compiler/bench
packages/compiler/bench/fetch.sh /tmp/bench linux-x86_64
node packages/compiler/bin/react-differential.ts --wasm /tmp/bench/brc.wasm --native /tmp/bench/brc-native \
  --react /tmp/bench/react --real /tmp/bench/shadcn/apps/v4/registry
node packages/compiler/bin/react-differential.ts --real <a folder of .tsx>   # oxc and Babel only, no brc
node packages/compiler/bin/react-speed.ts --wasm /tmp/bench/brc.wasm --rounds 10 /tmp/bench/shadcn/apps/v4/registry
packages/compiler/bench/fetch.sh /tmp/types types
node packages/compiler/bin/types-race.ts parity --typescript /tmp/types/typescript --bloody /tmp/types/bloody-tsc
node packages/compiler/bin/types-race.ts repo "$PWD" --rounds 10 --planted 48 --bloody /tmp/types/bloody-tsc
node packages/compiler/bin/fast-typecheck.ts -p tsconfig.json --no-incremental
```
