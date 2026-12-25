#!/usr/bin/env -S node --no-warnings=ExperimentalWarning
// src/forge/buttons/pr-preflight.ts — $0 T0-cantrip button: changed files, ahead/behind, leak scan, and bullshit scan.
import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { scanText } from '../../bullshit-detector.ts'
import { scanForLeaks } from '../../leak.ts'
import { CAST_ABI_SCHEMA, checkUnsafeToken, DEOPT_PACKET_SCHEMA, EXIT_DEOPT, EXIT_FAIL, EXIT_OK, scrubbedEnv, SECRET_PATH_RE } from '../forge-abi.ts'

const META = {
  schema: CAST_ABI_SCHEMA, abi: CAST_ABI_SCHEMA, id: 'pr-preflight', title: 'Zero-Cost PR Preflight Gate',
  description: 'Single-call PR branch diff, ahead/behind, secret/leak scan, and markdown bullshit-detector gate.',
  tier: 'T0-cantrip', tokens: 0, costUsd: 0,
  exitCodes: { 0: 'pass', 1: 'domain-fail', 2: 'usage-or-unreadable', 75: 'deopt-bailout' },
  inputs: {
    repo: { type: 'path', default: '.', allowAbsolute: true, description: 'Target git repository path' },
    base: { type: 'string', default: 'origin/main', description: 'Base git ref for diff comparison' },
  },
} as const

function gitOut(cwd: string, args: string[], env: NodeJS.ProcessEnv): { ok: boolean; stdout: string } {
  try {
    return { ok: true, stdout: execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 10_000 }) }
  } catch { return { ok: false, stdout: '' } }
}

function deopt(reason: string, received: Record<string, unknown>, t0: number, tier: 'T1-ritual' | 'T2-high' = 'T1-ritual') {
  return {
    schema: DEOPT_PACKET_SCHEMA, ok: false, exitCode: EXIT_DEOPT as 75, deopt: true, scriptId: META.id,
    deoptReason: reason, escalationTier: tier, received, expectedSchema: META.inputs,
    wallMs: Number((performance.now() - t0).toFixed(3)), tokens: 0 as const, costUsd: 0 as const,
  }
}

function runPrPreflight(opts: { repo?: string; base?: string; cwd?: string; dryRun?: boolean } = {}) {
  const t0 = performance.now()
  const repoArg = opts.repo ?? '.', requestedBase = opts.base ?? 'origin/main', cwd = opts.cwd ?? process.cwd()
  const badRepo = checkUnsafeToken(repoArg, { allowAbsolute: true })
  if (badRepo) return deopt(`membrane: ${badRepo}`, { repo: repoArg }, t0, 'T2-high')
  const badBase = checkUnsafeToken(requestedBase, { allowAbsolute: false })
  if (badBase) return deopt(`membrane: ${badBase}`, { base: requestedBase }, t0, 'T2-high')

  const repoDir = resolve(cwd, repoArg)
  const env = scrubbedEnv()
  if (!existsSync(repoDir) || !gitOut(repoDir, ['rev-parse', '--is-inside-work-tree'], env).ok) {
    return deopt(`not a git repository: ${repoDir}`, { repo: repoArg }, t0)
  }
  if (opts.dryRun) {
    return { schema: CAST_ABI_SCHEMA, ok: true, dryRun: true, exitCode: EXIT_OK, scriptId: META.id, repo: repoDir, requestedBase, plannedChecks: ['git diff',
      'secret-path', 'scanForLeaks', 'scanText(md)'], wallMs: Number((performance.now() - t0).toFixed(3)), tokens: 0 as const, costUsd: 0 as const }
  }

  let resolvedBase = requestedBase
  if (!gitOut(repoDir, ['rev-parse', '--verify', resolvedBase], env).ok) {
    if (requestedBase === 'origin/main') {
      const found = ['main', 'master', 'HEAD'].find((ref) => gitOut(repoDir, ['rev-parse', '--verify', ref], env).ok)
      if (!found) return deopt('no resolvable base ref (tried origin/main, main, master, HEAD)', { base: requestedBase }, t0)
      resolvedBase = found
    } else return deopt(`requested base ref "${requestedBase}" not found in ${repoDir}`, { base: requestedBase }, t0)
  }

  const branchRes = gitOut(repoDir, ['rev-parse', '--abbrev-ref', 'HEAD'], env)
  const branch = branchRes.ok ? branchRes.stdout.trim() : 'HEAD'
  let ahead = 0, behind = 0
  const lr = gitOut(repoDir, ['rev-list', '--left-right', '--count', `${resolvedBase}...HEAD`], env)
  if (lr.ok) { const [b, a] = lr.stdout.trim().split(/\s+/); behind = Number(b ?? 0) || 0; ahead = Number(a ?? 0) || 0 }

  const changedSet = new Set<string>()
  for (const args of [['diff', '--name-only', resolvedBase], ['diff', '--cached', '--name-only'], ['ls-files', '--others', '--exclude-standard']]) {
    const r = gitOut(repoDir, args, env)
    if (r.ok) for (const l of r.stdout.split('\n')) { const p = l.trim(); if (p) changedSet.add(p) }
  }
  const changedFiles = [...changedSet].toSorted()

  const secretFindings: { file: string; kind: string; rule: string; sample: string }[] = []
  const bullshitFindings: { file: string; line: number; rule: string; match: string }[] = []
  for (const rel of changedFiles) {
    if (SECRET_PATH_RE.test(rel)) secretFindings.push({ file: rel, kind: 'path', rule: 'secret-path', sample: '[protected path]' })
    const abs = join(repoDir, rel)
    if (!existsSync(abs) || !lstatSync(abs).isFile() || lstatSync(abs).size > 512 * 1024) continue
    const buf = readFileSync(abs)
    if (buf.includes(0)) continue
    const text = buf.toString('utf8')
    for (const f of scanForLeaks(text)) secretFindings.push({ file: rel, kind: f.kind, rule: f.rule, sample: f.sample })
    if (rel.toLowerCase().endsWith('.md')) bullshitFindings.push(...scanText(text, rel))
  }

  const readyForPr = secretFindings.length === 0 && bullshitFindings.length === 0
  return {
    schema: CAST_ABI_SCHEMA, ok: readyForPr, exitCode: readyForPr ? EXIT_OK : EXIT_FAIL, scriptId: META.id,
    repo: repoDir, branch, requestedBase, resolvedBase, ahead, behind, changedCount: changedFiles.length,
    changedFiles: changedFiles.slice(0, 50), secretFindingCount: secretFindings.length, secretFindings: secretFindings.slice(0, 20),
    bullshitFindingCount: bullshitFindings.length, bullshitFindings: bullshitFindings.slice(0, 20), readyForPr,
    wallMs: Number((performance.now() - t0).toFixed(3)), tokens: 0 as const, costUsd: 0 as const,
  }
}

