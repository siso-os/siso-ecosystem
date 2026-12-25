// Tests for bin/siso-stdout-diet.ts & src/stdout-diet.ts (#5 from NEON-SMS-5).
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ROOT } from '../src/brand.ts'
import { scrubbedEnv } from '../src/forge/forge-abi.ts'
import { runStdoutDiet } from '../src/stdout-diet.ts'
import { cleanupTmp, mkTmp } from './helpers.ts'
import { must } from '../src/must.ts'

after(cleanupTmp)

function runCli(args: string[]) {
  const res = spawnSync(process.execPath, [join(import.meta.dirname, '../bin', 'siso-stdout-diet.ts'), ...args], {
    cwd: ROOT, env: scrubbedEnv(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 20_000,
  })
  return { status: res.status ?? 1, stdout: res.stdout ?? '', stderr: res.stderr ?? '' }
}

test('stdout-diet passes small output untouched with no spill file and exit 0', () => {
  const spillDir = mkTmp('siso-diet-small-')
  const rep = runStdoutDiet({ cmd: ['node', '-e', 'console.log("hello clean")'], budgetBytes: 4096, spillDir })
  assert.equal(rep.ok, true)
  assert.equal(rep.exitCode, 0)
  assert.equal(rep.truncated, false)
  assert.equal(rep.spillPath, null)
  assert.match(rep.summary, /hello clean/)
  assert.equal(rep.tokens, 0)
})

test('stdout-diet truncates >100KB failing output to <=4096B, preserves buried ERROR line, spills full log, propagates exit 1', () => {
  const spillDir = mkTmp('siso-diet-big-')
  const script = 'for (let i = 1; i <= 5000; i++) { console.log(i === 4200 ? "ERROR: root_cause_at_4200" : `noise line ${i} abcdefghijklmnop`); } ' +
    'process.exitCode = 1;'
  const rep = runStdoutDiet({ cmd: ['node', '-e', script], budgetBytes: 4096, spillDir })
  assert.equal(rep.ok, false)
  assert.equal(rep.exitCode, 1)
  assert.equal(rep.truncated, true)
  assert.ok(rep.rawBytes > 100_000)
  assert.ok(rep.outputBytes <= 4096, `outputBytes=${rep.outputBytes}`)
  assert.ok(Buffer.byteLength(rep.summary, 'utf8') <= 4096)
  assert.ok(rep.summary.includes('ERROR: root_cause_at_4200'), 'buried ERROR line must be preserved')
  assert.ok(rep.preservedErrorLines >= 1)
  assert.ok(rep.spillPath && existsSync(rep.spillPath))
  assert.ok(readFileSync(must(rep.spillPath), 'utf8').includes('ERROR: root_cause_at_4200'))
})

test('stdout-diet CLI supports --self-test, --dry-run, --schema, and --json', () => {
  const st = runCli(['--self-test'])
  assert.equal(st.status, 0, st.stderr)
  const stObj = JSON.parse(st.stdout)
  assert.equal(stObj.ok, true)
  assert.equal(stObj.plantedDefectCaught, true)
  assert.ok(stObj.outputBytes <= 4096)

  const dry = runCli(['--budget-bytes', '2048', '--dry-run', '--json', '--', 'echo', 'hi'])
  assert.equal(dry.status, 0)
  assert.equal(JSON.parse(dry.stdout).dryRun, true)

  const missing = runCli(['--json'])
  assert.equal(missing.status, 2)
})

test('stdout-diet preserves valid parseable JSON via structural truncation when oversized output is JSON', () => {
  const spillDir = mkTmp('siso-diet-json-')
  const script = 'console.log(JSON.stringify({ items: Array.from({ length: 400 }, (_, i) => ({ id: i, text: "x".repeat(200) })) }));'
  const rep = runStdoutDiet({ cmd: ['node', '-e', script], budgetBytes: 2048, spillDir })
  assert.equal(rep.ok, true)
  assert.equal(rep.truncated, true)
  assert.equal(rep.jsonStructural, true)
  assert.ok(rep.outputBytes <= 2048, `outputBytes=${rep.outputBytes}`)
  const parsed = JSON.parse(rep.summary) as { _truncated: boolean; _spillPath: string; data: { items: unknown[] } }
  assert.equal(parsed['_truncated'], true)
  assert.equal(parsed['_spillPath'], rep.spillPath)
  assert.ok(Array.isArray(parsed.data.items) && parsed.data.items.length >= 2)
  assert.ok(existsSync(must(rep.spillPath)))
})
