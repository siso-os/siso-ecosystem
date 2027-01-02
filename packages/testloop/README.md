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

# Running test files without a process each

Three runners replace `node --test` per file. All take repo-relative files and return the same
result per file: `ok`, `counts`, `errors`. A skip, a todo or a file with no test is red.

From a shell, `siso warp-test --batch FILE...` runs a pure batch. Use `--isolate` or `--warm` for the
other two, or `--why` to see what keeps a file out of the batch.

```ts
import { runIsolated, runPureBatch, warmPool } from '@siso/ecosystem/testloop';

const batch = await runPureBatch({ root, files }); // batch.ok, batch.results, batch.purity
const results = await runIsolated({ root, files });

const pool = warmPool({ root, size: 4 });
await pool.runAll(files);
pool.close(); // waiting workers keep the process alive
```

| Runner | Use it for | Isolation |
| --- | --- | --- |
| `runPureBatch` | A whole suite | Files proven pure share processes. Every other file runs alone. |
| `runIsolated` | Files that keep module state but leave globals alone | One process. Each file gets its own copy of every repo module. |
| `warmPool` | An edit loop, or files that change anything | A process per file, booted before it is needed. |

**Pure batch.** `scanPurity(makeGraph(root), files)` reads every module a file loads and says why a
file is not pure, by file and line. It fails closed: a package import, a file write, a timer, the
clock, a computed import or module state all send the file to its own process. It trusts types that
say `readonly`, `Readonly<...>` or `as const`, so a cast that writes through one goes unseen.
`pure-sentinel.ts` watches each shared process and fails a leaked environment value, folder, global
or timer under the name of the file that leaked it.

**Module isolator.** The query `?siso_iso=<n>` on a module's address makes the copy. Packages under
`node_modules` stay shared. `require()` of a repo module cannot be copied, so it fails with the name
of the file that asked. Changes inside a builtin, such as `Math.random = ...`, are not detected.

**In `siso-test`.** Files that must run alone get warm workers by default when nothing traces them, as in `--trace=off` and `npm run test:cold`.
`--no-warm` or `SISO_TEST_WARM=0` starts `node --test` for each instead. Traced runs and runs with a service always do. The exit code,
exit hooks, late errors and stray rejections of a worker count as they do under `node --test`, and the file sees the same arguments, flags and
globals. Do not expect a faster suite: all
708 files took 994 s warm and 1,000 s cold (Node 24.22.3, two cores), with the same verdict and counts for each. 16 short files used
8.9 s of processor time against 9.6 s (medians of ten, Node 22). A worker saves waiting for Node to start, which is little when every core already has work.

**Warm pool.** A worker runs one file and ends, so a crash, an early exit or a blocked thread costs
that file only. `timeoutMs` (30 s by default) limits each test. A blocked worker is killed 5 s later.

# Auditing what a selector skipped

A changed-files selector is trusted only while a sample of what it skipped keeps passing.
`shadowSample(skipped, headSha)` picks 500 basis points (5% [DERIVED: 500 / 10000]) of the skipped tests, seeded by the head commit: a rerun of
one head audits the same files, a new head audits others. `shadowCanary(sample)` splits off ceil(n/8) of them to run with
every cache off. `judgeShadow(plan, runs)` fails the run on any false skip, names a cache gap when a canary file holds a
verified receipt but fails fresh (the observer missed an input), and counts a sampled file that never ran fresh as red.

```ts
import { judgeShadow, shadowCanary, shadowSample } from '@siso/ecosystem/testloop';

const plan = shadowCanary(shadowSample(skipped, process.env.GITHUB_SHA ?? headSha));
// run plan.canary with the cache off, plan.cached normally, then:
const verdict = judgeShadow(plan, runs); // verdict.ok, verdict.lines
```

# Strict observed-input cache (Linux and macOS)

`observed-cas.api.ts` keys a test file's pass on what its process tree was seen to read, in pure JS with no kernel tracer.
Start each test process with `observerEnv({ obsDir })`: it adds `NODE_OPTIONS=--import=observe-hook.ts`, which records every
module, read, stat, listing, glob and env name with its digest at that moment, and follows node children. Then
`aggregate(readObsLogs(obsDir).logs, { root, file, env })` gives the manifest, or the reason there is none: a write outside the
test's own `mkdtemp` dirs, a shell or other program, a lost child log, a socket to anything but its own server, DNS past
localhost, or an input that changed during the run. `recordReceipt(dir, prekey, manifest)` stores a pass;
`lookupReceipt([dir, trunkDir], prekey, file, { root, env, cur })` reuses it only when `manifestHolds` re-digests every input
the same. `manifestHolds` fails fast: environment first, then inputs already digested in this lookup, then the test file itself.

From the shell: `siso observed-test [--store DIR] [--trunk DIR] [--shadow SEED] FILE...` runs each file as `node FILE` under the
recorder, skips a file whose receipt holds, and records a pass the recorder vouches for (receipts in `.out/observed-cas`). With
`--shadow <head sha>` it also runs the shadow sample of the cached files fresh and exits 1 when one fails.

# Partitioned UI suites

`surfaceUses(config, files, read)` and `surfaceTestsFor(config, uses, changed)` say which of a UI suite's test files a change can
reach, counting quoted paths, built names (`./styles/${name}`), the `@/` alias and workspace package exports as uses; a change
the map cannot bound returns null and everything runs. `definePartition(parts, rules, fallback)` splits the suite into parts
with one runner test each, and `shortParts` leaves parts the change does not reach for main. `partsBelowFloor`,
`browserRegistration` and `askedTests` keep a part from running nothing and staying green.

From the shell: `siso screen-impact --suite web --base origin/main [--alias DIR] [--package NAME=DIR]` prints the reached tests,
one a line, or `ALL`.
