#!/usr/bin/env -S node --no-warnings=ExperimentalWarning
// bin/siso-forge.ts — Meta-script CLI that forges tested, self-testing $0 T0-cantrip push-button scripts.
// Modes: new | from-traces | from-ci | from-mcp | evolve | pretool-nudge | trace-tap | --self-test | --help
// Zero external dependencies. Node 22+ native ESM TypeScript. Strict JSON stdout; diagnostics on stderr.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EXIT_FAIL, EXIT_OK, EXIT_USAGE, FORGE_SCHEMA, type InputSchemaMap } from '../src/forge/forge-abi.ts'
import { forgeFromCi } from '../src/forge/from-ci.ts'
import { forgeFromMcp } from '../src/forge/from-mcp.ts'
import { forgeFromTraces } from '../src/forge/from-traces.ts'
import { forgeEvolve, forgeNew } from '../src/forge/meta-generators.ts'
import { appendTraceTap, pretoolNudge } from '../src/forge/trace-tap.ts'
import { isRecord, parseJson, tryParseJson } from '../src/parse-json.ts'
import { reportError } from '../src/report-error.ts'

function parseFlagMap(argv: readonly string[]): Record<string, string | boolean> {
  const out: Record<string, string | boolean> = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] ?? ''
    if (!a.startsWith('--')) continue
    const eq = a.indexOf('=')
    if (eq >= 0) out[a.slice(2, eq)] = a.slice(eq + 1)
    else {
      const k = a.slice(2)
      const next = argv[i + 1]
      if (next === undefined || next.startsWith('--')) out[k] = true
      else { out[k] = next; i++ }
    }
  }
  return out
}

