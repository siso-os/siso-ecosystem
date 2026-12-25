#!/usr/bin/env -S node --no-warnings=ExperimentalWarning
// bin/siso-ci-stall-guard.ts — Zero-token CI-stall guard CLI, PreToolUse hook, and hook installer.
// Redirects passive CI waits straight to local verification whenever remote runners are offline or missing the label.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// As a hook this starts on about half of all shell commands, and loading the modules below takes most of its time.
// A call that cannot be a CI wait leaves first; every wait isPassiveCiWait knows has one of these words. The input is
// JSON, where a line break is the two characters \n: no word boundary before gh.
const asHook = import.meta.main && process.argv.includes('--hook')
const hookInput = asHook ? readStdin() : ''
if (asHook && !/gh(?:\s|\\)|watch_pull_request/.test(hookInput)) process.exit(0)

const { detectGitHubRepo, evaluateCiStall, runPreToolHook } = await import('../src/ci-stall-guard.ts')
const { syncStallHooks } = await import('../src/ci-stall-hooks.ts')
const { CAST_ABI_SCHEMA, EXIT_FAIL, EXIT_OK, EXIT_USAGE } = await import('../src/forge/forge-abi.ts')

function readStdin(): string {
  try { return readFileSync(0, 'utf8') } catch { return '' }
}

export const META = {
  schema: CAST_ABI_SCHEMA,
  abi: CAST_ABI_SCHEMA,
  id: 'siso-ci-stall-guard',
  title: 'SISO Zero-Token CI-Stall Guard & Hook Installer',
  description: 'Detects offline/missing GitHub Actions runners during passive CI waits and redirects agents to local verification on the current device.',
  tier: 'T0-cantrip',
  tokens: 0,
  costUsd: 0,
  exitCodes: { 0: 'healthy-or-hook-ok', 1: 'stalled-or-drift', 2: 'usage-error' },
  inputs: {
    repo: { type: 'string', description: 'owner/repo to check (defaults to git origin)' },
    label: { type: 'string', description: 'Optional required runner label' },
    cwd: { type: 'path', allowAbsolute: true, description: 'Repository directory to inspect for local verifiers' },
    hook: { type: 'boolean', default: false, description: 'PreToolUse hook mode (reads JSON from stdin, always exits 0)' },
    'install-hooks': { type: 'boolean', default: false, description: 'Install SessionStart refresh + PreToolUse stall-guard hooks' },
    'check-hooks': { type: 'boolean', default: false, description: 'Verify hooks are installed (exit 1 on drift)' },
    'remove-hooks': { type: 'boolean', default: false, description: 'Remove managed stall-guard hooks cleanly' },
    apply: { type: 'boolean', default: false, description: 'Write hook changes (default dry-run)' },
    json: { type: 'boolean', default: false, description: 'Emit structured JSON report' },
  },
} as const

function runBuiltinSelfTest(): number {
  const t0 = performance.now()
  const dir = mkdtempSync(join(tmpdir(), 'siso-ci-stall-selftest-'))
  try {
    mkdirSync(join(dir, 'ops/ci'), { recursive: true })
    writeFileSync(join(dir, 'ops/ci/local-verify.ts'), '// stub\n')
    const offlineFetcher = () => ({ ok: true as const, runners: [{ name: 'r1', status: 'offline', busy: false, labels: ['self-hosted'] }] })
    const ev = evaluateCiStall({ repo: 'acme/app', cwd: dir, cacheDir: join(dir, 'cache'), fetcher: offlineFetcher })
    const hookOut = runPreToolHook(
      JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'gh pr checks 1 --repo acme/app --watch' }, cwd: dir }),
      { cacheDir: join(dir, 'cache'), fetcher: offlineFetcher },
    )
    const noopOut = runPreToolHook(
      JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'git status' }, cwd: dir }),
      { cacheDir: join(dir, 'cache'), fetcher: offlineFetcher },
    )
    mkdirSync(join(dir, '.codex'), { recursive: true })
    writeFileSync(join(dir, '.codex/hooks.json'), JSON.stringify({ hooks: {} }))
    const inst = syncStallHooks({ homeDir: dir, mode: 'apply' })
    const chk = syncStallHooks({ homeDir: dir, mode: 'check' })
    const rem = syncStallHooks({ homeDir: dir, mode: 'remove' })
    const ok = ev.stalled && Boolean(hookOut?.includes('local-verify.ts')) && noopOut === null && inst.ok && chk.ok && rem.ok
    process.stdout.write(`${JSON.stringify({
      schema: CAST_ABI_SCHEMA, ok, exitCode: ok ? 0 : 1, stalled: ev.stalled,
      redirected: Boolean(hookOut), noopQuiet: noopOut === null, hooksVerified: inst.ok && chk.ok && rem.ok,
      wallMs: Number((performance.now() - t0).toFixed(3)), tokens: 0, costUsd: 0,
    })}\n`)
    return ok ? EXIT_OK : EXIT_FAIL
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

