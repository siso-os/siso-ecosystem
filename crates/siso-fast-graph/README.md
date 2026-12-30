# siso-fast-graph

Reads every import of a TypeScript or JavaScript repository on all cores and answers three questions. It has no dependencies and needs no config to start.

~~~sh
cargo build --release --locked --offline --manifest-path crates/siso-fast-graph/Cargo.toml
siso-fast-graph wire-graph --repo . --format text --strict      # what production loads, and what is wrong with it
siso-fast-graph wire-graph --repo . --explain src/a.ts          # the import chain from production to one file
siso-fast-graph impact-graph --repo . --summary                 # who imports whom, and the tests of each slice
siso-fast-graph scan-imports --repo .                           # every import of every file, by kind
siso-fast-graph bench --repo . --runs 5
~~~

Output is JSON unless `--format text` is given, and the same on one thread as on many. With `--strict`, `wire-graph` exits 1 on a finding. A wrong option or config exits 2.

`wire-graph` reports import cycles, imports that resolve to nothing, slices that production runs and no test loads, files that only tests use, and imports through the walls you set. Production starts at the `main`, `bin` and `exports` of each package.json that name a source file. Name other starts with `--roots` or in the config.

## Config

`fast-graph.json` in the repository, or `--config FILE`. Every key is optional, an unknown one is an error, and each has an option that replaces it.

~~~json
{
  "scope": ["packages", "apps", "services"],
  "isolated": ["services"],
  "layers": [{"lower": "packages", "upper": ["apps", "services"]}],
  "testPaths": ["packages/harness/"],
  "impactRoots": ["packages", "apps", "services"],
  "roots": ["apps/web/main.ts"],
  "heldCycles": ["packages/old/a.ts"],
  "maxUnused": 0
}
~~~

| Key | Option | Meaning |
|---|---|---|
| `scope` | `--scope a,b` | top-level folders with the code that ships; the rest are tools |
| `isolated` | `--isolate a` | the direct children of these folders may not import each other |
| `layers` | `--layer packages:apps,services` | the lower folder may not import an upper one |
| `testPaths` | `--test-paths p,...` | more test code, next to `*.test.*`, `*.spec.*`, `test/`, `tests/`, `__tests__/` and `fixtures/` |
| `impactRoots` | `--impact-roots a,b` | the folders `impact-graph` covers |
| `roots` | `--roots f,...` | the files production starts |
| `heldCycles` | | files whose import cycle is known |
| `maxUnused` | `--max-unused N` | fail when more files than this are used by nothing but tests |

A slice is the nearest folder above a file with a `slice.json` or `package.json`, or else its first two folders. `impact-graph` also reads `layout.slices` from `gates.config.json`.

It does not read `paths` from tsconfig.json: an alias counts as a package from outside.
