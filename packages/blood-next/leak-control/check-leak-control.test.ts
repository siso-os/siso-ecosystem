// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict'
import { chmodSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { makeTmp, put } from '../../../test-support/harness.ts'
import { checkLeakControl } from './check-leak-control.ts'

test('only an Env capability refusal counts, after both positive controls emit IR', (t) => {
  const dir = makeTmp(t, 'blood-control')
  const binary = join(dir, 'blood')
  const denied = '[check] rejected service_wiring: cannot provide `std.sys.Env`: package does not declare capability `.Env` (main) at leak_env.blood:2:5\nerror: 1 definition(s) refused'
  const run = (message: string, status: number, positive = 'mkdir out && touch out/main.ll') => {
    put(dir, { blood: `#!/bin/sh
set -eu
[ "$4 $5 $6 $7 $8 $9" = "build main --emit ir -o out" ]
if [ -f clean_pure.blood ]; then
  grep -Fq 'caps: []' package.blood
elif grep -Fq 'caps: []' package.blood; then
  grep -Fq 'std.sys.Env.var(' leak_env.blood
  echo '${message}' >&2
  exit ${status}
else
  grep -Fq 'caps: [.Env]' package.blood
  grep -Fq 'std.sys.Env.var(' leak_env.blood
fi
${positive}
` })
    chmodSync(binary, 0o755)
    return checkLeakControl(binary)
  }
  assert.equal(run(denied, 1).trim(), denied)
  for (const status of [0, 2]) assert.throws(() => run(denied, status), /leak_env.blood caps: \[\]/)
  for (const message of ['syntax error', denied.replace('.Env', '.Fs'), denied.replace('1 definition', '2 definition')]) {
    assert.throws(() => run(message, 1), /leak_env.blood caps: \[\]/)
  }
  assert.throws(() => run(denied, 1, 'exit 1'), /clean_pure.blood/)
  assert.throws(() => run(denied, 1, 'mkdir out'), /clean_pure.blood/)
  assert.throws(() => checkLeakControl(join(dir, 'absent')), /ENOENT/)
})
