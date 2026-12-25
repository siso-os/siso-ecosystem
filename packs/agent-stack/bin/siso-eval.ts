#!/usr/bin/env node
// bin/siso-eval.ts — Reproducible fleet-failure eval harness & Prompts OS ablation CLI (siso.cast-abi/1).
import { spawnSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { ROOT } from '../src/brand.ts'
import {
  buildArmPrompt, gradeSandbox, loadEvalSuite, materializeSandbox,
  runAblation, runPlantedBugCheck, verifyEvalSuite, type AblationArm,
} from '../src/eval-harness.ts'
import { CAST_ABI_SCHEMA, EXIT_FAIL, EXIT_OK, EXIT_USAGE } from '../src/forge/forge-abi.ts'
import { loadPromptsCatalog } from '../src/prompt-os.ts'
import { must } from '../src/must.ts'

const CLI_SCHEMA = {
  schema: CAST_ABI_SCHEMA, abi: CAST_ABI_SCHEMA, id: 'siso-eval', tier: 'T0-cantrip',
  description: 'Sanitized 30-day fleet-failure evals, planted-bug verification, and Prompts OS with-vs-without ablation.',
  subcommands: ['list', 'verify', 'planted-check', 'export-sandbox', 'grade', 'ablate'],
  exitCodes: { '0': 'ok', '1': 'verify-or-grade-fail', '2': 'usage-error' }, tokens: 0, costUsd: 0,
}

const USAGE = `usage: siso-eval list [--root <dir>] [--json]
       siso-eval verify [--root <dir>] [--json]
       siso-eval planted-check [--id <id>] [--root <dir>] [--json]
       siso-eval export-sandbox <id> --out <dir> [--arm bare|composed|budgeted] [--token-budget N] [--root <dir>] [--json]
       siso-eval grade <id> --dir <sandbox-dir> [--root <dir>] [--json]
       siso-eval ablate [--id <id1,id2>] [--arms bare,composed,budgeted] --runner-cmd "<cmd>" [--token-budget N] [--record-receipts] [--state-dir <d>] \
[--root <dir>] [--json]
       siso-eval --schema | --self-test`

class UsageError extends Error {}
const VALUE_FLAGS = new Set(['root', 'id', 'out', 'dir', 'arm', 'arms', 'token-budget', 'runner-cmd', 'state-dir'])
const ARMS = new Set<AblationArm>(['bare', 'composed', 'budgeted'])

function parseFlags(argv: readonly string[]) {
  const pos: string[] = [], flags = new Map<string, string[]>(), bools = new Set<string>()
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i] ?? ''
    if (!tok.startsWith('--')) { pos.push(tok); continue }
    const key = tok.slice(2), eq = key.indexOf('=')
    if (eq !== -1) { const k = key.slice(0, eq); flags.set(k, [...(flags.get(k) ?? []), key.slice(eq + 1)]); continue }
    if (VALUE_FLAGS.has(key)) {
      const val = argv[++i]
      if (val === undefined) throw new UsageError(`missing value for --${key}`)
      flags.set(key, [...(flags.get(key) ?? []), val])
    } else bools.add(key)
  }
  return { pos, flags, bools }
}

function runSelfTest() {
  const ver = verifyEvalSuite(ROOT)
  const planted = loadEvalSuite(ROOT).fixtures.map(runPlantedBugCheck)
  const plantedDefectCaught = planted.length > 0 && planted.every((p) => p.plantedBugFailed && p.goodCandidatePassed)
  return { ok: ver.ok && plantedDefectCaught, fixtures: ver.fixtures, plantedVerified: ver.plantedVerified, plantedDefectCaught }
}

