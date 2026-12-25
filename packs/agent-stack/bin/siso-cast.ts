#!/usr/bin/env -S node --no-warnings=ExperimentalWarning
// bin/siso-cast.ts — 1-verb instant-discovery push-button runner with <5ms menu index & casts.jsonl telemetry.
// Usage:
//   siso-cast menu [--registry <dir>] [--json]
//   siso-cast <script-id> [script-args...] [--registry <dir>] [--timeout-ms <ms>] [--dry-run] [--json]
//   siso-cast --self-test
// Zero external dependencies. Node 22+ native ESM TypeScript. Strict JSON stdout; diagnostics on stderr.
import { mkdtempSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { buildCastMenu, castScript, splitDispatcherArgs } from '../src/forge/cast-dispatch.ts'
import { EXIT_DEOPT, EXIT_FAIL, EXIT_OK, INDEX_SCHEMA, readCastTelemetry } from '../src/forge/forge-abi.ts'
import { forgeNew } from '../src/forge/meta-generators.ts'

const DEFAULT_REGISTRY = process.env['SISO_FORGE_REGISTRY'] || join(homedir(), '.siso', 'forge-registry')

function runSelfTest(): number {
  const t0 = performance.now()
  const dir = mkdtempSync(join(tmpdir(), 'siso-cast-selftest-'))
  try {
    const forged = forgeNew({
      id: 'js-check', title: 'JS Check', inputs: { file: { type: 'path', required: true, allowAbsolute: false } },
      cmdTemplate: 'node --check {{file}}', outDir: dir,
    })
    const menu = buildCastMenu(dir)
    const dry = castScript({ id: 'js-check', registryDir: dir, args: ['--file', 'x.mjs', '--dry-run', '--json'] })
    const ood = castScript({ id: 'js-check', registryDir: dir, args: ['--unknown-ood-flag', '1'] })
    const tel = readCastTelemetry(dir)
    const ok = forged.ok && menu.count === 1 && menu.withinTokenBudget && dry.exitCode === 0 && ood.exitCode === EXIT_DEOPT && ood.deopt && tel.length === 2
    process.stdout.write(`${JSON.stringify({ schema: INDEX_SCHEMA, ok, exitCode: ok ? 0 : 1, menuCount: menu.count, dryOk: dry.exitCode === 0,
      oodDeoptExit75: ood.exitCode === EXIT_DEOPT, telemetryRows: tel.length, wallMs: Number((performance.now() - t0).toFixed(3)), tokens: 0, costUsd: 0 })}\n`)
    return ok ? EXIT_OK : EXIT_FAIL
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

export function main(argv: readonly string[]): number {
  const first = argv[0]
  if (!first || first === '--help' || first === '-h') {
    process.stdout.write(`${JSON.stringify({
      schema: INDEX_SCHEMA, ok: true,
      usage: [
        'siso-cast menu [--registry <dir>] [--json]',
        'siso-cast <script-id> [args...] [--registry <dir>] [--timeout-ms <ms>] [--dry-run] [--json]',
        'siso-cast --self-test',
      ],
      tokens: 0, costUsd: 0,
    })}\n`)
    return EXIT_OK
  }
  if (first === '--self-test') return runSelfTest()
  if (first === 'menu' || first === 'list') {
    const { registryDir, wantJson } = splitDispatcherArgs(argv.slice(1), DEFAULT_REGISTRY)
    const includeBuiltins = resolve(registryDir) === resolve(DEFAULT_REGISTRY)
    const report = buildCastMenu(registryDir, { includeBuiltins })
    if (wantJson) process.stdout.write(`${JSON.stringify(report)}\n`)
    else process.stdout.write(report.menuLines.length > 0 ? `${report.menuLines.join('\n')}\n` : '(no forged scripts registered)\n')
    return EXIT_OK
  }
  const { registryDir, timeoutMs, passthrough } = splitDispatcherArgs(argv.slice(1), DEFAULT_REGISTRY)
  const includeBuiltins = resolve(registryDir) === resolve(DEFAULT_REGISTRY)
  const res = castScript({ id: first, registryDir, args: passthrough, timeoutMs, includeBuiltins })
  if (res.stderr) process.stderr.write(res.stderr)
  process.stdout.write(res.stdout)
  return res.exitCode
}

if (import.meta.main) process.exit(main(process.argv.slice(2)))
