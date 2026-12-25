#!/usr/bin/env -S node --no-warnings=ExperimentalWarning
// bin/siso-bin-sync.ts — Idempotent executable shim sync (#1 from NEON-SMS-5).
// Syncs canonical siso-agent-stack/bin/* (+ optional --extra-repo) into --target-dir (~/.local/bin).
// Never clobbers unrelated user binaries. Supports --dry-run, --apply, --prune-bak, --json, --schema, --self-test.
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runBinSync } from '../src/bin-sync.ts'
import { CAST_ABI_SCHEMA, EXIT_FAIL, EXIT_OK, EXIT_USAGE } from '../src/forge/forge-abi.ts'

export const META = {
  schema: CAST_ABI_SCHEMA, abi: CAST_ABI_SCHEMA, id: 'siso-bin-sync', title: 'Idempotent SISO Bin Shim Sync',
  description: 'Idempotently creates executable shims in ~/.local/bin without clobbering unrelated user binaries.',
  tier: 'T0-cantrip', tokens: 0, costUsd: 0,
  exitCodes: { 0: 'pass', 1: 'domain-fail', 2: 'usage-error' },
  inputs: {
    'target-dir': { type: 'path', default: '~/.local/bin', allowAbsolute: true, description: 'Destination bin directory' },
    'source-repo': { type: 'path', allowAbsolute: true, description: 'Primary repo containing bin/' },
    'extra-repo': { type: 'path', allowAbsolute: true, description: 'Optional extra repo containing bin/' },
    apply: { type: 'boolean', default: false, description: 'Write shims (default is dry-run)' },
    'dry-run': { type: 'boolean', default: true, description: 'Plan changes without mutating disk' },
    'prune-bak': { type: 'boolean', default: false, description: 'Prune *.bak* files and dangling symlinks' },
  },
} as const

function runBuiltinSelfTest(): number {
  const t0 = performance.now()
  const dir = mkdtempSync(join(tmpdir(), 'siso-bin-sync-selftest-'))
  try {
    const userBin = join(dir, 'my-unrelated-user-tool')
    const customCollide = join(dir, 'siso-cast')
    const bakFile = join(dir, 'stale.bak-20261214')
    const danglingLink = join(dir, 'dangling-tool')
    writeFileSync(userBin, '#!/bin/sh\necho keep-user\n', { mode: 0o755 })
    writeFileSync(customCollide, '#!/bin/sh\necho custom-override\n', { mode: 0o755 })
    writeFileSync(bakFile, 'old backup\n')
    symlinkSync('/nonexistent/target/tool', danglingLink)

    const dry = runBinSync({ targetDir: dir, apply: false, pruneBak: true })
    const dryDidNotMutate = existsSync(bakFile) && dry.counts.pendingChanges > 0
    const applied = runBinSync({ targetDir: dir, apply: true, pruneBak: true })
    const userPreserved = readFileSync(userBin, 'utf8').includes('keep-user') && readFileSync(customCollide, 'utf8').includes('custom-override')
    const cleaned = !existsSync(bakFile) && !existsSync(danglingLink) && existsSync(join(dir, 'siso-forge'))
    const secondDry = runBinSync({ targetDir: dir, apply: false, pruneBak: true })
    const idempotent = secondDry.counts.pendingChanges === 0
    const ok = dryDidNotMutate && applied.ok && userPreserved && cleaned && idempotent
    process.stdout.write(`${JSON.stringify({ schema: CAST_ABI_SCHEMA, ok, exitCode: ok ? 0 : 1, dryDidNotMutate, userPreserved, cleaned, idempotent,
      created: applied.counts.created, skippedUnmanaged: applied.counts.skippedUnmanaged, wallMs: Number((performance.now() - t0).toFixed(3)), tokens: 0,
        costUsd: 0 })}\n`)
    return ok ? EXIT_OK : EXIT_FAIL
  } finally { rmSync(dir, { recursive: true, force: true }) }
}

export function main(argv: readonly string[]): number {
  if (argv.includes('--help') || argv.includes('-h') || argv.includes('--schema')) {
    process.stdout.write(`${JSON.stringify(META)}\n`)
    return EXIT_OK
  }
  if (argv.includes('--self-test')) return runBuiltinSelfTest()

  let targetDir: string | undefined, sourceRepo: string | undefined, apply = false, pruneBak = false, wantJson = false
  const extraRepos: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] ?? ''
    if (a === '--json') { wantJson = true; continue }
    if (a === '--dry-run') { apply = false; continue }
    if (a === '--apply') { apply = true; continue }
    if (a === '--prune-bak') { pruneBak = true; continue }
    if (a === '--target-dir') { targetDir = argv[++i]; continue }
    if (a.startsWith('--target-dir=')) { targetDir = a.slice('--target-dir='.length); continue }
    if (a === '--source-repo') { sourceRepo = argv[++i]; continue }
    if (a.startsWith('--source-repo=')) { sourceRepo = a.slice('--source-repo='.length); continue }
    if (a === '--extra-repo') { const r = argv[++i]; if (r) extraRepos.push(r); continue }
    if (a.startsWith('--extra-repo=')) { extraRepos.push(a.slice('--extra-repo='.length)); continue }
    console.error(`siso-bin-sync: unknown arg ${a}`)
    return EXIT_USAGE
  }

  const rep = runBinSync({ targetDir, sourceRepo, extraRepos, apply, pruneBak })
  if (wantJson) process.stdout.write(`${JSON.stringify(rep)}\n`)
  else {
    for (const a of rep.actions) process.stdout.write(`${a.kind.padEnd(16)} ${a.name}${a.reason ? ` (${a.reason})` : ''}\n`)
    process.stdout.write(`siso-bin-sync (${rep.mode}): created=${rep.counts.created} updated=${rep.counts.updated} unchanged=${rep.counts
      .unchanged} skipped=${rep.counts.skippedUnmanaged} pruned=${rep.counts.prunedBak + rep.counts.prunedDangling}\n`)
  }
  return rep.exitCode
}

if (import.meta.main) process.exit(main(process.argv.slice(2)))
