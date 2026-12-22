# Basics for any repository

One workflow file in a repo that does not use the kit. Nothing is copied and nothing is installed.

```yaml
name: basics
on:
  pull_request:
permissions:
  contents: read
jobs:
  basics:
    uses: siso-os/siso-ecosystem/.github/workflows/basics.yml@<40-char-sha>
    with:
      runs-on: ubuntu-24.04 # optional
      blob-cap: 2097152     # optional: most bytes one pull request may add to one file
      mode: block           # block or report
```

It checks only what the pull request adds:

- secrets, with the pinned `gitleaks`; values are never printed
- new test files that nothing runs (JS, TS, Python, Go, Swift, shell)
- workflow lines it touches: actions pinned to a commit, `timeout-minutes`, read-only permissions, no `pull_request_target`
- merge-conflict markers, and more than the size cap (2 MiB) added to one file

To waive an intentionally manual test, add `manual-tools.json`: `[{"path":"tests/manual.py","owner":"qa","reason":"needs hardware"}]`.

Run locally with Node >= 22.18: `node bin/siso-basics.ts --repo . --base origin/main` (exit `0` clean, `1` findings, `2` could not check).
