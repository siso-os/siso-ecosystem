// Deterministic integration tests for bin/siso-adopt.ts paired with a stubbed siso-kit CLI.
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DEFAULT_INSTALL_DIR, pointerBlock } from '../src/adopt.ts'
import { cleanupTmp, mkTmp } from './helpers.ts'

after(cleanupTmp)

const BIN = join(import.meta.dirname, '../bin/siso-adopt.ts')
const HOME = mkTmp('adopt-kit-home-')
const KIT_OPEN = "<!-- siso-kit: from here to the end mark is the kit's, written by sync -->"
const KIT_CLOSE = '<!-- siso-kit: end -->'

const run = (args: string[]) =>
  spawnSync(process.execPath, [BIN, ...args], {
    encoding: 'utf8',
    env: { ...process.env, HOME, TZ: 'UTC', SISO_CREATOR_HASHES: '', CYTO_CREATOR_HASHES: '' },
  })

function makeStubKit(opts: { doctorOk?: boolean; doctorFindings?: unknown[]; syncOut?: string; syncExit?: number } = {}) {
  const dir = mkTmp('stub-kit-')
  const logFile = join(dir, 'calls.jsonl')
  mkdirSync(join(dir, 'bin'), { recursive: true })
  const script = `#!/usr/bin/env node
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
const args = process.argv.slice(2), [cmd, target] = args
const agentsPath = join(target, 'AGENTS.md')
const stackBoot = join(target, '.siso/portable/AGENTS.stack.md')
appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({
  cmd, args,
  agentsExists: existsSync(agentsPath),
  agentsHasPointer: existsSync(agentsPath) && readFileSync(agentsPath, 'utf8').includes('AGENTS.stack.md'),
  stackBootExists: existsSync(stackBoot),
}) + '\\n')
const opts = ${JSON.stringify(opts)}
if (cmd === 'init') {
  const agents = existsSync(agentsPath) ? readFileSync(agentsPath, 'utf8') : ''
  const lock = { schema: 'siso.kit-lock/2', bedrockRef: 'a'.repeat(40), params: { name: 'demo', role: 'client', guide: agents.trim() ? 'own' : 'kit' }, \
files: {} }
  writeFileSync(join(target, 'kit.lock'), JSON.stringify(lock, null, 2) + '\\n')
  const kitSection = ${JSON.stringify(`${KIT_OPEN}\n## Bedrock's Agent Kit\n${KIT_CLOSE}`)}
  writeFileSync(agentsPath, agents ? agents.trimEnd() + '\\n\\n' + kitSection + '\\n' : kitSection + '\\n')
  console.log('stamped 1 files into ' + target)
  process.exit(0)
}
if (cmd === 'sync') {
  console.log(opts.syncOut ?? 'sync: 0 updated, 18 unchanged, 0 kept local edits')
  process.exit(opts.syncExit ?? 0)
}
if (cmd === 'doctor') {
  const findings = opts.doctorFindings ?? [], ok = opts.doctorOk ?? findings.length === 0
  console.log(JSON.stringify({ ok, findings }))
  process.exit(ok ? 0 : 1)
}
process.exit(2)
`
  writeFileSync(join(dir, 'bin/siso-kit.ts'), script, { mode: 0o755 })
  const calls = () => existsSync(logFile) ? readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []
  return { dir, calls }
}

test('--check fails with exact missing items and refuses missing siso-kit CLI before writes', () => {
  const target = mkTmp(), kit = makeStubKit()
  const r = run(['--target', target, '--kit', kit.dir, '--check', '--json'])
  assert.equal(r.status, 1)
  const out = JSON.parse(r.stdout)
  assert.equal(out.stack.status, 'missing')
  assert.equal(out.agentsMd.status, 'missing')
  assert.equal(out.kit.status, 'missing')
  assert.deepEqual(readdirSync(target), [])
  assert.equal(kit.calls().length, 0)

  const t2 = mkTmp()
  assert.equal(run(['--target', t2, '--kit', mkTmp()]).status, 1)
  assert.equal(existsSync(join(t2, 'AGENTS.md')), false)
  assert.equal(existsSync(join(t2, DEFAULT_INSTALL_DIR)), false)
})

test('adopt orders stack + AGENTS.md before init, stays idempotent on sync, and reports doctor/sync failures', () => {
  const target = mkTmp(), kit = makeStubKit()
  writeFileSync(join(target, 'AGENTS.md'), '# Project Rules\n\nCustom guidance.\n')

  const dry = run(['--target', target, '--kit', kit.dir, '--dry-run', '--json'])
  assert.equal(dry.status, 0, dry.stderr)
  assert.equal(JSON.parse(dry.stdout).kit.status, 'init')
  assert.equal(kit.calls().length, 0)

  const first = run(['--target', target, '--kit', kit.dir, '--name', 'demo-proj', '--role', 'pack', '--no-git', '--json'])
  assert.equal(first.status, 0, first.stderr)
  assert.equal(JSON.parse(first.stdout).kit.status, 'initialized')
  const calls1 = kit.calls()
  assert.deepEqual(calls1.map((c: { cmd: string }) => c.cmd), ['init', 'doctor'])
  assert.equal(calls1[0].agentsExists, true)
  assert.equal(calls1[0].agentsHasPointer, true)
  assert.equal(calls1[0].stackBootExists, true)
  assert.ok(calls1[0].args.includes('--no-git'))

  const agentsText = readFileSync(join(target, 'AGENTS.md'), 'utf8')
  assert.match(agentsText, /^# Project Rules\n\nCustom guidance\./)
  assert.ok(agentsText.includes(pointerBlock(DEFAULT_INSTALL_DIR)))
  assert.ok(agentsText.includes(KIT_OPEN))

  assert.equal(JSON.parse(run(['--target', target, '--kit', kit.dir, '--check', '--json']).stdout).kit.status, 'ok')
  assert.equal(kit.calls().at(-1).cmd, 'doctor')

  assert.equal(JSON.parse(run(['--target', target, '--kit', kit.dir, '--dry-run', '--json']).stdout).kit.status, 'unchanged')
  assert.equal(kit.calls().at(-1).cmd, 'doctor')

  const second = JSON.parse(run(['--target', target, '--kit', kit.dir, '--json']).stdout)
  assert.equal(second.stack.status, 'unchanged')
  assert.equal(second.agentsMd.status, 'unchanged')
  assert.equal(second.kit.status, 'unchanged')

  const badDoctor = makeStubKit({ doctorOk: false, doctorFindings: [{ rule: 'doc-links/broken', file: 'AGENTS.md', line: 2, message: 'broken' }] })
  const checkFail = run(['--target', target, '--kit', badDoctor.dir, '--check', '--json'])
  assert.equal(checkFail.status, 1)
  assert.equal(JSON.parse(checkFail.stdout).kit.status, 'drift')
  assert.ok(JSON.parse(checkFail.stdout).issues.some((i: { step: string; message: string }) => i.step === 'kit' && i.message.includes('doc-links/broken')))

  const conflictKit = makeStubKit({ syncOut: 'sync: 0 updated, 17 unchanged, 1 kept local edits', syncExit: 1 })
  const syncFail = run(['--target', target, '--kit', conflictKit.dir, '--json'])
  assert.equal(syncFail.status, 1)
  assert.equal(JSON.parse(syncFail.stdout).kit.status, 'conflict')
  assert.deepEqual(readdirSync(HOME), [])
})