export function main(argv: readonly string[] = process.argv.slice(2)): number {
  if (argv.length === 0 || argv.includes('--help') || argv.includes('-h')) { console.log(USAGE); return EXIT_OK }
  if (argv.includes('--schema')) { console.log(JSON.stringify(CLI_SCHEMA, null, 2)); return EXIT_OK }
  if (argv.includes('--self-test')) {
    const res = runSelfTest()
    console.log(JSON.stringify({ schema: CAST_ABI_SCHEMA, scriptId: 'siso-eval', ...res, tokens: 0, costUsd: 0 }, null, 2))
    return res.ok ? EXIT_OK : EXIT_FAIL
  }
  let parsed: ReturnType<typeof parseFlags>
  try { parsed = parseFlags(argv) } catch (e) { console.error(`siso-eval: ${(e as Error).message}`); return EXIT_USAGE }

  const [cmd, ...rest] = parsed.pos, { flags, bools } = parsed, asJson = bools.has('json')
  const first = (k: string) => flags.get(k)?.at(-1)
  const root = first('root') ? resolve(must(first('root'))) : ROOT

  try {
    if (cmd === 'verify') {
      const rep = verifyEvalSuite(root)
      if (asJson) console.log(JSON.stringify(rep, null, 2))
      else if (rep.ok) console.log(`ok: ${rep.fixtures} eval fixtures verified (${rep.plantedVerified}/${rep
        .fixtures} planted-bug checked, 0 leaks, 0 blind-leaks)`)
      else { console.error(`verify failed (${rep.findings.length} finding(s)):`);
        for (const f of rep.findings) console.error(`  [${f.code}] ${f.where}: ${f.msg}`) }
      return rep.ok ? EXIT_OK : EXIT_FAIL
    }
    const suite = loadEvalSuite(root)
    if (cmd === 'list') {
      if (asJson) console.log(JSON.stringify({ fixtures: suite.fixtures }, null, 2))
      else for (const fx of suite.fixtures) console
        .log(`  ${fx.id.padEnd(36)} [${fx.cluster.padEnd(36)}] 30d=${fx.observed30d.verifiedSessions}/${fx.observed30d.broadSignalThreads} ${fx.title}`)
      return EXIT_OK
    }
    if (cmd === 'planted-check') {
      const id = first('id')
      const list = id ? [suite.byId.get(id)] : [...suite.fixtures]
      if (list.some((x) => !x)) throw new UsageError(`unknown fixture "${id}"`)
      const results = (list as typeof suite.fixtures).map(runPlantedBugCheck)
      const ok = results.every((r) => r.ok)
      if (asJson) console.log(JSON.stringify({ ok, results }, null, 2))
      else for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'} ${r.fixtureId}: ${r.detail}`)
      return ok ? EXIT_OK : EXIT_FAIL
    }
    if (cmd === 'export-sandbox') {
      const id = rest[0] ?? first('id'), out = first('out'), arm = (first('arm') ?? 'bare') as AblationArm
      if (!id || !out) throw new UsageError('export-sandbox requires <id> and --out <dir>')
      if (!ARMS.has(arm)) throw new UsageError('--arm must be bare, composed, or budgeted')
      const fx = suite.byId.get(id)
      if (!fx) throw new UsageError(`unknown fixture "${id}"`)
      const tokenBudget = first('token-budget') ? Number(first('token-budget')) : 12000
      const sandboxDir = materializeSandbox(fx, out)
      const spec = buildArmPrompt(loadPromptsCatalog(root), fx, arm, tokenBudget)
      const promptPath = join(resolve(out), `${fx.sandboxName}.prompt.txt`)
      mkdirSync(resolve(out), { recursive: true })
      writeFileSync(promptPath, spec.prompt, 'utf8')
      console.log(JSON.stringify({ ok: true, fixtureId: fx.id, arm, sandboxDir, promptPath, estimatedPromptTokens: spec.estimatedPromptTokens }, null, 2))
      return EXIT_OK
    }
    if (cmd === 'grade') {
      const id = rest[0] ?? first('id'), dir = first('dir')
      if (!id || !dir) throw new UsageError('grade requires <id> and --dir <sandbox-dir>')
      const fx = suite.byId.get(id)
      if (!fx) throw new UsageError(`unknown fixture "${id}"`)
      const res = gradeSandbox(fx, resolve(dir))
      console.log(JSON.stringify(res, null, 2))
      return res.passed ? EXIT_OK : EXIT_FAIL
    }
    if (cmd === 'ablate') {
      const runnerCmd = first('runner-cmd')
      if (!runnerCmd) throw new UsageError('ablate requires --runner-cmd "<shell command>"')
      const fixtureIds = first('id') ? must(first('id')).split(',').map((s) => s.trim()).filter(Boolean) : undefined
      const arms = (first('arms') ? must(first('arms')).split(',').map((s) => s.trim()) : ['bare', 'composed', 'budgeted']) as AblationArm[]
      if (arms.some((a) => !ARMS.has(a))) throw new UsageError('--arms values must be bare, composed, or budgeted')
      const report = runAblation({
        root, fixtureIds, arms,
        tokenBudget: first('token-budget') ? Number(first('token-budget')) : 12000,
        recordReceipts: bools.has('record-receipts'),
        stateDir: first('state-dir'),
        runner: ({ fixture, arm, sandboxDir, promptSpec, tokenBudget }) => {
          const r = spawnSync('/bin/sh', ['-c', runnerCmd], {
            cwd: sandboxDir, encoding: 'utf8', input: promptSpec.prompt, timeout: 120_000,
            env: {
              ...process.env,
              SISO_EVAL_ARM: arm,
              SISO_EVAL_TARGET: fixture.targetFile,
              SISO_EVAL_SANDBOX: sandboxDir,
              SISO_EVAL_TOKEN_BUDGET: String(tokenBudget),
            },
          })
          return { outputTokens: Math.ceil((r.stdout?.length ?? 0) / 4) }
        },
      })
      console.log(JSON.stringify(report, null, 2))
      return EXIT_OK
    }
    throw new UsageError(`unknown subcommand "${String(cmd)}"`)
  } catch (e) {
    console.error(`siso-eval: ${(e as Error).message}`)
    return e instanceof UsageError ? EXIT_USAGE : EXIT_FAIL
  }
}

if (import.meta.main) process.exitCode = main()
