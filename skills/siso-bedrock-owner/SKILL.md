---
name: siso-bedrock-owner
description: Owner cockpit for siso-ecosystem (Bedrock) - walls, the fix loop (`node bin/siso.ts ship`, about 45 s to main), when a change is a release instead, and what to reject. Load before changing or shipping Bedrock.
reviewBy: 2027-03-09
disable-model-invocation: false
---

# Bedrock Owner

Owning `siso-ecosystem` (Bedrock): deterministic gates, scanner, test cache, sandbox, healer, shadow/contract/equivalence
checks, DB harnesses, formal specs, DST, kit stamper, corpus canon, skills and the standardized pack contract. The agent
stack is the judgment layer beside it; private notes go to the cold vault (`siso-bedrock-vault`).

## Walls

- Never edit a client repo owned by its product thread. Never commit a client name, secret, email or personal path here:
  the OSS check and the private deny list catch them.
- Commit as the worktree's configured identity (`siso-ecosystem <ecosystem@localhost.invalid>`); never force-push.
- Heavy runs (cold suite, mutants, the flywheel router) go to a build host, never the laptop.

## The fix loop (most changes)

```sh
npm run ctx <slice>                       # the slice's doors, signatures and tests
node bin/siso.ts ci preflight --mode plan # inspect fast PR workflow gates before running
npm run check:fast -- <files>             # typecheck, lint, ast-grep, sibling tests
node bin/siso.ts ci pr-bench --replay 15  # measure selector fallback reasons and recall
git commit ...                            # the fix
node bin/siso.ts ship                     # re-proves stale receipts, verify:push + OSS
git push origin HEAD:<branch>             # then a pull request: the merge queue re-runs the walls on the merged commit
```

A fix outside the enforcement plane rides the current version: no bump, no certification, no cold suite on the laptop.
Export `SISO_OSS_DENY_FILE` (the private term list, kept outside the repo) so ship's OSS check loads it.

## A release (enforcement change)

A change to enforcement code (`PLANE_PATHS` in `packages/teeth`, minus `docs/`) merges like any other and carries no version. Put
`Release: minor` on a line of its own in a commit message when it adds a check; everything else is a patch.

1. After it lands, a job opens one release pull request for all that landed since the last tag: `node bin/siso.ts release due` says
   what that is, and `release patch` or `release minor` makes it by hand if the job is down.
2. The merge queue certifies that exact commit in about 10 minutes and refuses it if anything fails. There is no record to commit.
3. `main` tags and publishes the version by itself, from the evidence the queue made. Repos follow tags, so nothing reaches a
   client before that.

## Pick it up again

1. Read `GOALS/BEDROCK.md`: what it is, where it stands, and which steps still need somebody.
2. `node bin/siso.ts release due` says what landed and is not out yet. `siso-kit-rollout status` (in `siso-os-live/bin` on the host that
   runs it) says which repo waits for what. A repo that says `held` or `owner` needs a look first.
3. `node bin/siso.ts ask --next` lists the questions, the weakest and most needed first, each with something to try.
4. Try it on agents before you believe it (skill `blinded-eval`): one ticket, five agents with and five without, a scorer they never see,
   and the rule for winning written down first. S19-057 to S19-062 in `corpus/strata/19-agents-at-work.json` show how, and what went wrong.
5. Land it as a check with a planted mistake, or as a line on `GOALS/map/` with its proof. Then take the next one.

What these trials taught, so that nobody pays twice:

- Knowledge that waits to be asked for changed 1 ticket of 24. The same knowledge as a check changed 12.
- Agents mend the examples a check shows and leave the rest. Ask for something that is one line to follow.
- One false accusation and they stop obeying. Run a stricter check on many programs that are right before it goes out.
- Give a judge one thing at a time, and a fake it must catch.

## Compounding loop

1. **Rate before building:** score the 10 pillars from live receipts and probes on disk; work the lowest-scoring
   high-leverage pillar rather than polishing strong gates.
2. **Delete first:** name what each change retires. A slice over its byte budget drops the gates tier below T3. The total
   line budget no longer blocks a change (`enforceSourceLines: false` in `shape-budget.json`).
3. **Standardized pack over bespoke apps:** generalize proven primitives (EDG domain compiler, integer money ledger,
   capability RBAC, idempotency outbox, fail-closed cost cap, pack contract) so an agent enters a new industry from one
   verified seed.
4. **Distill canon into checks:** principles in `corpus/CANON-PILLARS.json` earn their keep as gates, pack templates or
   falsifiable God Questions (`GQ-023` cost per accepted change).
5. **Prove on real hardware:** each release's `docs/flywheel/RUN-<version>.json` goes into the vault with matched
   before/after benchmarks in `packages/radar/benchmarks.json`.

## Reject

- A gate or ledger without a planted-bug killing test and a deletion or hygiene rule.
- Unverified vendor multipliers (run `bin/siso-unsourced-numbers.ts`).
- A lesson left as prose once a check in this repo can enforce it.
- A version bump, flywheel run or local cold suite for a fix outside the enforcement plane.
