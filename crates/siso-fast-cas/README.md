# siso-fast-cas

Store immutable SHA-256 objects and validate v2 test receipts. Build on Linux or macOS with Rust 1.95 or newer. Run these commands from this directory.

~~~sh
CARGO_BUILD_JOBS=2 cargo test --locked
CARGO_BUILD_JOBS=2 cargo build --locked --release
bin=../target/release/siso-fast-cas
export SISO_TEST_CAS_DIR="$(mktemp -d)"
"$bin" put Cargo.toml
digest=$(sha256sum Cargo.toml | cut -d' ' -f1)
"$bin" verify "$digest"
"$bin" get "$digest" "$SISO_TEST_CAS_DIR/copy"
cmp Cargo.toml "$SISO_TEST_CAS_DIR/copy"
~~~

Pass `--cas-dir DIR` to override the environment. The CLI writes a JSON receipt to standard output. Exit 0 indicates success, 1 indicates failed verification or incomplete batch coverage and 2 indicates invalid usage or I/O failure.

## Objects

`put` hashes the bytes written to a temporary file in the store, syncs the file and publishes it without replacing an existing object. Concurrent writers of the same content verify the winning object. Objects live under `objects/<digest>` with lowercase SHA-256 names.

`verify` and `get` check the content against the requested digest. Violations are `missing`, `not-regular` and `hash-mismatch`. A failed verification leaves existing bytes untouched. A successful `get` publishes the verified copy only if the destination is unused. Use a trusted store directory.

## Receipt batches

~~~sh
../target/release/siso-fast-cas verify-cas --cas-dir cache --repo . --batch-json batch.json
~~~

Each batch is a JSON array of objects with a `file` and a lowercase SHA-256 `prekey`. The verifier checks `v2/<prekey>/<digest>.json` and the secondary store under `more/`. It validates the exact passing header and SHA-256 of the manifest bytes before checking observed inputs. It shares computed digests across parallel work. Use `RAYON_NUM_THREADS` to limit concurrency.

The optional `--env-json FILE` supplies a string map in place of the process environment. Supply `--home DIR`, `--bedrock DIR` and `--pool-key KEY` when referenced. Only verify receipts from trusted producers. Manifests can reference absolute machine paths. A content digest does not authenticate the producer.

The report separates `hits`, `misses` and `fallbacks` and counts computed digests. Recheck glob-dependent fallbacks with the originating runner. Never skip a test on a miss or fallback.
