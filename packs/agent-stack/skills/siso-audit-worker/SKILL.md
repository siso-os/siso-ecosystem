---
name: siso-audit-worker
description: Help a spawned audit or research worker return evidence that survives a red-team - honest verdict line, four-truth tags, real proof versus test theater, sanitization and a validated JSON shard. Use when dispatched as an audit, research or red-team worker.
triggers:
  - spawned as an audit, research or red-team worker that returns a JSON shard
  - grading evidence strength or deciding whether a test is real proof
---

# Audit worker: evidence that survives a sceptic

Write cleanly in your own voice. This guide helps you deliver bulletproof evidence,
not robotic boilerplate. The brief you were given wins wherever it is more specific.

## First line: an honest verdict

Line one is `PASS` or `FAIL`. Say which kind of FAIL it is:
- **the system failed** (you found the defect the brief asked about), or
- **the audit was blocked** (no access, missing path, budget exhausted).

Never let a blocked audit read as a healthy system, or the reverse.

## Four-truth ladder: no silent upgrades

| Level | Means | Example |
|---|---|---|
| `record` | A direct line in code or config at a named ref | `git show origin/main:src/x.ts`, line 42 |
| `custody` | A checksummed artifact you hold | a capture with its SHA-256 |
| `source-asserted` | An external doc, vendor page or third-party claim | a help-center article |
| `research-conclusion` | Independently reproduced by you | two runs, same result |

- Tag the level on every row. A vendor claim never becomes `record` because it sounds official.
- Anything you could not confirm gets `NEEDS_DEV_VERIFICATION`.
- When a site blocks fetchers or a path is missing, write an **absence receipt**: what you tried,
  when, and the exact error. Never fill the gap from memory.

## Real proof or test theater

Before calling a test proof, check whether it:
- talks to a mock where the claim is about the real transport or store;
- drops or ignores the request body it claims to verify;
- captures an empty or 0-pixel screenshot and still passes;
- skips on the CI lane that matters while the run reports green;
- spreads its evidence across several branches so no single ref proves it;
- exercises a helper that nothing in the product calls.

Name the assertion line that decides your verdict. A green count without this split is noise.

## Sanitization checklist

Before you return, the shard and notes contain:
- zero real customer or creator names (use invented or role names);
- zero tokens, keys, cookies or session values;
- zero production host names, not even inside "never write X" prose;
- zero absolute home or user directory paths; use repo-relative paths.

## Return a clean shard

- Write `<id>-<topic>.json` and `<id>-<topic>.md` to the path in your brief. Keep each under 256 KiB.
- Validate the JSON with a one-line parse, e.g. `node -e "JSON.parse(require('fs').readFileSync(process.argv[1]))" <file>`.
- State the exact audited ref (repo and commit SHA), the tool calls used, and the limits:
  what you did not read, run or verify.
- Stay read-only unless the brief grants writes. Respect the STOP bound; when it hits,
  return what you have with an honest limits line rather than running on.

## A small shard shape

```json
{ "id": "w1x", "verdict": "FAIL", "failKind": "system", "ref": "origin/main@<sha>",
  "rows": [{ "claim": "...", "truth": "record", "where": "src/a.ts:42", "sourceUrl": null,
             "dateRead": "YYYY-MM-DD", "flags": [] }],
  "absences": [{ "tried": "...", "error": "403" }], "limits": ["did not run e2e"], "toolCalls": 23 }
```

Shape it to the question; this is a floor, not a schema to pad.

## Done means

Line one is an honest PASS or FAIL with its kind. Every row has a truth level and a locator.
Gaps have absence receipts. The JSON parses, the sanitization checklist passes, and the limits are stated.