function runForgeSelfTest(): number {
  const t0 = performance.now()
  const dir = mkdtempSync(join(tmpdir(), 'siso-forge-cli-selftest-'))
  try {
    const reg = join(dir, 'reg')
    const okNew = forgeNew({
      id: 'js-check', title: 'JS Syntax Check', inputs: { file: { type: 'path', required: true, allowAbsolute: false } },
      cmdTemplate: 'node --check {{file}}', outDir: reg,
    })
    const badNoop = forgeNew({
      id: 'noop-bad', title: 'Planted Noop', inputs: { file: { type: 'path', required: true, allowAbsolute: false } },
      cmdTemplate: 'node -e "process.exit(0)"', outDir: reg,
    })
    const nudgeHit = pretoolNudge({ cmd: 'git status --short && git log -n 5', registryDir: reg })
    const ok = okNew.ok && !badNoop.ok && nudgeHit.matched && nudgeHit.wallMs < 50
    process.stdout.write(`${JSON.stringify({ schema: FORGE_SCHEMA, ok, exitCode: ok ? 0 : 1, happyForgeOk: okNew.ok, plantedNoopRefused: !badNoop.ok,
      nudgeMatched: nudgeHit.matched, wallMs: Number((performance.now() - t0).toFixed(3)), tokens: 0, costUsd: 0 })}\n`)
    return ok ? EXIT_OK : EXIT_FAIL
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

export function parseInputSchema(text: string): InputSchemaMap {
  const value = parseJson(text)
  if (!isInputSchemaMap(value)) throw new TypeError('expected an object of { "<name>": { "type": ... } }')
  return value
}
const isInputSchemaMap = (v: unknown): v is InputSchemaMap => isRecord(v)
  && Object.values(v).every((field) => isRecord(field) && typeof field['type'] === 'string')

function main(argv: readonly string[]): number {
  const cmd = argv[0]
  const flags = parseFlagMap(argv.slice(1))

  if (!cmd || cmd === '--help' || cmd === '-h') {
    process.stdout.write(`${JSON.stringify({
      schema: FORGE_SCHEMA, ok: true,
      commands: [
        'new --id <slug> --title <title> --inputs <json> (--cmd-template <cmd> | --handler-file <path>) --out <registry>',
        'from-traces --traces <jsonl> --id <slug> [--min-runs 3] --out <registry>',
        'from-ci --repo <dir> [--id <slug>] --out <registry> [--force]',
        'from-mcp --spec <tools.json> --id <slug> --out <registry> [--force]',
        'evolve [--id <slug>] --registry <dir> [--deopt-threshold 0.25] [--gc] [--dry-run]',
        'pretool-nudge --cmd "<shell>" [--registry <dir>] [--json]',
        'trace-tap --log <jsonl> --run <id> --spell <slug> --cmd "<shell>" --exit <n> [--wall-ms <ms>] [--tokens <n>]',
      ],
      tokens: 0, costUsd: 0,
    })}\n`)
    return EXIT_OK
  }
  if (cmd === '--self-test') return runForgeSelfTest()

  if (cmd === 'new') {
    const id = String(flags['id'] ?? ''), title = String(flags['title'] ?? ''), outDir = String(flags['out'] ?? flags['registry'] ?? '')
    if (!id || !title || !outDir) {
      process.stdout.write(`${JSON.stringify({ schema: FORGE_SCHEMA, ok: false, exitCode: EXIT_USAGE, mode: 'new', reason: 'required: --id, --title, --out',
        tokens: 0, costUsd: 0 })}\n`)
      return EXIT_USAGE
    }
    let inputs: InputSchemaMap = {}
    if (typeof flags['inputs'] === 'string' && flags['inputs'].trim()) {
      try { inputs = parseInputSchema(flags['inputs']) } catch (e) {
        process.stdout.write(`${JSON.stringify({ schema: FORGE_SCHEMA, ok: false, exitCode: EXIT_USAGE, mode: 'new',
          reason: `invalid --inputs JSON: ${(e as Error).message}`, tokens: 0, costUsd: 0 })}\n`)
        return EXIT_USAGE
      }
    }
    let sampleInputs: Record<string, unknown> | undefined
    if (typeof flags['sample-inputs'] === 'string') {
      const sample = tryParseJson(flags['sample-inputs'])
      if (isRecord(sample)) sampleInputs = sample
      else reportError('--sample-inputs ignored', new TypeError('not a JSON object'))
    }
    const receipt = forgeNew({
      id, title, description: typeof flags['description'] === 'string' ? flags['description'] : undefined, inputs,
      cmdTemplate: typeof flags['cmd-template'] === 'string' ? flags['cmd-template'] : undefined,
      handlerFile: typeof flags['handler-file'] === 'string' ? flags['handler-file'] : undefined,
      outDir, triggers: typeof flags['triggers'] === 'string' ? flags['triggers'].split(',').map((s) => s.trim()).filter(Boolean) : undefined,
      targetCastMs: typeof flags['target-ms'] === 'string' ? Number(flags['target-ms']) : undefined,
      savedTokensEst: typeof flags['saved-tokens'] === 'string' ? Number(flags['saved-tokens']) : undefined,
      savedWallMsEst: typeof flags['saved-ms'] === 'string' ? Number(flags['saved-ms']) : undefined,
      sampleInputs, force: Boolean(flags['force']),
    })
    if (!receipt.ok && receipt.reason) console.error(`siso-forge new: ${receipt.reason}`)
    process.stdout.write(`${JSON.stringify(receipt)}\n`)
    return receipt.exitCode
  }

  if (cmd === 'from-traces') {
    const tracesPath = String(flags['traces'] ?? ''), id = String(flags['id'] ?? ''), outDir = String(flags['out'] ?? flags['registry'] ?? '')
    if (!tracesPath || !id || !outDir) {
      process.stdout.write(`${JSON.stringify({ schema: FORGE_SCHEMA, ok: false, exitCode: EXIT_USAGE, mode: 'from-traces',
        reason: 'required: --traces, --id, --out', tokens: 0, costUsd: 0 })}\n`)
      return EXIT_USAGE
    }
    const receipt = forgeFromTraces({
      tracesPath, id, spell: typeof flags['spell'] === 'string' ? flags['spell'] : undefined,
      title: typeof flags['title'] === 'string' ? flags['title'] : undefined,
      minRuns: typeof flags['min-runs'] === 'string' ? Number(flags['min-runs']) : 3,
      outDir, force: Boolean(flags['force']),
    })
    if (!receipt.ok && receipt.reason) console.error(`siso-forge from-traces: ${receipt.reason}`)
    process.stdout.write(`${JSON.stringify(receipt)}\n`)
    return receipt.exitCode
  }

  if (cmd === 'from-ci') {
    const repoDir = String(flags['repo'] ?? ''), outDir = String(flags['out'] ?? flags['registry'] ?? '')
    if (!repoDir || !outDir) {
      process.stdout.write(`${JSON.stringify({ schema: FORGE_SCHEMA, ok: false, exitCode: EXIT_USAGE, mode: 'from-ci', reason: 'required: --repo, --out',
        tokens: 0, costUsd: 0 })}\n`)
      return EXIT_USAGE
    }
    const receipt = forgeFromCi({ repoDir, id: typeof flags['id'] === 'string' ? flags['id'] : undefined, outDir, force: Boolean(flags['force']) })
    if (!receipt.ok && receipt.reason) console.error(`siso-forge from-ci: ${receipt.reason}`)
    process.stdout.write(`${JSON.stringify(receipt)}\n`)
    return receipt.exitCode
  }

  if (cmd === 'from-mcp') {
    const specPath = String(flags['spec'] ?? ''), id = String(flags['id'] ?? ''), outDir = String(flags['out'] ?? flags['registry'] ?? '')
    if (!specPath || !id || !outDir) {
      process.stdout.write(`${JSON.stringify({ schema: FORGE_SCHEMA, ok: false, exitCode: EXIT_USAGE, mode: 'from-mcp', reason: 'required: --spec, --id, --out',
        tokens: 0, costUsd: 0 })}\n`)
      return EXIT_USAGE
    }
    const receipt = forgeFromMcp({ specPath, id, title: typeof flags['title'] === 'string' ? flags['title'] : undefined, outDir,
      force: Boolean(flags['force']) })
    if (!receipt.ok && receipt.reason) console.error(`siso-forge from-mcp: ${receipt.reason}`)
    process.stdout.write(`${JSON.stringify(receipt)}\n`)
    return receipt.exitCode
  }

  if (cmd === 'evolve') {
    const registryDir = String(flags['registry'] ?? flags['out'] ?? '')
    if (!registryDir) {
      process.stdout.write(`${JSON.stringify({ schema: FORGE_SCHEMA, ok: false, exitCode: EXIT_USAGE, mode: 'evolve', reason: 'required: --registry <dir>',
        tokens: 0, costUsd: 0 })}\n`)
      return EXIT_USAGE
    }
    const receipt = forgeEvolve({
      registryDir, id: typeof flags['id'] === 'string' ? flags['id'] : undefined,
      deoptThreshold: typeof flags['deopt-threshold'] === 'string' ? Number(flags['deopt-threshold']) : 0.25,
      minCastsForDeoptFlag: typeof flags['min-casts'] === 'string' ? Number(flags['min-casts']) : 2,
      gc: Boolean(flags['gc']), dryRun: Boolean(flags['dry-run']),
    })
    if (!receipt.ok && receipt.reason) console.error(`siso-forge evolve: ${receipt.reason}`)
    process.stdout.write(`${JSON.stringify(receipt)}\n`)
    return receipt.exitCode
  }

  if (cmd === 'pretool-nudge') {
    const shellCmd = String(flags['cmd'] ?? '')
    if (!shellCmd) {
      process.stdout.write(`${JSON.stringify({ schema: FORGE_SCHEMA, ok: false, exitCode: EXIT_USAGE, mode: 'pretool-nudge',
        reason: 'required: --cmd "<shell>"', tokens: 0, costUsd: 0 })}\n`)
      return EXIT_USAGE
    }
    const rep = pretoolNudge({ cmd: shellCmd, registryDir: typeof flags['registry'] === 'string' ? flags['registry'] : undefined })
    process.stdout.write(`${JSON.stringify(rep)}\n`)
    return EXIT_OK
  }

  if (cmd === 'trace-tap') {
    const logPath = String(flags['log'] ?? ''), runId = String(flags['run'] ?? ''), spell = String(flags['spell'] ?? ''), shellCmd = String(flags['cmd'] ?? '')
    if (!logPath || !runId || !spell || !shellCmd) {
      process.stdout.write(`${JSON.stringify({ schema: FORGE_SCHEMA, ok: false, exitCode: EXIT_USAGE, mode: 'trace-tap',
        reason: 'required: --log, --run, --spell, --cmd', tokens: 0, costUsd: 0 })}\n`)
      return EXIT_USAGE
    }
    const exitCode = typeof flags['exit'] === 'string' ? Number(flags['exit']) : 0
    const row = appendTraceTap(logPath, {
      runId, spell, seq: typeof flags['seq'] === 'string' ? Number(flags['seq']) : 0,
      kind: (typeof flags['kind'] === 'string' ? flags['kind'] : 'bash') as 'bash' | 'check' | 'tool' | 'edit' | 'hook',
      command: shellCmd, exitCode, passed: exitCode === 0,
      wallMs: typeof flags['wall-ms'] === 'string' ? Number(flags['wall-ms']) : undefined,
      tokens: typeof flags['tokens'] === 'string' ? Number(flags['tokens']) : undefined,
    })
    process.stdout.write(`${JSON.stringify({ ok: true, row, tokens: 0, costUsd: 0 })}\n`)
    return EXIT_OK
  }

  process.stdout.write(`${JSON.stringify({ schema: FORGE_SCHEMA, ok: false, exitCode: EXIT_USAGE, reason: `unknown command "${cmd}"`, tokens: 0, costUsd: 0 }
    )}\n`)
  console.error(`siso-forge: unknown command "${cmd}"`)
  return EXIT_USAGE
}

if (import.meta.main) process.exit(main(process.argv.slice(2)))