export function main(argv: readonly string[]): number {
  if (argv.includes('--help') || argv.includes('-h') || argv.includes('--schema')) {
    process.stdout.write(`${JSON.stringify(META)}\n`)
    return EXIT_OK
  }
  if (argv.includes('--self-test')) return runBuiltinSelfTest()

  if (argv.includes('--hook')) {
    const out = runPreToolHook(hookInput)
    if (out) process.stdout.write(`${out}\n`)
    return EXIT_OK
  }

  let repo: string | undefined, label: string | undefined, cwd: string | undefined, homeDir: string | undefined
  let wantJson = false, installHooks = false, checkHooks = false, removeHooks = false, apply = false, dryRun = false
  const targets: string[] = []

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] ?? ''
    if (a === '--json') { wantJson = true; continue }
    if (a === '--install-hooks') { installHooks = true; continue }
    if (a === '--check-hooks') { checkHooks = true; continue }
    if (a === '--remove-hooks') { removeHooks = true; continue }
    if (a === '--apply') { apply = true; continue }
    if (a === '--dry-run') { dryRun = true; continue }
    if (a === '--repo' || a === '-R') { repo = argv[++i]; continue }
    if (a.startsWith('--repo=')) { repo = a.slice('--repo='.length); continue }
    if (a === '--label') { label = argv[++i]; continue }
    if (a.startsWith('--label=')) { label = a.slice('--label='.length); continue }
    if (a === '--cwd') { cwd = argv[++i]; continue }
    if (a.startsWith('--cwd=')) { cwd = a.slice('--cwd='.length); continue }
    if (a === '--home') { homeDir = argv[++i]; continue }
    if (a.startsWith('--home=')) { homeDir = a.slice('--home='.length); continue }
    if (a === '--target') { const t = argv[++i]; if (t) targets.push(t); continue }
    if (a.startsWith('--target=')) { targets.push(a.slice('--target='.length)); continue }
    console.error(`siso-ci-stall-guard: unknown arg ${a}`)
    return EXIT_USAGE
  }

  if (installHooks || checkHooks || removeHooks) {
    const mode = removeHooks ? 'remove' : checkHooks ? 'check' : apply && !dryRun ? 'apply' : 'dry-run'
    const rep = syncStallHooks({ homeDir, targets, mode })
    if (wantJson) process.stdout.write(`${JSON.stringify(rep)}\n`)
    else {
      for (const a of rep.actions) process.stdout.write(`${a.kind.padEnd(13)} ${a.path}${a.reason ? ` (${a.reason})` : ''}\n`)
      process.stdout.write(`hooks (${rep.mode}): changed=${rep.counts.changed} unchanged=${rep.counts.unchanged} refused=${rep.counts.refused} skipped=${rep
        .counts.skipped}\n`)
    }
    return rep.exitCode
  }

  const effectiveCwd = cwd ?? process.cwd()
  const effectiveRepo = repo ?? detectGitHubRepo(effectiveCwd)
  if (!effectiveRepo) {
    console.error('siso-ci-stall-guard: specify --repo owner/name or run inside a GitHub git checkout')
    return EXIT_USAGE
  }
  const ev = evaluateCiStall({ repo: effectiveRepo, label, cwd: effectiveCwd })
  if (wantJson) process.stdout.write(`${JSON.stringify(ev)}\n`)
  else if (ev.advisory) process.stdout.write(`${ev.advisory}\n`)
  else process.stdout.write(`siso-ci-stall-guard: ok (${ev.repo}: ${ev.runnerProbe.online}/${ev.runnerProbe.total} runners online)\n`)
  return ev.exitCode
}

if (import.meta.main) process.exit(main(process.argv.slice(2)))
