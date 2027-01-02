# Third-party notices

Code in this repository that is copied from, or closely adapted from, another project names that project on its first
lines. Each project's licence is reproduced once below.

## pingdotgg/ts-rust (MIT, with parts under Apache-2.0, BSD-3-Clause, Unicode-3.0 and MIT)

Source: https://github.com/pingdotgg/ts-rust at commit d1892731fa08bec8d5d3c3dbee8dd8a047e5b5ec, a Rust port of Microsoft's TypeScript.
Changed by us in: `packages/lint/live-types/fork.patch` (what we changed in its files) and `packages/lint/live-types/crate` (our own crate, which
is under MIT and Apache-2.0 as its others are). The programs in the `live-types-*` releases are built from both.
Its licence, its notices and the licences of its parts are in `packages/lint/live-types/licenses`. The licence of MinGW-w64, which its notices
also name, is about its Windows programs; we make none.

## pingdotgg/t3code (MIT)

Source: https://github.com/pingdotgg/t3code at commit 2df0ccd63f1e80619529578fdbe7e84dac593873.
Adapted in: `packages/lint/ast-grep/opt-in/rules/t3-*.yml`, `packages/lint/mock-ratchet.ts`,
`packages/testloop/prove-fix.ts` (from `scripts/prove-scenario.ts`),
`packages/teeth/workflow-credentials.ts` (from `.github/scripts/workflow-credentials.test.cjs`) and
`packages/contract/write-file.ts` (from `packages/shared/src/atomicWrite.ts`).

```text
MIT License

Copyright (c) 2026 T3 Tools Inc.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## oxc-project/tsgolint (MIT)

Source: https://github.com/oxc-project/tsgolint, the rules' own tests (`internal/rules/*/*_test.go`).
Adapted in: `packages/lint/typeaware-rules.test.ts`.

```text
MIT License

Copyright (c) 2025 July-present VoidZero Inc. & Contributors
Copyright (c) 2025 July typescript-eslint and other contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
