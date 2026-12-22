# ADR-007 · One kit; skills are named, never copied

Adopted 2026-12-22 in two releases: 2.31.0 adds skills by name, 3.0.0 deletes the copying kit.

## The problem

Two kits shipped from this repo. `siso-kit` stamped gates, hooks and CI and wrote `kit.lock`. `siso-agent-kit` copied skill
folders into each client three times (`.claude`, `.codex`, `.agents`) and wrote `agent-kit.lock`. The copies had three faults:

- **Agents rarely opened them.** 14 of the 17 copied skills carried `disable-model-invocation: true`, which hides a skill from
  Claude. That flag is right for a person's own slash commands and wrong for a skill an agent must find.
- **They went stale quietly.** One client sat 18 minor versions behind while its daily integrity check passed, because the
  check compared the copy with a stored setting, not with the newest release.
- **They cost space and review.** One client carried 371,160 bytes of duplicates against its repo size cap.

## The decision

A client names its skills in `kit.lock` (`params.skills`). The stamped `AGENTS.md` shows one line for each, saying when to use
it. `node .agents/siso-kit.ts skill <name>` prints the skill from the pinned kit with every kit path filled in. There is one
lock, one version and one copy of each skill per machine.

A skill is on offer once its `skill.json` has a `when` line. That line promises the skill works outside this repo, and a test
checks that every kit path it prints exists.

## Staying current

The old check compared a client's pin with a version someone set by hand. In three clients that
setting was 7 or more minor versions behind 2.30.0, and every check was green. Now nobody sets it:

- **A release tags itself.** Once main passes the whole tree and the version has its certification record, CI adds the tag.
- **Each client asks once a day.** The stamped `kit-freshness` job compares the pin with the newest tag and fails when it is
  two or more minor releases behind. It never runs on a pull request: a release here must not turn an unrelated change red.

## What was measured

Fresh Claude and Codex agents got tasks that needed one skill, or none. "Opened" means the agent read the right skill.

| How the client offers skills | Claude | Codex | Opened when not needed |
|---|---|---|---|
| Copied folders, as shipped | 2 of 6 | 3 of 6 | not tested |
| Copied folders, flag removed | 6 of 6 | 4 of 6 | not tested |
| One line each, first trial | 6 of 6 | 6 of 6 | not tested |
| One line each, 2.31.0, five skills named | 9 of 10 | 9 of 10 | 0 of 12 |
| One line each, 3.0.0, ten skills named | 10 of 10 | 10 of 10 | 0 of 8 |

The last two rows used other tasks than the first three, so compare them loosely. The last row is `evals/skill-opening.ts`; its
Codex half is a second run, because 3 of 14 runs in the first hit the time limit on an overloaded machine. Gemini was not tested.

## What was rejected

- **Copies with the flag removed.** They work for Claude but still go stale, triple the files and need a second lock.
- **Links into the pinned kit.** A fresh clone or CI run has no kit yet, so every link is broken until something fetches it.
- **An outside package manager.** The strongest ones still write files into each repo, and none of them runs our gates.
- **CI reading the engine commit from `kit.lock` when it runs.** A pull request could then choose the code that judges it. The
  commit stays written in each workflow, and `sync` rewrites it there.

## What would prove this wrong

Run `node evals/skill-opening.ts`. It names every offered skill in a small repo, gives fresh agents one task for each and four
that need none, and fails when an agent opens the right skill less than 8 times in 10 or a needless one more than 1 time in
10. If it fails, or the Skills section passes the 4,096-byte cap on `AGENTS.md`, the list needs grouping or search.