function runSelfTest() {
  const t0 = performance.now()
  const dir = mkdtempSync(join(tmpdir(), 'pr-preflight-selftest-'))
  try {
    const env = { ...scrubbedEnv(), GIT_AUTHOR_NAME: 'Forge Test', GIT_AUTHOR_EMAIL: 'forge@local', GIT_COMMITTER_NAME: 'Forge Test',
      GIT_COMMITTER_EMAIL: 'forge@local' }
    execFileSync('git', ['init', '-b', 'main'], { cwd: dir, env, stdio: 'ignore' })
    writeFileSync(join(dir, 'README.md'), '# Clean\nMeasured latency is 12ms.\n')
    execFileSync('git', ['add', '.'], { cwd: dir, env, stdio: 'ignore' })
    execFileSync('git', ['commit', '-m', 'base'], { cwd: dir, env, stdio: 'ignore' })
    writeFileSync(join(dir, 'NOTES.md'), '# Notes\nCheck finishes in 8ms [MEASURED: local].\n')
    const happy = runPrPreflight({ repo: dir, base: 'main', cwd: dir })
    const happyOk = happy.ok && happy.exitCode === 0 && 'readyForPr' in happy && happy.readyForPr === true

    writeFileSync(join(dir, 'SLOP.md'), '# Spec\nThis is a revolutionary 100x speedup proven via mock.\n')
    const planted = ['sk', 'ant', 'planteddefect0123456789abcdef'].join('-')
    writeFileSync(join(dir, 'leak.ts'), `export const k = "${planted}";\n`)
    const defect = runPrPreflight({ repo: dir, base: 'main', cwd: dir })
    const plantedDefectCaught = !defect.ok && defect.exitCode === 1 && 'secretFindingCount' in defect && defect.secretFindingCount >= 1
      && (defect.bullshitFindingCount ?? 0) >= 2

    const ood = runPrPreflight({ repo: dir, base: 'nonexistent-ref', cwd: dir })
    const oodDeoptExit75 = !ood.ok && ood.exitCode === EXIT_DEOPT && 'deopt' in ood && ood.deopt === true
    const ok = happyOk && plantedDefectCaught && oodDeoptExit75
    return { schema: CAST_ABI_SCHEMA, ok, exitCode: ok ? EXIT_OK : EXIT_FAIL, scriptId: META.id, happyOk, plantedDefectCaught, oodDeoptExit75,
      wallMs: Number((performance.now() - t0).toFixed(3)), tokens: 0 as const, costUsd: 0 as const }
  } finally { rmSync(dir, { recursive: true, force: true }) }
}

function main(argv: readonly string[]): number {
  const t0 = performance.now()
  let repo = '.', base = 'origin/main', dryRun = false
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] ?? ''
    if (a === '--json') continue
    if (a === '--dry-run') { dryRun = true; continue }
    if (a === '--schema' || a === '--help' || a === '-h') { process.stdout.write(`${JSON.stringify(META)}\n`); return EXIT_OK }
    if (a === '--self-test') { const r = runSelfTest(); process.stdout.write(`${JSON.stringify(r)}\n`); return r.exitCode }
    if (a === '--repo') { repo = argv[++i] ?? '.'; continue }
    if (a.startsWith('--repo=')) { repo = a.slice('--repo='.length); continue }
    if (a === '--base') { base = argv[++i] ?? 'origin/main'; continue }
    if (a.startsWith('--base=')) { base = a.slice('--base='.length); continue }
    const pkt = deopt(`unknown argument "${a}"`, { argv }, t0)
    process.stderr.write(`[pr-preflight] deopt (exit 75): ${pkt.deoptReason}\n`)
    process.stdout.write(`${JSON.stringify(pkt)}\n`)
    return EXIT_DEOPT
  }
  const res = runPrPreflight({ repo, base, cwd: process.cwd(), dryRun })
  if ('deopt' in res && res.deopt) process.stderr.write(`[pr-preflight] deopt (exit 75): ${res.deoptReason}\n`)
  process.stdout.write(`${JSON.stringify(res)}\n`)
  return res.exitCode
}

if (import.meta.main) process.exit(main(process.argv.slice(2)))
