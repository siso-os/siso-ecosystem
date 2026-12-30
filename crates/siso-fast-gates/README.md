# siso-fast-gates

Run static checks in a standalone Rust binary. The workers walk regular files in parallel and share each file's bytes across enabled checks. Configuration, lock metadata and document references may need separate reads. The walk skips symlinks and directories named `.git`, `node_modules`, `target`, `.next`, `dist` or `.out`.

From this directory, build and check a repository with Rust 1.95 or newer.

~~~sh
CARGO_BUILD_JOBS=2 cargo test --locked
CARGO_BUILD_JOBS=2 cargo build --locked --release
../target/release/siso-fast-gates --repo ../.. --threads 2 --json
../target/release/siso-fast-gates --repo ../.. --only doc-links,doc-gc --now 2026-01-15
node --test tests/parity.test.ts
~~~

The Node tests use Cargo to run the current crate and compare its findings with this checkout's document and sourcing checks. The Rust CLI runs independently. Exit 0 means clean, 1 means findings and 2 means an invocation, configuration or scan error. Human output includes timing. JSON contains sorted findings with relative paths, one-based lines and rule IDs. Pin the UTC date with `--now` to compare receipts across days.

## Repository policy

Place optional settings in `gates.config.json` at the repository root. The following example selects a production subtree, a migration directory, a host and a custom forbidden pattern.

~~~json
{
  "exclude": ["generated/**", "**/fixtures/**"],
  "production": ["src/**"],
  "liveHosts": ["prod.invalid"],
  "forbiddenPatterns": {"internal-marker": "RESTRICTED-[0-9]+"},
  "migrations": {"dirs": [{"dir": "changes", "numbering": "sequence"}]},
  "conformanceLock": "checks/LOCK.sha256"
}
~~~

Use repository-relative paths with forward slashes. Globs accept `*` and `?` within a segment and `**` across segments. Exclusions apply to all gates. Use `--only` with comma-separated IDs to select checks.

- `wildcard-barrels` finds anonymous JS and TS re-exports. An optional `wildcard-barrel-baseline.json` maps JSON-encoded triples of file, specifier and type-only flag to positive allowed counts.
- `no-prod-stubs` checks unfinished JS and TS code outside test and fixture paths. An empty production list selects all such paths.
- `live-host-wall` matches configured host literals in source and configuration files. Add comma-separated hosts through `SISO_LIVE_HOSTS`.
- `secrets` reports private key headers, likely credential assignments and line-based Rust regex matches. Give each pattern a lowercase name using letters, digits and hyphens. Custom patterns ignore their own configuration file. Receipts omit matching text. Review findings before treating them as leaks.
- `migration-collisions` checks SQL filenames in configured directories for duplicate prefixes, invalid names and sequence gaps. Choose `sequence` or `timestamp`. Use `allowGaps` and `pinnedDuplicates` for existing exceptions. `"discover": ["db/migrations"]` checks every folder with SQL files below the named one, without a row for each.
- `conformance-lock` reads the configured lock or a root `LOCK.sha256`. Each line holds a lowercase SHA-256 digest, two spaces and a path from the repository root or from the folder of the lock. Missing or excluded targets fail.
- `doc-links` checks local Markdown links and images, ignoring URL queries, fragments and remote destinations.
- `unsourced-numbers` flags ungraded claims in Markdown prose.
- `doc-gc` checks inbox metadata, expiry from the creation date, distillation references and permanent document line caps. An optional `doc-gc.baseline.json` uses schema `siso.doc-gc-baseline.v1` and an array of `entries` in `code path` form.

The default run includes document lifecycle checks when `DOC-GC-POLICY.json` exists and lock verification when a lock exists or is configured. Explicit selection requires the corresponding file. For example, use this policy to give notes a week before expiry.

~~~json
{
  "scope": {
    "inboxGlobs": ["notes/**"],
    "permanentAllowlist": [{"glob": "README.md", "maxLines": 200}]
  },
  "lifecycle": {"inboxTtlDays": 7}
}
~~~

## Migration numbers of open pull requests

Two branches can each take the next number, and each is clean by itself. `--queue` reads the open pull requests in landing order and reports every number that trunk, an earlier pull request or the same pull request already has. It exits 1 when there is one, with the next free number.

~~~sh
echo '{"queue":[{"pr":7,"files":["db/migrations/core/0012_a.sql"]}]}' > queue.json
siso-fast-gates --repo . --queue queue.json --json
~~~

The files of the checkout stand for trunk. Add `"trunk": ["path"]` to name them instead.
