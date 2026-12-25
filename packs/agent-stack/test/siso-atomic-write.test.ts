// Tests for bin/siso-atomic-write.ts & src/atomic-write.ts (#10 from NEON-SMS-5).
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { runAtomicWrite } from '../src/atomic-write.ts'
import { ROOT } from '../src/brand.ts'
import { scrubbedEnv } from '../src/forge/forge-abi.ts'
import { cleanupTmp, mkTmp } from './helpers.ts'

after(cleanupTmp)

function runCli(args: string[], input?: string) {
  const res = spawnSync(process.execPath, [join(import.meta.dirname, '../bin', 'siso-atomic-write.ts'), ...args], {
    cwd: ROOT, env: scrubbedEnv(), encoding: 'utf8', input,
    stdio: [input !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'], timeout: 20_000,
  })
  return { status: res.status ?? 1, stdout: res.stdout ?? '', stderr: res.stderr ?? '' }
}

test('atomic-write preserves existing target when producer fails, emits corrupt JSONL, or violates --min-rows', () => {
  const dir = mkTmp('siso-atomic-fail-')
  const target = join(dir, 'dataset.jsonl')
  const orig = '{"id":1}\n{"id":2}\n'
  writeFileSync(target, orig, 'utf8')

  const failingCmd = runAtomicWrite({ target, format: 'jsonl', minRows: 2, cmd: ['node', '-e', 'console.error("boom"); process.exit(1)'] })
  assert.equal(failingCmd.ok, false)
  assert.equal(failingCmd.written, false)
  assert.equal(readFileSync(target, 'utf8'), orig)

  const corrupt = runAtomicWrite({ target, format: 'jsonl', minRows: 1, cmd: ['node', '-e', 'console.log("not-json")'] })
  assert.equal(corrupt.ok, false)
  assert.match(corrupt.error ?? '', /invalid JSONL/)
  assert.equal(readFileSync(target, 'utf8'), orig)

  const tooFew = runAtomicWrite({ target, format: 'jsonl', minRows: 5, cmd: ['node', '-e', 'console.log("{\\"a\\":1}\\n{\\"a\\":2}")'] })
  assert.equal(tooFew.ok, false)
  assert.match(tooFew.error ?? '', /below --min-rows/)
  assert.equal(readFileSync(target, 'utf8'), orig)
})

test('atomic-write writes atomically when all guards pass and supports --dry-run, stdin, --schema, and --self-test', () => {
  const dir = mkTmp('siso-atomic-ok-')
  const target = join(dir, 'items.json')
  const dry = runAtomicWrite({ target, format: 'json', minRows: 2, dryRun: true, content: '[{"a":1},{"a":2}]' })
  assert.equal(dry.ok, true)
  assert.equal(dry.written, false)
  assert.equal(dry.rows, 2)

  const viaStdin = runCli(['--target', target, '--format', 'json', '--min-rows', '2', '--json'], '[{"a":1},{"a":2}]')
  assert.equal(viaStdin.status, 0, viaStdin.stderr)
  const parsed = JSON.parse(viaStdin.stdout)
  assert.equal(parsed.ok, true)
  assert.equal(parsed.written, true)
  assert.equal(readFileSync(target, 'utf8'), '[{"a":1},{"a":2}]')

  const st = runCli(['--self-test'])
  assert.equal(st.status, 0, st.stderr)
  assert.equal(JSON.parse(st.stdout).ok, true)

  const sch = runCli(['--schema'])
  assert.equal(sch.status, 0)
  assert.equal(JSON.parse(sch.stdout).id, 'siso-atomic-write')
})
