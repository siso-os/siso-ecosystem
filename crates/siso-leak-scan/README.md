# siso-leak-scan

Offline Rust shadow of Bedrock's OSS check. Git is required for committed snapshots and history. The scanner never executes Node or package managers. Run these commands in the crate directory.

~~~sh
export PATH="$HOME/.cargo/bin:$PATH" CARGO_TARGET_DIR=/tmp/siso-leak-scan-target TZ=UTC
cargo test --release --locked --offline
cargo build --release --locked --offline
"$CARGO_TARGET_DIR/release/siso-leak-scan" --tree ../.. --json
node --test ../../bin/siso-oss-check-native.test.ts
~~~

For static Linux builds, install the matching Rust musl standard library first. For example, on Linux x64 run the following offline build.

~~~sh
CARGO_PROFILE_RELEASE_LTO=true CARGO_PROFILE_RELEASE_CODEGEN_UNITS=1 \
  cargo build --target x86_64-unknown-linux-musl --release --locked --offline
~~~

Use any of the following modes. Exit 0 means clean, 1 means findings and 2 means usage, configuration or scan failure.

* `--tree DIR` reads committed HEAD at a Git root. It walks files and reads symlink targets without following them in plain directories.
* `--git-history DIR` checks the snapshot plus all reachable commit identities, messages and added hunks. A positional directory also enables history for a Git root.
* `--repo DIR --git-range BASE..HEAD` checks messages, identities and added hunks in the range. `--private-paths BASE..HEAD` checks names touched by the range, including deletions.
* `--deny-file FILE` is repeatable and also reads `SISO_OSS_DENY_FILE`. Missing or empty files fail closed. Use `--require-deny` to require a policy when none was specified. Place policies outside the repository. Only history findings can be excused by matching `FAIL` lines in `--accept FILE`.
* `--cache-dir DIR` opts into snapshot caching. Use a trusted, local, untracked directory. The cache stores the rendered report and status, including failures. SHA-256 detects corruption but does not authenticate the writer. Changes to the resolved revisions, rule sources, tables, options, exclusions or policy invalidate the result. Shallow history bypasses caching.
* `--json` emits the reference report schema. The shadow test compares complete reports and measures cold runs plus median warm timings. Set `SISO_LEAK_SCAN_BIN` to test a prebuilt executable.

Plain deny terms have Unicode boundaries and optional whitespace, dots, underscores or hyphens between words. The regex engine supports grouping, alternation, classes, anchors, word boundaries and bounded or unbounded repetition. Unsupported constructs such as lookaround and backreferences fail closed. Unicode mappings are generated per scalar, so combining sequences can differ from JavaScript whole-string normalization. Run `node generate.mjs` with the reference runtime to refresh the checked-in mappings and license catalog after upstream changes.
