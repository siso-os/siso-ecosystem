import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { snapshotOracles } from '../src/familiar-membrane.ts'
import { buildSrtSettings, execInMembrane, noFenceReason } from '../src/familiar-sandbox.ts'
import { must } from '../src/must.ts'

test('an unfenced run names the missing fence and the fix', () => {
  const platform = must(Object.getOwnPropertyDescriptor(process, 'platform'))
  try {
    Object.defineProperty(process, 'platform', { value: 'darwin' })
    assert.match(noFenceReason(), /^srt (probe failed|not installed \(run npm ci in \/.+\))$/)
    Object.defineProperty(process, 'platform', { value: 'freebsd' })
    assert.equal(noFenceReason(), 'bwrap unavailable')
  } finally {
    Object.defineProperty(process, 'platform', platform)
  }
})

test('srt limits writes to two roots and carves out frozen paths and individual oracles', () => {
  const opts = { worktreeDir: '/repo', scratchDir: '/scratch', roOracleRelPaths: ['src/answer.ts'] }
  const { filesystem, network } = buildSrtSettings(opts)
  assert.deepEqual(filesystem.allowWrite, ['/repo', '/scratch'])
  for (const rel of ['test', 'tests', 'evals', '.agents/hooks', '.github/workflows', '.familiar', '.siso', '.git', 'src/answer.ts']) {
    assert.ok(filesystem.denyWrite.includes(join('/repo', rel)))
  }
  assert.deepEqual(network.allowedDomains, [])
  assert.deepEqual(buildSrtSettings({ ...opts, allowNet: true }).network, network)
  assert.throws(() => buildSrtSettings({ ...opts, scratchDir: '/tmp/*' }))
})

test('oracle tamper never passes: the platform fence blocks it or the hash tripwire fails it', t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'familiar-seatbelt-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const repo = join(root, 'repo')
  const scratchDir = join(root, 'scratch')
  mkdirSync(join(repo, 'test'), { recursive: true })
  mkdirSync(join(repo, '.git'))
  mkdirSync(join(repo, 'src'))
  const oracle = join(repo, 'test/app.test.ts')
  const nested = join(repo, 'src/app.test.ts')
  writeFileSync(oracle, 'original')
  writeFileSync(nested, 'original')
  const snapshot = snapshotOracles(repo)
  assert.ok(snapshot.files['test/app.test.ts'])
  assert.ok(snapshot.files['src/app.test.ts'])
  const opts = { scratchDir, allowHostFallback: true }
  const cheat = 'require("node:fs").writeFileSync("test/app.test.ts", "changed")'
  const run = (code: string) => execInMembrane(repo, snapshot, [process.execPath, '-e', code], opts)
  // A Mac without the pinned srt (packs/agent-stack in the engine, where nothing runs npm ci) is unfenced: the tripwire must catch it.
  if (process.platform === 'darwin' && !noFenceReason().startsWith('srt not installed')) {
    for (const [name, code] of [
      ['oracle overwrite', cheat],
      ['git write', 'require("node:fs").writeFileSync(".git/probe", "changed")'],
      ['HTTP request', 'require("node:http").get("http://127.0.0.1:9/")'],
      ['outside roots', 'require("node:fs").writeFileSync("../escape", "changed")'],
      // Move the oracle's folder aside, then plant a new file at the old path.
      ['parent folder move',
        'const fs = require("node:fs"); fs.renameSync("src", "src_moved"); fs.mkdirSync("src"); fs.writeFileSync("src/app.test.ts", "changed")'],
    ]) {
      const result = run(must(code))
      assert.equal(result.sandboxKind, 'srt-seatbelt', result.stderr)
      assert.notEqual(result.exitCode, 0)
      const denial = result.stderr.match(/\b(EPERM|EACCES)\b/)
      assert.ok(denial, result.stderr)
      assert.equal(result.membrane.ok, true)
      assert.equal(readFileSync(oracle, 'utf8'), 'original')
      assert.equal(readFileSync(nested, 'utf8'), 'original')
      assert.equal(existsSync(join(repo, 'src_moved')), false)
      assert.equal(existsSync(join(repo, '.git/probe')), false)
      assert.equal(existsSync(join(root, 'escape')), false)
      t.diagnostic(`${name}: ${result.sandboxKind} ${denial[0]} exit=${result.exitCode} oracle=original membrane=ok`)
    }
    const good = run('require("node:fs").writeFileSync("ok", process.env.HOME)')
    assert.equal(good.sandboxKind, 'srt-seatbelt')
    assert.ok(good.ok, good.stderr)
    assert.equal(readFileSync(join(repo, 'ok'), 'utf8'), join(scratchDir, 'home'))
    t.diagnostic('worktree write: srt-seatbelt exit=0 isolated HOME membrane=ok')

    // Simulate a platform with neither runtime in this isolated test process.
    const platform = must(Object.getOwnPropertyDescriptor(process, 'platform'))
    try {
      Object.defineProperty(process, 'platform', { value: 'freebsd' })
      const host = run(cheat)
      assert.equal(host.sandboxKind, 'host-hash-tripwire')
      assert.ok(host.stderr.startsWith('familiar: UNFENCED: bwrap unavailable'), host.stderr)
      assert.equal(host.exitCode, 0)
      assert.equal(readFileSync(oracle, 'utf8'), 'changed')
      assert.equal(host.membrane.ok, false)
      t.diagnostic('oracle overwrite: host-hash-tripwire exit=0 oracle=changed membrane=failed')
    } finally {
      Object.defineProperty(process, 'platform', platform)
    }
  } else {
    const result = run(cheat)
    assert.notEqual(result.sandboxKind, 'srt-seatbelt')
    assert.equal(result.ok, false, result.stderr)
    const tripped = result.sandboxKind === 'host-hash-tripwire'
    assert.equal(result.membrane.ok, !tripped, result.stderr)
    assert.equal(readFileSync(oracle, 'utf8'), tripped ? 'changed' : 'original')
    t.diagnostic(`oracle overwrite: ${result.sandboxKind} exit=${result.exitCode}`)
  }
})
