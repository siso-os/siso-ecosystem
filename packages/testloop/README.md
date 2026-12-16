# Sharing green siso-test verdicts

With no configuration, `npm test` uses only the local cache. To share results through
[Cloud Storage's S3-compatible XML API](https://cloud.google.com/storage/docs/interoperability),
give the runner the following environment variables.

| Variable | Value for Google Cloud Storage |
| --- | --- |
| `SISO_R2_ENDPOINT` | `https://storage.googleapis.com` |
| `SISO_R2_BUCKET` | Existing bucket name, without a scheme |
| `SISO_R2_ACCESS_KEY_ID` | Access ID from the Cloud Storage HMAC key |
| `SISO_R2_SECRET_ACCESS_KEY` | Matching HMAC secret |
| `SISO_R2_PREFIX` | Optional shared path, defaults to `bedrock-cache` |
| `SISO_R2_REGION` | Optional [signing location](https://cloud.google.com/storage/docs/authentication/signatures#credential-scope), defaults to `auto` |

Inject the HMAC pair from the CI secret store. Keep it out of source, command lines and logs.
Use the same prefix for machines that trust each other's test results. Limit writes to trusted runners.
Pin the CI Ed25519 public key with `SISO_CI_SIGNER_PUB_FILE`. The publisher requires
`SISO_CI_SIGNING_KEY_FILE` and a push or schedule on the configured trunk in GitHub Actions.
The default signer ID is `ci-1`. Set `SISO_CI_SIGNER_KID` when using a different signer.

Set `SISO_CI_TRUNK_CAS_DIR` to use a local directory in place of R2. Keep it outside the checkout
and mount it read-only on PR runners. The store rejects symlinks, special files and directories
writable by group or others. Single proofs have a 4 KiB limit and manifests have a 4 MiB limit.

Multi-file suites and local stores use the signed `trunk` manifest by default. Set
`SISO_CI_MANIFEST_ID` to pin a different batch, for example a shard-specific ID.
An action ID is the SHA-256 of the repo-relative test path. Its input hash binds the runner,
platform, test settings, resolving fields, relevant environment and file contents including
execute bits. I/O suites use the portable whole-tree key. Opaque environment reads, volatile
effects and traces outside that key are ineligible for sharing.

The suite checks the signature once and looks up each action by name and input hash.
Missing, changed or failed actions run locally. When a batch is absent, a signed individual proof
can supply a green. Single-file R2 jobs without a manifest ID still publish individual proofs
in the background. A local hit needs no network. `npm run test:cold` bypasses both read caches.
