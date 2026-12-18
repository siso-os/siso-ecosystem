#!/usr/bin/env python3
"""brief-lint: check a worker dispatch brief before it costs anything. Stdlib only; the one canonical lint.

  python3 -I brief-lint.py <brief-file>      or   ... | python3 -I brief-lint.py -
  --warn-only (or BRIEF_LINT_WARN=1): FAIL rules print but exit 0 (advisory mode).

Exit 0 = dispatchable (warnings allowed), 64 = rejected by a FAIL rule. Findings go to stderr, one per line:
  FAIL <rule-id>: ...   rejects (exit 64)       WARN <rule-id>: ...   advises (exit 0)

FAIL  return-contract   no RETURN / 'Return only' / OUTPUT / DONE.txt / PASS|FAIL
FAIL  stop-bound        no STOP / 'stop after' / one-shot / budget of N / at most N files|turns|greps
FAIL  fan-out-poison    the worker is told to spawn or fan out further (only the dispatcher fans out)
FAIL  reuse-poison      session reuse or an unrelated 'next task:' (one agent, one task)
FAIL  continues-match   a CONTINUES: line that does not name the brief's single TASK id
WARN  constraints       no CONSTRAINTS line (read-only paths, write-only paths)
WARN  size              brief over 24000 bytes
WARN  no-landing        no landing deliverable (merged PR, deployed change, measured proof) and no 'MODE: research' line
WARN  model-effort      no explicit model, or a model with no effort (e.g. 'model: claude-opus-5-5, effort: high')
WARN  opus-writes       code writing assigned to Haiku or Sonnet (only Opus writes code; Haiku and Sonnet read, scout, check)
"""
import os
import re
import sys

MAX_BYTES = 24000
FLAGS = re.I | re.M
LEVEL = r"(?:low|medium|high|xhigh|max)"
FAMILY = r"(?:opus|sonnet|haiku|fable)"
# A named model: an id (claude-opus-5-5, gpt-5), a family plus version (Opus 5.5), or a 'model:' field.
MODEL = re.compile(rf"\bclaude-{FAMILY}-\d[\w.-]*|\b{FAMILY}\s+\d+(?:\.\d+)?\b|\bgpt-\d[\w.-]*|\bmodel\s*[:=]\s*[\w.-]+", re.I)
EFFORT = re.compile(rf"effort\s*[:=]?\s*{LEVEL}\b|\b{LEVEL}\s+effort\b|\b{FAMILY}(?:\s+\d+(?:\.\d+)?)?\s*/\s*{LEVEL}\b", re.I)
RESEARCH = re.compile(r"^\s*MODE:\s*research\b", re.M)
LANDING = re.compile(
    r"\b(?:merged|merge-?ready|mergeable|landed|lands?|opens?|ships?|raises?|one)\s+(?:[\w-]+\s+){0,2}?(?:PR|pull request)s?\b"
    r"|\bdeploy(?:ed|s|ment)?\b|\bmeasured\s+(?:proof|benchmark|result|before)|\bbefore/after\s+(?:receipt|proof|benchmark)", re.I)
WRITE = r"(?:implement|writes?|writing|fix|fixes|fixing|patch|refactor|edit|edits)\w*\b"
# The model is the subject or label of a clause that writes code: 'Haiku: implement X', 'Sonnet fixes Y'. A clause ends at . ; or a
# newline; a negation in it ('Haiku never writes code') or an opening quote before the model (a quoted example) is not an assignment.
WRITER = re.compile(rf"(?<![\"'`\u201c])\b(?:haiku|sonnet)\b[^.;\n]{{0,40}}?\b{WRITE}", re.I)
NEGATION = re.compile(r"\b(?:not|never|no|don't|cannot|only\s+to)\b", re.I)
DECLARED_SMALL = re.compile(r"\bmodel\s*[:=]\s*(?:claude-)?(?:haiku|sonnet)\b|\bclaude-(?:haiku|sonnet)-\d", re.I)
WRITE_GOAL = re.compile(rf"^(?:TASK|GOAL|DELIVERABLE):.*\b(?:{WRITE}|build)", FLAGS)


