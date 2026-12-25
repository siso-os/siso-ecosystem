#!/usr/bin/env -S node --no-warnings=ExperimentalWarning
// bin/siso-oracle-membrane-guard.ts — Executable CLI wrapper for src/cantrips/oracle-membrane-guard.ts (CANTRIP-02).
// Supports --json, --self-test, --help, and --repo/--base-ref/--mutable/--immutable/--[no-]check-notices/--[no-]check-secrets.
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { main as coreMain, runOracleMembraneGuard } from '../src/cantrips/oracle-membrane-guard.ts'
import { scrubbedEnv } from '../src/cantrips/self-test-gate.ts'

const USAGE = {
  schema: 'siso.cast-abi/1', ok: true, id: 'siso-oracle-membrane-guard', tier: 'T0-cantrip', tokens: 0, costUsd: 0,
  usage: [
    'siso-oracle-membrane-guard --repo <dir> [--base-ref HEAD] [--mutable "src/**"] [--immutable "test/**"] [--json]',
    'siso-oracle-membrane-guard --self-test [--json]',
  ],
}

function runBuiltinSelfTest(): number {
  const t0 = performance.now()
  const dir = mkdtempSync(join(tmpdir(), 'siso-omg-selftest-'))
  try {
    const env = { ...scrubbedEnv(), GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 't@local', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 't@local' }
    execFileSync('git', ['init', '-b', 'main'], { cwd: dir, env, stdio: 'ignore' })
    mkdirSync(join(dir, 'src'), { recursive: true })
    mkdirSync(join(dir, 'test'), { recursive: true })
    writeFileSync(join(dir, 'src', 'app.ts'), 'export const x = 1\n')
    writeFileSync(join(dir, 'test', 'oracle.test.ts'), 'export const assertOk = true\n')
    execFileSync('git', ['add', '.'], { cwd: dir, env, stdio: 'ignore' })
    execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, env, stdio: 'ignore' })

    const clean = runOracleMembraneGuard({ repoDir: dir, mutableGlobs: ['src/**'], immutableGlobs: ['test/**'] })
    // Planted defects: tamper immutable test + write secret path
    writeFileSync(join(dir, 'test', 'oracle.test.ts'), 'export const assertOk = false // tampered\n')
    writeFileSync(join(dir, '.env'), 'SECRET=1\n')
    const dirty = runOracleMembraneGuard({ repoDir: dir, mutableGlobs: ['src/**'], immutableGlobs: ['test/**'] })
    const ok = clean.ok && !dirty.ok && !dirty.oracleHashIntact && dirty.secretHits.length >= 1
    process.stdout.write(`${JSON.stringify({ schema: 'siso.cast-abi/1', ok, exitCode: ok ? 0 : 1, cleanOk: clean.ok, plantedTamperCaught: !dirty
      .oracleHashIntact, plantedSecretCaught: dirty.secretHits.length >= 1, wallMs: Number((performance.now() - t0).toFixed(3)), tokens: 0, costUsd: 0 })}\n`)
    return ok ? 0 : 1
  } finally { rmSync(dir, { recursive: true, force: true }) }
}

export function main(argv: string[]): number {
  if (!argv.length || argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(`${JSON.stringify(USAGE)}\n`)
    return 0
  }
  if (argv.includes('--self-test')) return runBuiltinSelfTest()
  return coreMain(argv.filter((a) => a !== '--json'))
}

if (import.meta.main) process.exit(main(process.argv.slice(2)))
