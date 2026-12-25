// Tests for bin/siso-bin-sync.ts & src/bin-sync.ts (#1 from NEON-SMS-5).
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { MANAGED_MARKER, runBinSync } from '../src/bin-sync.ts'
import { ROOT } from '../src/brand.ts'
import { scrubbedEnv } from '../src/forge/forge-abi.ts'
import { cleanupTmp, mkTmp } from './helpers.ts'

after(cleanupTmp)

function runCli(args: string[]) {
  const res = spawnSync(process.execPath, [join(import.meta.dirname, '../bin', 'siso-bin-sync.ts'), ...args], {
    cwd: ROOT, env: scrubbedEnv(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 20_000,
  })
  return { status: res.status ?? 1, stdout: res.stdout ?? '', stderr: res.stderr ?? '' }
}

test('siso-bin-sync --dry-run plans without mutating disk, --apply creates executable shims, and re-run is idempotent', () => {
  const target = mkTmp('siso-binsync-target-')
  const extra = mkTmp('siso-binsync-extra-')
  mkdirSync(join(extra, 'bin'), { recursive: true })
  writeFileSync(join(extra, 'bin', 'siso-ui-gate.ts'), '#!/usr/bin/env node\nconsole.log("ui-gate")\n')

  // Seed unrelated user binary, unmanaged collision, .bak file, and dangling symlink
  const userTool = join(target, 'my-user-tool')
  const unmanagedCollide = join(target, 'siso-cast')
  const bakFile = join(target, 'legacy.bak-20261214')
  const danglingLink = join(target, 'agent-zero')
  writeFileSync(userTool, '#!/bin/sh\necho user-owned\n', { mode: 0o755 })
  writeFileSync(unmanagedCollide, '#!/bin/sh\necho custom-cast\n', { mode: 0o755 })
  writeFileSync(bakFile, 'stale backup')
  symlinkSync('/nonexistent/dangling/bin', danglingLink)
  const retired = join(target, 'siso-owner-sync') // a managed shim whose command was retired
  writeFileSync(retired, `#!/usr/bin/env bash\n${MANAGED_MARKER}\n# source: /nonexistent/bin/siso-owner-sync\nexec /nonexistent/bin/siso-owner-sync "$@"\n`,
    { mode: 0o755 })

  // 1. Dry-run must NOT mutate anything
  const dry = runBinSync({ targetDir: target, extraRepos: [extra], apply: false, pruneBak: true })
  assert.equal(dry.ok, true)
  assert.equal(dry.mode, 'dry-run')
  assert.ok(dry.counts.created > 10)
  assert.equal(dry.counts.skippedUnmanaged, 1)
  assert.equal(dry.counts.prunedBak, 1)
  assert.equal(dry.counts.prunedDangling, 2)
  assert.equal(existsSync(bakFile), true, 'dry-run never deletes .bak')
  assert.equal(existsSync(join(target, 'siso-forge')), false, 'dry-run never creates shims')

  // 2. Apply creates canonical + extra shims, prunes bak & dangling, and NEVER clobbers user binaries
  const applied = runBinSync({ targetDir: target, extraRepos: [extra], apply: true, pruneBak: true })
  assert.equal(applied.ok, true)
  assert.equal(applied.mode, 'apply')
  assert.equal(existsSync(bakFile), false)
  assert.equal(existsSync(danglingLink), false)
  assert.equal(existsSync(retired), false, 'a managed shim whose source is gone is removed')
  assert.equal(readFileSync(userTool, 'utf8'), '#!/bin/sh\necho user-owned\n')
  assert.equal(readFileSync(unmanagedCollide, 'utf8'), '#!/bin/sh\necho custom-cast\n')

  for (const name of ['siso-forge', 'siso-stdout-diet', 'siso-bin-sync', 'siso-self-test-gate', 'siso-ui-gate']) {
    const p = join(target, name)
    assert.equal(existsSync(p), true, `shim ${name} created`)
    assert.ok(readFileSync(p, 'utf8').includes(MANAGED_MARKER))
    assert.ok((statSync(p).mode & 0o111) !== 0, `shim ${name} is executable`)
  }

  // 3. Re-running dry-run reports 0 pending changes (idempotent)
  const second = runBinSync({ targetDir: target, extraRepos: [extra], apply: false, pruneBak: true })
  assert.equal(second.counts.pendingChanges, 0)
  assert.equal(second.counts.created, 0)
  assert.equal(second.counts.updated, 0)
})

test('siso-bin-sync CLI supports --self-test, --schema, and --dry-run --json', () => {
  const st = runCli(['--self-test'])
  assert.equal(st.status, 0, st.stderr)
  const stObj = JSON.parse(st.stdout)
  assert.equal(stObj.ok, true)
  assert.equal(stObj.userPreserved, true)
  assert.equal(stObj.idempotent, true)

  const sch = runCli(['--schema'])
  assert.equal(sch.status, 0)
  assert.equal(JSON.parse(sch.stdout).id, 'siso-bin-sync')

  const tmp = mkTmp('siso-binsync-cli-')
  const dry = runCli(['--target-dir', tmp, '--dry-run', '--json'])
  assert.equal(dry.status, 0)
  assert.equal(JSON.parse(dry.stdout).mode, 'dry-run')
})
