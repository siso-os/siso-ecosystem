// findHostTool asks a program once a process whether it runs. A changed file, a script and a program that failed are asked again.
import assert from 'node:assert/strict'
import { chmodSync, copyFileSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { fakeBin, makeTmp } from '../../test-support/harness.ts'
import { findHostTool, programId } from './index.ts'

test('a script is asked every time: the same file can work under one environment and fail under the next', (t) => {
  const dir = makeTmp(t, 'probe-script'), log = join(dir, 'asked')
  const tool = fakeBin(join(dir, 'bin'), 'tool', `echo x >> '${log}'; test ! -e '${join(dir, 'broken')}'`)
  const find = (): string | null => findHostTool('tool', 'NO_SUCH_VAR', null, { PATH: join(dir, 'bin') })
  assert.equal(programId(tool), null)
  assert.deepEqual([find(), find()], [tool, tool])
  writeFileSync(join(dir, 'broken'), '')
  assert.equal(find(), null)
  assert.equal(readFileSync(log, 'utf8'), 'x\nx\nx\n')
})

test('PLANTED: a working program replaced by one that does not run is found out, though the first answer is remembered', (t) => {
  const dir = makeTmp(t, 'probe-binary'), tool = join(dir, 'tool'), next = join(dir, 'next')
  const find = (): string | null => findHostTool('tool', 'NO_SUCH_VAR', null, { PATH: dir })
  copyFileSync(process.execPath, tool)
  chmodSync(tool, 0o755)
  const id = programId(tool)
  assert.ok(id)
  assert.deepEqual([find(), find(), programId(tool)], [tool, tool, id])
  writeFileSync(next, 'not a program', { mode: 0o755 })
  renameSync(next, tool)
  assert.notEqual(programId(tool), id)
  assert.equal(find(), null)
  assert.equal(find(), null, 'a failure is not remembered as a pass')
  assert.equal(programId(join(dir, 'gone')), null)
})
