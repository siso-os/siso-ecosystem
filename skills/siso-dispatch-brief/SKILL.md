---
name: siso-dispatch-brief
description: Write a worker dispatch brief that builds and cannot burn tokens silently - a landing deliverable, an explicit model and effort, only Opus writing code, a return contract, a stop bound, a constraints line, no fan-out or session-reuse poison - lint it with brief-lint.py before sending, then confirm delivery by reading the target back (with the agent, stranded, or unreachable). Use before handing any task to another agent, pane or headless worker.
reviewBy: "2027-03-09"
disable-model-invocation: true
---

# siso-dispatch-brief

A brief is a contract, and sending it is a lossy channel. Lint the brief, send it, then read it back. Exit 0 only
when the message is with the agent. Corpus atoms S11-K07 and S11-K08 in
`$FLEET/corpus/strata/11-design-system-and-universal-knowledge.json` hold the evidence.

## 1. Write the brief (one task, one worker)

```text
TASK: <stable id, e.g. T-0412>
GOAL: <one sentence: the outcome, not the steps>
MODEL: claude-opus-5-5, effort: high
TEAM: only Opus writes code; Haiku and Sonnet read, scout and check
CONSTRAINTS: read-only on <paths>; write only <paths>; no new deps
DELIVERABLE: <merged PR | deployed change | measured proof>
RETURN: <exact output shape or result path>, first line PASS or FAIL
STOP: after <N> turns or <M> files, or when <completion condition> holds
VERIFY: <the command whose output proves it>
```

A brief builds by default: the work lands as a merged PR, a deployed change or a measured proof. A read-only audit or
research brief says so with a line `MODE: research` in place of `DELIVERABLE:`. Name the model and the effort.

Only the dispatcher fans out. A worker never spawns workers. An unrelated follow-up gets a fresh worker and its
own brief; a continuation carries `CONTINUES: <same TASK id>`.

## 2. Lint it before it costs anything

`brief-lint.py` in this skill's folder is the one canonical lint (stdlib Python; rules and ids in its docstring).

```sh
LINT="${FLEET:-$PWD}/skills/siso-dispatch-brief/brief-lint.py"
python3 -I "$LINT" brief.md            # or: ... | python3 -I "$LINT" -
```

`FAIL <rule-id>` rejects with exit 64: return-contract, stop-bound, fan-out-poison, reuse-poison, continues-match.
`WARN <rule-id>` advises with exit 0: constraints, size, no-landing, model-effort, opus-writes. Fix warnings before
sending. `--warn-only` or `BRIEF_LINT_WARN=1` turns failures into advice; a dispatcher never uses it to send a brief.

## 3. Preflight the target

Verify the target checkout and expected revision with `checkDispatchPreflight` from the fleet package. For builds,
supply `capacity: { jobs, diskGiB, ramGiB }` using observed incremental peaks per worker. The first required path
selects the build volume. Set `capacity.binary` to the absolute install path if the target lacks `siso-disk` on PATH.
This opt-in check runs on the target in the same remote call. Recheck before each batch.

```sh
# On the target with Disk OS 2.7+, e.g. three workers at the supplied per-worker peaks
siso-disk capacity --path . --jobs 3 --disk-gib 2 --ram-gib 1 --json
```

On exit 3, reduce to `data.jobs_fit` and recheck, or defer if zero. A missing probe means capacity is unknown.
Keep raw telemetry local. Record the decision and worker count with the task. A check does not reserve memory or disk.

For macOS browser jobs, also check the temporary volume. Chrome can create a code-signing copy of its app bundle
on each launch. Use measured incremental peaks from an isolated run. Count only actual free space toward the floor.
Logical clone sizes and expected cleanup earn no extra capacity. If either check fails, hold the batch.

```sh
siso-disk capacity --path "${TMPDIR:?}" --jobs "${JOBS:?}" \
  --disk-gib "${BROWSER_PEAK_DISK_GIB:?}" --ram-gib "${BROWSER_PEAK_RAM_GIB:?}" --json || exit $?
```

Close each browser the worker owns through its normal shutdown API. Leave other workers' browsers and profiles alone.
Compare the next free-space reading and the count of leftover copies to the pre-launch baseline.

## 4. Send, then read back (three exit states)

| Exit | Meaning | What you do |
|---|---|---|
| 0 | with the agent: a turn started, or it is mid-turn and the input is queued | record the dispatch |
| 2 | stranded: text still at the prompt and nothing running | read the pane, clear, resend once |
| 1 | unreachable | route to another worker; never hand the owner a command |

Rules that came from lost dispatches:

- Clear the input line with a raw kill-line byte (0x15) sent as text; key-name spellings were silently ignored.
- Type and submit in one step. A bare Enter sent later re-renders the text and only looks sent.
- "No turn start within N seconds" is not a failure on its own: a busy agent queues input. Read the screen first.
- Prefer a substrate that returns an observed submission receipt; replay the receipt instead of sending twice.

## 5. Hand back

One line per dispatch: TASK id, target, exit state, and the RETURN path you will read. Read the RETURN, not the
worker's summary, before you call the task done.

## Do not

- Put more than one task in a brief, or reuse a session for unrelated work.
- Dispatch a brief that failed lint by switching the lint to advisory.
- Count a dispatch as sent because the send command exited 0.
- Hand code writing to Haiku or Sonnet, or mark a build task `MODE: research` to skip its deliverable.
