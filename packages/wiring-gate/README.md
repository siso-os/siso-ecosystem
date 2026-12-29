# Wiring gate

Run from the repository root with Node 22.18 or later. The gate reads local files and uses Bedrock's strict JSON parser.
It requires no npm install, credentials, network, model, or service. It never executes commands stored in a shard.

In a consumer with a prepared `@siso/ecosystem` package, run `node_modules/.bin/siso-wiring-gate audit`
or `import { audit } from '@siso/ecosystem/wiring-gate'` and check `audit('wiring-gate.config.json').ok`.
The [CI contract](../ci/README.md#run-one-contract-on-three-clocks) can run this audit on every PR and trunk push.

```sh
gate=packages/wiring-gate/bin/wiring-gate.ts
node bin/siso.ts wiring-gate audit --config packages/wiring-gate/examples/wiring-gate.config.json
node "$gate" audit --config packages/wiring-gate/examples/wiring-gate.config.json
node "$gate" validate-shards packages/wiring-gate/examples/catalog
node "$gate" query 'packages/wiring-gate/examples/catalog/**/*.shard.json' --pillar bedrock --sub-pillar code-kernel --urls-only
node --test packages/wiring-gate/test/*.test.ts
```

The [example config](examples/wiring-gate.config.json) audits this package. The [example shard](examples/catalog/wiring-gate.shard.json)
records the CLI as its caller. Root CI registration is separate.

## What does CI not run?

`node packages/wiring-gate/bin/siso-unwired-audit.ts --plan` lists each package that only a person runs, and each module over 100 lines
inside a wired package that no CI step reaches, with the program that should call it: on pull requests, on trunk, at night, or not at all.
Add `--json` for a machine. It reads source text, so check a row before you retire a module: a path built at run time is invisible to it.

## Catalog

Store one `siso.shard/1` object per `*.shard.json`. See [the schema](src/shard-schema.ts) for the field definitions.
Use lower-case dotted or hyphenated IDs, slash-separated sub-pillars, a tier from 0 through 3 and UTC timestamps ending in Z.
Every shard needs a title, multiplier thesis (`why_10x`), reasoning array and at least one URL, file, paper or repository source.
A URL pack needs an HTTP(S) URL. Source commits and notes are optional.

| Stage | Evidence added | Default TTL |
| --- | --- | --- |
| found | Identity, placement and sources | 7 days |
| reasoned | Nonempty reasoning, success_criteria and falsifier | 7 days |
| admitted | Nonempty target_consumers | 14 days |
| wired | Nonempty wired_in with repo and path | None |
| proven | proof_receipt with command, after and verified_at | None |
| cut | cut_reason and graveyard_ref, plus matching ledger record | Terminal |

Forward moves take one step. Any live stage may move to cut. Call `validateStageTransition(from, to)` when updating a record.
Directory validation checks current evidence and duplicate IDs. It cannot infer previous states from a single snapshot.
TTL starts at `stage_entered_at` or `created_at`. Set `ttl_days` to a positive integer to override it.
Ordinary edits never renew a deadline. Record a renewal with `"renewal":{"at":"2026-01-10T00:00:00Z","reason":"Waiting for a second run"}`
and advance `updated_at` accordingly. Clear the renewal on promotion.

Put `graveyard.jsonl` in the catalog root, or the directory preceding the first wildcard.
Each line requires `id`, `cut_reason` and `graveyard_ref` matching its cut shard.
Optional `title`, `pillar`, `sub_pillar` and `kind` keep a historical record filterable after archival.
Reusing a buried ID fails validation.

`query` accepts a directory, quoted glob or `--dir PATH`. Combine `--pillar`, `--sub-pillar` (including descendants),
`--kind`, `--stage`, `--text`, `--stuck` and `--urls-only`. Add `--summary` for text. JSON is the default.
Expired entries remain searchable. Malformed inputs return errors and exit nonzero. For repeated lookups,
call `buildIndex(path, nowMs)` once and reuse its `query(filters)` method. The query timing excludes Node startup.

## Audit

`audit`, `check-pins`, `check-orphans` and `check-placement` read `wiring-gate.config.json` by default.
Pass `--config PATH` to choose another file. Paths resolve relative to that file.
Omit an entire section to disable it. An empty config, unknown key, missing required input, malformed record or failed check exits nonzero.
The audit receipt contains `ok`, configuration `errors` and results under `checks`. Only use trusted, reviewed config patterns.

```json
{
  "shards": "catalog",
  "pins": {
    "latest": "v2.0.0",
    "history": ["v2.0.0", "v1.9.8", "v1.9.7"],
    "max_drift": 0,
    "consumers": [
      { "path": "app/kit.lock", "json_path": "kit.version" },
      { "path": "app/.github/workflows/*.yml", "regex": "uses: example/kit@([^\\s]+)", "max_drift": 1 }
    ]
  },
  "orphans": {
    "packages": ["engine/packages/*"],
    "consumers": ["app", "engine/bin"],
    "pending": [{ "package": "engine/packages/pool", "shard": "bedrock.ci.pool" }],
    "limit": 0
  },
  "placement": {
    "rules": [{ "repo": "app", "forbidden": "industry/**/ci-*.ts", "belongs_in": "bedrock" }],
    "pairs": [{ "left": "engine", "right": "app", "include": "src/**/*.ts", "by": ["basename", "hash"] }],
    "ratchet_limit": 0
  }
}
```

- Pins use dotted object keys or the first capture of every regex match. Each consumer must yield a pin.
  Supply newest-first release or SHA history to measure lag across branches or version lines.
  Without history, exact equality and numeric patch distance within a single major/minor line are supported.
  Unlisted, incomparable and ahead pins fail even with a positive limit.
- Orphans count distinct external files referring to a package by name or path. Names come from package manifests or directory basenames.
  The scanner recognizes literal JS/TS imports, exports and require calls, shell scripts, package scripts and workflow run/uses steps.
  This is static evidence. Computed imports, shell expansion and YAML aliases need explicit literal callers.
  A live pre-wired shard with the same ID as the package name or an explicit `pending` mapping can exempt an unused package.
  Remove pending mappings when promoting. Scans skip symlinks, `.git`, `node_modules` and `.out`.
- ADR-0031 places general code checks in Bedrock. Declare forbidden path globs for each repository and optionally a `content_regex`.
  Duplicate pairs count each left/right file pair once, including same-name files with different bytes and renamed byte copies.
- Limits default to zero. To retire existing debt, copy reviewed `findings` into `baseline` in the corresponding section,
  set the limit to that count, then commit smaller baselines and `next_limit` values as debt falls.
  A numeric limit alone bounds the count. A baseline also rejects a new violation that replaces an old one at the same count.
