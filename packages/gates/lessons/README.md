# Lessons

One file here is one mistake that the shared check looks for in every repo that runs it (`mistakes.yml`, or `node bin/siso-mistakes.ts <dir>`). A new lesson starts at `warn`, and escalates to `block` only once zero-false-positive corpus verification evidence (`graduation`) is recorded. The file's name is the class of the mistake.

| Field | What it holds |
|---|---|
| `patterns` | Code as it is written. `$NAME` is one expression, `$$$` is any amount of code. One of them has to fit. |
| `needs` | May be left out. One of these has to be somewhere inside the hit. |
| `unless` | May be left out. Any of these inside the hit makes it correct. |
| `message`, `fix` | One line each: what goes wrong, and what to write instead. |
| `bad` | Two to eight examples the rule must find. |
| `good` | Two to eight correct ones it must leave alone, alike enough that they could be taken for the mistake. |
| `enforcement` | Optional: `"warn"` (default) or `"block"`. `"block"` requires valid `graduation` evidence with `falsePositives: 0`. |
| `graduation` | Required for `"block"`: `{ verifiedAt, filesScanned, reposScanned, falsePositives, truePositives }`. |

A file that does not prove itself on its own examples stops the check, and `lessons.test.ts` runs them all.

## Graduating a lesson (`warn` -> `block`)

Verify zero false positives across at least 500 non-test source files before escalating a lesson to `block`:

```sh
node bin/siso.ts scar-promote --graduate packages/gates/lessons/<class>.json --corpus .
```

## From a client's repo

A row in a repo's `SCARS.json` travels here when it names the class (`universalClass`) and brings the fields above as `universalRule`. A row with `"own": true` says that the lesson is that repo's own business.

```sh
node bin/siso.ts scar-promote --repo <dir> --lessons packages/gates/lessons --deny-file <private names> --deny <client>
```

Write the rule and its examples anew, as another app would have them. A rule that holds a private name, the row's id, or a piece of the row's title or code is refused.