def lint(text):
    """Return (fails, warns): lists of (rule_id, message). Pure: no I/O."""
    fails, warns = [], []
    if not re.search(r"\bRETURN\b|[Rr]eturn only|\bOUTPUT\b|DONE\.txt|PASS\s*\|\s*FAIL|line 1 = PASS", text):
        fails.append(("return-contract", "no return contract (add: RETURN: <exact output shape / result path>)"))
    if not re.search(r"\bSTOP\b|stop after|one[- ]shot|budget of \d+|at most \d+ (files|turns|greps)", text, re.I):
        fails.append(("stop-bound", "no stop bound (add: STOP: <hard terminator: turn/file budget or completion condition>)"))
    if re.search(r"fan\s+it\s+WIDE|spawn\s+(haiku\s+)?sub-?agents|fan\s+out\s+(more|further|recursively)", text, re.I):
        fails.append(("fan-out-poison", "workers must not self-spawn; only the dispatcher fans out"))
    if re.search(r"continue\s+your\s+lane|keep\s+(this\s+)?session|re-?use\s+(the\s+)?(pane|session)|next\s+task\s*:", text, re.I):
        fails.append(("reuse-poison", "one agent = one task; an unrelated follow-up gets a fresh worker"))
    tasks = re.findall(r"^TASK: *(\S+) *$", text, re.M)
    cont = re.search(r"^CONTINUES:\s*(\S*)", text, re.M)
    if cont and cont.group(1) and (len(tasks) != 1 or tasks[0] != cont.group(1)):
        fails.append(("continues-match", "CONTINUES must match the single TASK id"))

    if not re.search(r"CONSTRAINTS|read-?only|may (only )?write|write only", text, re.I):
        warns.append(("constraints", "no CONSTRAINTS line (state read-only or allowed write paths)"))
    size = len(text.encode("utf-8"))
    if size > MAX_BYTES:
        warns.append(("size", f"brief is {size} bytes, over {MAX_BYTES} (context tax per turn)"))
    if not RESEARCH.search(text) and not LANDING.search(text):
        warns.append(("no-landing", "no landing deliverable: name a merged PR, a deployed change or a measured proof, "
                                    "or mark an audit with a line 'MODE: research'"))
    if not MODEL.search(text):
        warns.append(("model-effort", "names no model (add e.g. 'model: claude-opus-5-5, effort: high')"))
    elif not EFFORT.search(text):
        warns.append(("model-effort", "names a model but no effort (add e.g. 'effort: high')"))
    writer = next((m for m in WRITER.finditer(text) if not NEGATION.search(m.group(0))), None)
    if writer or (DECLARED_SMALL.search(text) and WRITE_GOAL.search(text)):
        where = f" ('{writer.group(0)}')" if writer else ""
        warns.append(("opus-writes", f"code writing assigned to Haiku or Sonnet{where}; only Opus writes code, "
                                     "Haiku and Sonnet read, scout and check"))
    return fails, warns


def main(argv):
    warn_only = "--warn-only" in argv or os.environ.get("BRIEF_LINT_WARN") == "1"
    args = [a for a in argv if not a.startswith("--")]
    if not args or args[0] == "-":
        text = sys.stdin.read()
    else:
        with open(args[0], encoding="utf-8", errors="replace") as fh:
            text = fh.read()
    fails, warns = lint(text)
    for rule, msg in warns:
        print(f"WARN {rule}: {msg}", file=sys.stderr)
    for rule, msg in fails:
        print(f"FAIL {rule}: {msg}", file=sys.stderr)
    if fails and not warn_only:
        print("brief-lint: REJECTED (set BRIEF_LINT_WARN=1 for advisory mode)", file=sys.stderr)
        return 64
    print(f"brief-lint: OK ({len(warns)} warnings)" if not fails else "brief-lint: advisory pass (failures above)", file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
