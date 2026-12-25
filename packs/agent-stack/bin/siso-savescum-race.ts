#!/usr/bin/env -S node --no-warnings=ExperimentalWarning
// bin/siso-savescum-race.ts — Executable CLI wrapper for src/savescum/savescum-race.ts (CANTRIP-04).
// Supports --json, --self-test, --help, and --repo/--patches/--cantrip/--auto-gc-loose/--clone-base.
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { scrubbedEnv } from '../src/cantrips/self-test-gate.ts'
import { main as coreMain, runSavescumRace } from '../src/savescum/savescum-race.ts'

const USAGE = {
  schema: 'siso.cast-abi/1', ok: true, id: 'siso-savescum-race', tier: 'T0-cantrip', tokens: 0, costUsd: 0,
  usage: [
    'siso-savescum-race --repo <dir> --patches <manifest.json> --cantrip "<cmd>" [--json]',
    'siso-savescum-race --self-test [--json]',
  ],
}

async function runBuiltinSelfTest(): Promise<number> {
  const t0 = performance.now()
  const dir = mkdtempSync(join(tmpdir(), 'siso-savescum-selftest-'))
  try {
    const env = { ...scrubbedEnv(), GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 't@local', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 't@local' }
    execFileSync('git', ['init', '-b', 'main'], { cwd: dir, env, stdio: 'ignore' })
    writeFileSync(join(dir, 'calc.mjs'), 'export const add = (a, b) => a - b;\n')
    execFileSync('git', ['add', '.'], { cwd: dir, env, stdio: 'ignore' })
    execFileSync('git', ['commit', '-m', 'buggy base'], { cwd: dir, env, stdio: 'ignore' })

    const verifyCmd = ['node', '-e', 'import("./calc.mjs").then((m) => process.exit(m.add(2, 3) === 5 ? 0 : 1))']
    const race = await runSavescumRace({
      repoDir: dir,
      cantrip: verifyCmd,
      patches: [
        { id: 'bad-planted', files: { 'calc.mjs': 'export const add = (a, b) => a * b;\n' } },
        { id: 'good-fix', files: { 'calc.mjs': 'export const add = (a, b) => a + b;\n' } },
      ],
    })
    const allBad = await runSavescumRace({
      repoDir: dir,
      cantrip: verifyCmd,
      patches: [{ id: 'still-broken', files: { 'calc.mjs': 'export const add = (a, b) => 0;\n' } }],
    })
    const ok = race.ok && race.winnerId === 'good-fix' && Boolean(race.mergedTreeOid) && !allBad.ok && allBad.exitCode === 1
    process.stdout.write(`${JSON.stringify({ schema: 'siso.cast-abi/1', ok, exitCode: ok ? 0 : 1, winnerId: race.winnerId, forkStrategy: race.forkStrategy,
      allBadRejected: !allBad.ok, wallMs: Number((performance.now() - t0).toFixed(3)), tokens: 0, costUsd: 0 })}\n`)
    return ok ? 0 : 1
  } finally { rmSync(dir, { recursive: true, force: true }) }
}

export async function main(argv: string[]): Promise<number> {
  if (!argv.length || argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(`${JSON.stringify(USAGE)}\n`)
    return 0
  }
  if (argv.includes('--self-test')) return runBuiltinSelfTest()
  return coreMain(argv.filter((a) => a !== '--json'))
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)))
