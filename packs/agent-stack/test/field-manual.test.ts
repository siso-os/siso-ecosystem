// Tests for bin/siso-field-manual.ts & src/field-manual.ts — auto-generated on-demand field manual + tiny managed profile block.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  DEFAULT_MANUAL_REL,
  renderFieldManual,
  writeFieldManual,
} from '../src/field-manual.ts'
import { LeakError } from '../src/leak.ts'

function mkHome(): string {
  return mkdtempSync(join(tmpdir(), 'siso-field-manual-test-'))
}

function runCli(args: readonly string[], env: NodeJS.ProcessEnv = process.env) {
  return spawnSync(process.execPath, [join(import.meta.dirname, '../bin/siso-field-manual.ts'), ...args], {
    encoding: 'utf8',
    env: { ...env, NODE_TEST_CONTEXT: undefined },
  })
}

test('renderFieldManual dynamically discovers Bedrock, SISO OS capabilities, local PG_BIN, kit pins, and local CI', () => {
  const home = mkHome()
  try {
    const projects = join(home, 'Projects')
    mkdirSync(join(projects, 'siso-ecosystem'), { recursive: true })
    writeFileSync(join(projects, 'siso-ecosystem/package.json'), JSON.stringify({
      name: 'siso-ecosystem', version: '2.99.0', scripts: { verify: 'node bin/verify.ts', 'check:fast': 'node bin/fast.ts' },
    }))
    mkdirSync(join(projects, 'siso-os/bin'), { recursive: true })
    writeFileSync(join(projects, 'siso-os/bin/ci-run'), '#!/bin/sh\necho ok\n')
    writeFileSync(join(projects, 'siso-os/capabilities.json'), JSON.stringify({
      capabilities: {
        'code-search': { owner: 'siso-codegraph' },
        'local-ci': { owner: 'siso-os/bin/ci-run' },
      },
    }))
    const sampleRepo = join(projects, 'sample-app')
    mkdirSync(join(sampleRepo, 'ops/warm-ci'), { recursive: true })
    writeFileSync(join(sampleRepo, 'ops/warm-ci/local-ci'), '#!/bin/sh\necho ok\n')
    chmodSync(join(sampleRepo, 'ops/warm-ci/local-ci'), 0o755)
    writeFileSync(join(sampleRepo, 'package.json'), JSON.stringify({ scripts: { verify: 'node verify.ts', typecheck: 'tsc --noEmit' } }))

    const fakePg = join(home, 'fake-pg/bin')
    mkdirSync(fakePg, { recursive: true })
    writeFileSync(join(fakePg, 'pg_ctl'), '#!/bin/sh\nexit 0\n')
    chmodSync(join(fakePg, 'pg_ctl'), 0o755)

    const kitStore = join(home, '.cache/siso-kit')
    mkdirSync(join(kitStore, '4b24e66634593ccc8ec27164ac82d45b409ad32c'), { recursive: true })
    mkdirSync(join(home, '.lima/ci-vm'), { recursive: true })
    writeFileSync(join(home, '.lima/ci-vm/lima.yaml'), 'cpus: 4\n')

    const rendered = renderFieldManual({
      homeDir: home,
      projectsDir: projects,
      env: { ...process.env, PG_BIN: fakePg, SISO_KIT_STORE: kitStore },
      includeTimestamp: false,
    })

    assert.equal(rendered.machine.pgBin, fakePg)
    assert.deepEqual(rendered.machine.kitPins, ['4b24e66634593ccc8ec27164ac82d45b409ad32c'])
    assert.deepEqual(rendered.machine.limaVms, ['ci-vm'])
    assert.match(rendered.markdown, /v2\.99\.0/)
    assert.match(rendered.markdown, /`code-search` -> `siso-codegraph`/)
    assert.match(rendered.markdown, /ops\/warm-ci\/local-ci --mode pr/)
    assert.match(rendered.markdown,
      new RegExp(
        String.raw`- Don't sit idle\. Never merge on red; if main is red, fix main first\. Green means GitHub's required checks passed on the exact h` +
        String.raw`ead\.[\s\S]*Remote CI Box Down, Offline, Thrashing`))
    assert.match(rendered.markdown, /Steamroll & Unfuck/)
    assert.match(rendered.markdown, new RegExp(fakePg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('renderFieldManual refuses to write if discovered metadata contains a leak (negative control)', () => {
  const home = mkHome()
  try {
    const projects = join(home, 'Projects')
    mkdirSync(join(projects, 'siso-os'), { recursive: true })
    writeFileSync(join(projects, 'siso-os/capabilities.json'), JSON.stringify({
      capabilities: {
        'bad-cap': { owner: 'leaked-person@example.com' },
      },
    }))
    assert.throws(() => writeFieldManual({ homeDir: home, projectsDir: projects, includeTimestamp: false }), (err: unknown) => {
      assert.ok(err instanceof LeakError)
      assert.match(err.message, /email\/email/)
      return true
    })
    assert.equal(existsSync(join(home, DEFAULT_MANUAL_REL)), false)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('CLI supports --schema, --self-test, --stdout, and --json end-to-end', () => {
  const sch = runCli(['--schema'])
  assert.equal(sch.status, 0, sch.stderr)
  assert.equal(JSON.parse(sch.stdout).id, 'siso-field-manual')

  const st = runCli(['--self-test'])
  assert.equal(st.status, 0, st.stderr)
  assert.equal(JSON.parse(st.stdout).ok, true)

  const home = mkHome()
  try {
    mkdirSync(join(home, '.codex'), { recursive: true })
    writeFileSync(join(home, '.codex/AGENTS.md'), '# Codex\n')
    // Seat files are siso-stack install's alone: the old profile flags are refused before any write.
    for (const flag of ['--install-profiles', '--remove', '--profile=x']) assert.equal(runCli(['--home', home, flag]).status, 2, flag)
    assert.equal(existsSync(join(home, DEFAULT_MANUAL_REL)), false)
    const run = runCli(['--home', home, '--json', '--no-timestamp'])
    assert.equal(run.status, 0, run.stderr)
    const body = JSON.parse(run.stdout)
    assert.equal(body.ok, true)
    assert.equal(body.manual.written, true)
    assert.equal(readFileSync(join(home, '.codex/AGENTS.md'), 'utf8'), '# Codex\n')
    assert.equal(existsSync(join(home, DEFAULT_MANUAL_REL)), true)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
