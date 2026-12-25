#!/usr/bin/env -S node --no-warnings=ExperimentalWarning
// bin/siso-self-test-gate.ts — Executable CLI wrapper for src/cantrips/self-test-gate.ts (CANTRIP-01).
// Supports --json, --self-test, --help, and all runSelfTestGate flags (--validator, --fixtures, --target-glob, --cwd).
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { main as coreMain, runSelfTestGate, runSpellVerifySelfTest } from '../src/cantrips/self-test-gate.ts'

const USAGE = {
  schema: 'siso.cast-abi/1', ok: true, id: 'siso-self-test-gate', tier: 'T0-cantrip', tokens: 0, costUsd: 0,
  usage: [
    'siso-self-test-gate --validator "<cmd>" --fixtures <dir> --target-glob "<glob>" [--cwd <dir>] [--json]',
    'siso-self-test-gate --self-test [--json]',
  ],
}

function runBuiltinSelfTest(): number {
  const t0 = performance.now()
  const dir = mkdtempSync(join(tmpdir(), 'siso-stg-selftest-'))
  try {
    writeFileSync(join(dir, 'valid.mjs'), 'export const x = 1;\n')
    writeFileSync(join(dir, 'defect.mjs'), 'export const broken = (\n')
    writeFileSync(join(dir, 'target.mjs'), 'export const ok = 2;\n')
    const realPass = runSelfTestGate({ validator: ['node', '--check'], fixturesDir: dir, targetGlob: 'target.mjs', cwd: dir })
    const noopCaught = runSelfTestGate({ validator: ['node', '-e', 'process.exit(0)'], fixturesDir: dir, targetGlob: 'target.mjs', cwd: dir })
    const spellGate = runSpellVerifySelfTest()
    const ok = realPass.ok && !noopCaught.ok && noopCaught.exitCode === 1 && spellGate.ok
    process.stdout.write(`${JSON.stringify({ schema: 'siso.cast-abi/1', ok, exitCode: ok ? 0 : 1, realValidatorPassed: realPass.ok,
      plantedNoopCaught: !noopCaught.ok, spellVerifySelfTestOk: spellGate.ok, wallMs: Number((performance.now() - t0).toFixed(3)), tokens: 0, costUsd: 0 })}\n`)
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
