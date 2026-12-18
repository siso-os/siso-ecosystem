# ADR-004: Parallel Landing and 3-File Auditor DX
Status: Accepted | Date: 2026-12-10

## Context
N agents in parallel worktrees each pass CI on their own branch. Their merge can still break trunk (a semantic conflict),
or one agent can damage another's shared checkout. Reviewers and auditor agents pay O(repo) tokens to check an O(slice)
claim. Throughput scales with agents only if landing stays green and auditing stays cheap.

## Decision
- One agent, one worktree, one declared write scope. A write outside the scope is refused before the tool runs.
- Shared-checkout damage is refused: force-push to a trunk, `reset --hard`, `stash`, `add -A`, killing another agent's
  process.
- Landing is serialized: trunk only moves through a queue that re-runs Clock A (ADR-002) on the REBASED tree. Speculative
  batches have k <= 4. A red batch is bisected and only the culprit is ejected.
- A PR lands only with a fresh receipt whose inputs hash matches the rebased tree (wall 7).
- A slice is 3 files: `<name>.api.ts` (the door), `<name>.core.ts` (pure: no clock, randomness or I/O), and
  `<name>.test.ts`. An optional `RUBRIC.md` is its done-list.
- Auditor contract: a claim about a slice is verified from those 3 files, `npm run ctx <slice>` and the receipt.
  Nothing else is needed.
- Repo-level auditor entry: `BEDROCK-STATUS.json` (<= 400 bytes: version, grade100, inner-loop bench p50s, lint
  budget, skill count, how to update), `REPO-MAP.md` and `corpus/corpus-index.json` are generated, never hand-edited.
- A PR that changes more than 1 slice door must be split, unless it is a codemod that carries its generator receipt.

## Enforcement
- `packages/fleet/scope.ts`, `leaf-guard.ts` and `dispatch-preflight.ts`: an out-of-scope write fails
  `packages/fleet/fleet.test.ts`. [exists]
- `.agents/hooks/command-guard.ts` `worktree-guard`: refuses trunk force-push, `reset --hard`, `stash` and `add -A`.
  Its fixtures sit in the enforcement plane, so the flywheel stamp shows every change to them. [exists]
- `bin/siso-land.ts` (merge-queue driver over `git worktree`): rebases, runs `npm run verify` and
  `npm run prove -- --check`, and fast-forwards trunk only on exit 0. Planted fixture: two branches that are green alone
  and red together must not both land. Test: `bin/siso-land.test.ts`. [new (planned): not built yet]
- `npm run scaffold:slice <name>` stamps the 3 files. The `slice-layout` gate (`rules.json`) refuses deep imports and
  impure `*.core.ts`. [exists]
- `packages/gates/v2` gate `door-fanout`: counts the `*.api.ts`/`index.ts` files changed in a PR and fails at > 1 unless
  the PR has `codemod-receipt.json`. [new (planned): not built yet]
- `node bin/siso-sync-meta.ts [--check]` regenerates (or, with `--check`, exits 1 naming) each stale auditor file;
  the index re-reads every corpus file's bytes and sha256. [live, v2.4.0]
- Bench row `ctx-slice`: `npm run ctx <slice>` <= 1024 tokens (ADR-002). [new (planned): not built yet]

## Deletion / Sunset Trigger
- The forge's native merge queue supports required checks on the rebased tree plus speculative batching: delete
  `bin/siso-land.ts` and keep its planted-conflict fixture as a queue-config test.
- A blinded eval (ADR-003 receipt) shows auditor accuracy reading raw files >= accuracy with `ctx`, at <= 1.2x tokens: [DERIVED: threshold set by this ADR]
  delete the `ctx` generator.
- Agents write only through scoped sandboxes (`packages/host` cap-box) by default: delete the `command-guard`
  worktree-guard, because the sandbox makes those commands impossible.
- The `door-fanout` gate fires 0 times in 90 days: demote it to Clock B (ADR-001).
