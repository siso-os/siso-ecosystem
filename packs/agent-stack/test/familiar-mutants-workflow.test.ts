// The generated T3 workflow is a program that runs unattended, so its whole text is pinned: any changed, dropped or
// swapped line must be a reviewed change to the golden file.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { renderFamiliarWorkflow, type WorkflowRenderOptions } from '../src/familiar-workflow.ts'
import { defaultFamiliarPolicy } from '../src/familiar-policy.ts'

const GOLDEN = join(import.meta.dirname, 'fixtures', 'familiar-workflow.golden.txt')
const base: WorkflowRenderOptions = {
  familiarBin: '/opt/stack/bin/siso-familiar.ts', spellBin: '/opt/stack/bin/siso-spell.ts',
  defaultRepo: '/repos/demo', scratchBase: '/tmp/scratch/familiar',
}

test('the default render is byte-for-byte the reviewed workflow', () => {
  const out = renderFamiliarWorkflow(base)
  if (process.env['UPDATE_GOLDEN']) writeFileSync(GOLDEN, out)
  assert.equal(out, readFileSync(GOLDEN, 'utf8'))
})

const lines = (opts: Partial<WorkflowRenderOptions>) => renderFamiliarWorkflow({ ...base, ...opts }).split('\n')
const absent = (all: string[], wanted: string[]) => wanted.filter((line) => !all.includes(line))
const has = (all: string[], line: string) => assert.ok(all.includes(line), `missing line: ${line}`)

test('options replace the environment comment and both schedule times', () => {
  const all = lines({ environmentId: 'env-7', nightlyAt: '01:15', titheAt: '22:45' })
  has(all, '  environment: "env-7",')
  assert.ok(!all.includes('  // environment: "<linked-environment-id>",'))
  has(all, '  { version: 1, payload: Tick, triggers: [daily("01:15")], concurrency: 1 },')
  has(all, '    triggers: [daily("22:45", { weekdays: [0] })],')
})

test('the policy fills every config constant; an empty verify list falls back to npm test', () => {
  const d = defaultFamiliarPolicy()
  const policy = defaultFamiliarPolicy({
    baseBranch: 'trunk', verifyCmds: ['make check', 'make lint'],
    lanes: {
      author: { ...d.lanes.author, instanceId: 'a-inst', model: 'a-model', vendor: 'google' },
      judge: { instanceId: 'j-inst', model: 'j-model', vendor: 'xai' },
    },
  })
  const all = lines({ policy })
  assert.deepEqual(absent(all, [
    'const BASE_BRANCH = "trunk";', 'const BASE_REF = "origin/trunk";', 'const VERIFY_CMD = "make check";',
    '  instanceId: "a-inst",', '  model: "a-model",', '  instanceId: "j-inst",', '  model: "j-model",',
    'const AUTHOR_VENDOR = "google";', 'const JUDGE_VENDOR = "xai";',
  ]), [])
  assert.ok(lines({ policy: defaultFamiliarPolicy({ verifyCmds: [] }) }).includes('const VERIFY_CMD = "npm test";'))
})

test('a same-family judge is refused with the cross-vendor error', () => {
  const d = defaultFamiliarPolicy()
  const same = defaultFamiliarPolicy({ lanes: { author: d.lanes.author, judge: { ...d.lanes.judge, vendor: 'codex' } } })
  assert.throws(() => renderFamiliarWorkflow({ ...base, policy: same }),
    { message: 'SAME_VENDOR_JUDGE: author "openai" (openai) and judge "codex" (openai) share one vendor family' })
  const blank = defaultFamiliarPolicy({ lanes: { author: { ...d.lanes.author, vendor: ' ' }, judge: d.lanes.judge } })
  assert.throws(() => renderFamiliarWorkflow({ ...base, policy: blank }), { message: 'author vendor is required' })
})
