# Check existing evidence without another tracker

Prefer the project's own receiver test. When evidence is scattered, project its existing manifests into temporary JSON locally. Use opaque IDs and keep content out. Run the commands from this skill directory. The helper is read-only and never dispatches, accepts delivery or grants permission.

## Did the result cover the original promise?

Freeze the requirements before work. For example, a goal file can contain

```json
{"outcome":"export","version":"v2","owner":"operations","revision":"r4","required":["normal","retry"],"controls":["stability"]}
```

The independent receiver report uses the same binding. Each row needs a case ID, a status and a nonempty reference. Status can be pass, fail, skipped, waiting or unknown. Include the named controls in the same decision, keeping their counts separate from delivered cases.

```json
{"outcome":"export","version":"v2","owner":"operations","revision":"r4","checks":[{"id":"normal","status":"pass","ref":"batch-a"},{"id":"retry","status":"waiting","ref":"job-2"},{"id":"stability","status":"pass","ref":"batch-a"}]}
```

```sh
python3 scripts/check_handoff.py cases goal.json report.json --receiver-sha256 "$TRUSTED_DIGEST" --pending jobs.json
```

Get the digest from the independent verifier or a trusted receipt index. Never calculate it from an untrusted submission to satisfy this check. Matching bytes cannot prove that a verifier is honest, that every reference resolves, or that two cases tested equivalent conditions. Inspect the source. One real receipt can cover several cases.

For a waiting row, use the job or subscription ID as its reference. The optional jobs file must come from a fresh runtime observation and contain the same four binding fields plus `"pending":["job-2"]`. A missing match flags the wait for immediate reconciliation. A matching ID alone cannot guarantee a future return. Positions in the output start at one in required order, then control order.

Exit 0 means matching coverage and the supplied receiver digest (`decision: "receiver-match"`, `effects_checked: false`, with `required` and `controls` counted separately). Without a digest a structurally complete report exits 1 (`check-receiver`). Older diagnostics that need only structural coverage must explicitly use `--coverage-only` (`inspect-receipts`, which still exits 1 if `goal.json` declares `effects` or `guardrails`). Exit 1 means unresolved, exit 2 means invalid, stale or mismatched input. Every mode keeps `outcome_verified: false` and leaves final acceptance to the project verifier.

## Did the change actually improve the paired workload?

Coverage alone cannot prove benefit. Freeze optional `"effects"` (strict improvements on `required` cases) and `"guardrails"` (no-regression bounds on `controls` cases) in `goal.json` before work. The independent receiver report must include `"goal_sha256"` equal to the SHA-256 of the exact `goal.json` bytes; whenever a receiver report carries `"goal_sha256"`, editing or stripping `effects` after the run exits 2. Never compute `"goal_sha256"` or `--receiver-sha256` from an untrusted submission.

Allowed `effects` keys are `value`, `upkeep`, `cool`, `flex` and `society`:

- `value`: a real beneficiary's measured result.
- `upkeep`: total maintenance cost across the paired workload (count all writes or steps).
- `cool`: voluntary repeat use while the prior path remains available.
- `flex`: unaided demonstration by a second person on a second valid input.
- `society`: observable improvement for affected people; requires a `"harm"` entry in `guardrails`.

Each spec in `effects` or `guardrails` requires `case`, `before`, `at_most` or `at_least` (`at_least > 0`), `sample` (> 0), `unit`, `scope` (`"field"` or `"rehearsal"`), and a predeclared `workload`: either a stratum-count map summing to `sample` (all counts > 0) or a unique case-ID list of length `sample`. Bare counts, opaque names and raw hashes are rejected. `effects` require strict improvement (`at_most < before` or `at_least > before`); `guardrails` allow flat no-regression (`<=` or `>=`). One case cannot satisfy two specs, and a cool demo never offsets a missed obligation or guardrail.

Each referenced check row must pass and include `"observed"` with `before`, `amount`, `unit`, `sample`, `scope`, `before_workload` and `after_workload`. Missing, non-integer, mismatched baselines or shifted workloads return `"status": "unknown"` and exit 1 (`review-effects`, or `review-guardrails` when only guardrails are declared). When all declared effects and guardrails pass, the helper exits 0 with `decision: "effects-match"` (`effects_checked: true`) and lists remaining dimensions in `unmeasured`. Guardrails without effects exit 0 with `decision: "guardrails-match"`, `effects_checked: false` and all five dimensions in `unmeasured`. `scope: "rehearsal"` proves a rehearsal only, never field impact.

### Minimal runnable example (local fixture)

```sh
tmp=$(mktemp -d)
sha256_file() { python3 -c 'import hashlib,sys;print(hashlib.sha256(open(sys.argv[1],"rb").read()).hexdigest())' "$1"; }
cat >"$tmp/goal.json" <<'EOF'
{"outcome":"upkeep-demo","version":"v1","owner":"ops","revision":"r1","required":["update"],"controls":["repeat"],"effects":{"upkeep":{"case":"update","before":15,"at_most":4,"unit":"writes","sample":13,"scope":"rehearsal","workload":{"home_a":6,"home_b":7}}},"guardrails":{"repeat_drift":{"case":"repeat","before":0,"at_most":0,"unit":"writes","sample":13,"scope":"rehearsal","workload":{"home_a":6,"home_b":7}}}}
EOF
goal_sha=$(sha256_file "$tmp/goal.json")
cat >"$tmp/report.json" <<EOF
{"outcome":"upkeep-demo","version":"v1","owner":"ops","revision":"r1","goal_sha256":"$goal_sha","checks":[{"id":"update","status":"pass","ref":"fixture-1","observed":{"before":15,"amount":4,"unit":"writes","sample":13,"scope":"rehearsal","before_workload":{"home_a":6,"home_b":7},"after_workload":{"home_a":6,"home_b":7}}},{"id":"repeat","status":"pass","ref":"fixture-1","observed":{"before":0,"amount":0,"unit":"writes","sample":13,"scope":"rehearsal","before_workload":{"home_a":6,"home_b":7},"after_workload":{"home_a":6,"home_b":7}}}]}
EOF
report_sha=$(sha256_file "$tmp/report.json")
python3 scripts/check_handoff.py cases "$tmp/goal.json" "$tmp/report.json" --receiver-sha256 "$report_sha"
rm -rf "$tmp"
```

In production runs, never hash an untrusted submission locally; get `goal_sha256` and `--receiver-sha256` from the independent verifier.

## Is there other work?

```sh
python3 scripts/check_handoff.py queue report.json --tree "$REVISION"
```

The optional Bedrock adapter reads both full and shortened human lists. Use `human_total` and `human_not_shown` to recover any missing obligations from the source. Hold only the affected work. A queue cannot prove a product outcome, so this mode returns 1 for any valid report and 2 for invalid or stale input.
