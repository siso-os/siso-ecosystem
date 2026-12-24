// A program is asked once a process whether it runs. A changed file, a script and a program that failed are asked again.
import assert from 'node:assert/strict'
import { chmodSync, copyFileSync, readFileSync, renameSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { fakeBin, makeTmp } from '../../test-support/harness.ts'
import { askOnce, findHostTool } from './index.ts'
import { programId } from './tool-probe.ts'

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

test('askOnce asks a program file once, and again when it was written to, is a script, is not there or gave no answer', (t) => {
  const dir = makeTmp(t, 'probe-once'), tool = join(dir, 'tool'), memory = new Map<string, number | undefined>()
  let asked = 0
  const count = (path: string | null, says = true): number | undefined => askOnce(memory, path, () => { asked += 1; return says ? asked : undefined })
  writeFileSync(tool, 'a program')
  assert.deepEqual([count(tool, false), count(tool), count(tool), count(tool)], [undefined, 2, 2, 2])
  // The same bytes in the same place: only the time tells that somebody wrote.
  utimesSync(tool, 1, 1)
  assert.deepEqual([count(tool), count(tool)], [3, 3])
  utimesSync(tool, 1, 2)
  assert.equal(count(tool), 4)
  const script = fakeBin(dir, 'script', 'true')
  assert.deepEqual([count(script), count(script), count(null), count(null), count(join(dir, 'gone')), count(join(dir, 'gone'))], [5, 6, 7, 8, 9, 10])
})
