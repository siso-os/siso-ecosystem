# blood-next

Three engines in pure Blood 0.0.22 that use the parts of the language `packages/engine` does not: `std.simd`, `std.hot`,
`pkg/walk`, `pkg/toml` and `bbench`. Nothing here is wired into `npm run verify` yet. `.github/workflows/blood-next-bench.yml`
builds each one from source on `ubuntu-24.04`, holds it to its reference, plants bugs it must notice, and times it.

| Engine | What it does | Held to |
| --- | --- | --- |
| `leaks-simd` | gitleaks's rules over a tree, keywords found 32 bytes at a time | every finding of gitleaks 8.30.1, by rule, file and line |
| `hot-swap` | a rule rebuilt and swapped into a process that keeps its files and nodes in memory | the same slab before and after, and two refusals of a drifted layout |
| `simd-mutants` | 64 mutants of a lexer in the 64 lanes of one register | the same 64 run one by one, every answer |

`ci/<engine>.sh` is the whole proof of one engine and runs on any Linux x64 machine with `clang-18`, `jq`, `patch` and `curl`.
`<engine>/edits/*.patch` are the planted bugs, and for `hot-swap` the live edit and the drifted layout.

The secrets the scanner is tested on are drawn at run time from the rules' own patterns. None is in this repo, in a log or in an
artifact.
