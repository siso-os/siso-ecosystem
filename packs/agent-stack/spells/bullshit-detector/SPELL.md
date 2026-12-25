---
name: bullshit-detector
school: cantrip
tier: T0-cantrip
description: Scan markdown, specs or a PR diff for unsourced multipliers, hype tells, agent-freezing phrases and proof claimed on mocks. No model tokens.
reviewBy: "2027-03-14"
disable-model-invocation: false
---

# bullshit-detector

Cast before a doc, spec or PR description leaves your hands. Deterministic, no model call, no tokens, under 50 ms of scan time. Implementation: `src/bullshit-detector.ts`, CLI: `bin/siso-bullshit-detector.ts`.

## Rules

| Rule | Flags |
|---|---|
| unsourced-multiplier | A bare `10x`, `100x`, `1000x` with no `[MEASURED:` or `[DERIVED:` tag on its line or paragraph |
| slop | Hype words, `delve`, `tapestry`, `in conclusion`, `it is important to note` |
| stop-word | Phrases that freeze an autonomous agent: `wait for approval`, `ask the user before`, `get sign-off before` |
| fake-tier | Proof claimed on a mock: `proven via mock`, `verified with fakeDb` |

Fenced blocks and inline code are skipped, so quoting a phrase is not claiming it.

## Cast

```sh
node bin/siso-bullshit-detector.ts README.md docs/ --json
git diff main | node bin/siso-bullshit-detector.ts - --diff
```

Exit 0 clean, 1 findings printed as file:line rule match, 2 usage or missing path.

## Fix, never silence

- Multiplier: measure it and tag the line, or state the base and the result in plain numbers.
- Slop: delete the sentence; keep the fact it was dressing.
- Stop-word: rewrite as a bound the agent can act within, with the one real gate named.
- Fake-tier: rerun the proof on a real artifact tier before claiming it.

## Counterspell

Falsifier: a planted unsourced multiplier, slop phrase, stop phrase or mock-proof claim passes clean, or clean prose is flagged. Covered by `test/bullshit-detector.test.ts`. Exit 1 on either.

## Done means

The scan exits 0 on every file you touched, or each remaining finding is a fact you chose to keep and tagged.
