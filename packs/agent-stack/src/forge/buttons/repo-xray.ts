#!/usr/bin/env -S node --no-warnings=ExperimentalWarning
// src/forge/buttons/repo-xray.ts — $0 T0-cantrip button: git status + branch + recent commits + scripts + AGENTS.md in 1 call.
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { CAST_ABI_SCHEMA, checkUnsafeToken, DEOPT_PACKET_SCHEMA, EXIT_DEOPT, EXIT_FAIL, EXIT_OK, scrubbedEnv } from '../forge-abi.ts'
import { asRecord, parseJson } from '../../parse-json.ts'
import { reportError } from '../../report-error.ts'

const META = {
  schema: CAST_ABI_SCHEMA, abi: CAST_ABI_SCHEMA, id: 'repo-xray', title: 'Zero-Cost Repo Orientation X-Ray',
  description: 'Single-call git branch, dirty counts, recent commits, package scripts and AGENTS.md stats.',
  tier: 'T0-cantrip', tokens: 0, costUsd: 0,
  exitCodes: { 0: 'pass', 1: 'domain-fail', 2: 'usage-or-unreadable', 75: 'deopt-bailout' },
  inputs: { repo: { type: 'path', default: '.', allowAbsolute: true, description: 'Target git repository path' } },
} as const

const ACTIVE_SCRIPT_RE = /^(?:test|verify|check|build|lint|typecheck|dev|start|bench|ci|format|spells:|bullshit|familiar:)(?:[:_-].*)?$/i

function gitOut(cwd: string, args: string[], env: NodeJS.ProcessEnv): { ok: boolean; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 10_000 })
    return { ok: true, stdout, stderr: '' }
  } catch (err: unknown) {
    const e = err as { stderr?: string; message?: string }
    return { ok: false, stdout: '', stderr: e.stderr ?? e.message ?? '' }
  }
}

function deopt(reason: string, received: Record<string, unknown>, t0: number, tier: 'T1-ritual' | 'T2-high' = 'T1-ritual') {
  return {
    schema: DEOPT_PACKET_SCHEMA, ok: false, exitCode: EXIT_DEOPT as 75, deopt: true, scriptId: META.id,
    deoptReason: reason, escalationTier: tier, received, expectedSchema: META.inputs,
    wallMs: Number((performance.now() - t0).toFixed(3)), tokens: 0 as const, costUsd: 0 as const,
  }
}

function runRepoXray(repoArg = '.', cwd = process.cwd(), dryRun = false) {
  const t0 = performance.now()
  const bad = checkUnsafeToken(repoArg, { allowAbsolute: true })
  if (bad) return deopt(`membrane: ${bad}`, { repo: repoArg }, t0, 'T2-high')
  const repoDir = resolve(cwd, repoArg)
  if (!existsSync(repoDir)) return deopt(`repo directory does not exist: ${repoDir}`, { repo: repoArg }, t0)
  if (dryRun) {
    return { schema: CAST_ABI_SCHEMA, ok: true, dryRun: true, exitCode: EXIT_OK, scriptId: META.id, repo: repoDir, plannedOps: ['git status', 'git log -n 5',
      'read package.json', 'stat AGENTS.md'], wallMs: Number((performance.now() - t0).toFixed(3)), tokens: 0 as const, costUsd: 0 as const }
  }
  const env = scrubbedEnv()
  const st = gitOut(repoDir, ['status', '--porcelain=v1', '-b'], env)
  if (!st.ok) return deopt(`target path is not a readable git repository: ${repoDir}`, { repo: repoArg }, t0)

  let branch = 'HEAD', stagedCount = 0, dirtyCount = 0, untrackedCount = 0
  for (const line of st.stdout.split('\n').filter(Boolean)) {
    if (line.startsWith('## ')) {
      branch = ((line.slice(3).trim().replace(/^No commits yet on /, '').split('...')[0] ?? '').split(' ')[0] ?? '')
      continue
    }
    const x = line[0] ?? ' ', y = line[1] ?? ' '
    if (x === '?' && y === '?') { untrackedCount++; dirtyCount++ }
    else { if (x !== ' ') stagedCount++; if (x !== ' ' || y !== ' ') dirtyCount++ }
  }

  const log = gitOut(repoDir, ['log', '-n', '5', '--format=%h\x1f%cs\x1f%s'], env)
  const recentCommits = log.ok ? log.stdout.split('\n').filter(Boolean)
    .map((l) => { const [sha = '', date = '', subject = ''] = l.split('\x1f'); return { sha, date, subject } }) : []
  const topDirs = readdirSync(repoDir, { withFileTypes: true }).filter((d) => d.isDirectory() && d.name !== '.git' && d.name !== 'node_modules')
    .map((d) => d.name).toSorted().slice(0, 30)

  const packageScripts: Record<string, string> = {}
  let allScriptCount = 0
  const pkgPath = join(repoDir, 'package.json')
  if (existsSync(pkgPath)) {
    try {
      const scripts = asRecord(asRecord(parseJson(readFileSync(pkgPath, 'utf8')))['scripts'])
      allScriptCount = Object.keys(scripts).length
      for (const [k, v] of Object.entries(scripts)) if (ACTIVE_SCRIPT_RE.test(k) && typeof v === 'string') packageScripts[k] = v
    } catch (error) { reportError(`${pkgPath} unreadable, scripts omitted`, error) }
  }

  const agentsPath = join(repoDir, 'AGENTS.md')
  let agentsMd = { exists: false, bytes: 0, lines: 0 }
  if (existsSync(agentsPath)) {
    const stat = statSync(agentsPath), text = readFileSync(agentsPath, 'utf8')
    agentsMd = { exists: true, bytes: stat.size, lines: text ? text.replace(/\n$/, '').split('\n').length : 0 }
  }

  return {
    schema: CAST_ABI_SCHEMA, ok: true, exitCode: EXIT_OK, scriptId: META.id, repo: repoDir, branch,
    headSha: recentCommits[0]?.sha ?? null, dirtyCount, stagedCount, untrackedCount, recentCommits, topDirs,
    packageScripts, allScriptCount, agentsMd, wallMs: Number((performance.now() - t0).toFixed(3)), tokens: 0 as const, costUsd: 0 as const,
  }
}

function runSelfTest() {
  const t0 = performance.now()
  const dir = mkdtempSync(join(tmpdir(), 'repo-xray-selftest-')), nonGit = mkdtempSync(join(tmpdir(), 'repo-xray-nongit-'))
  try {
    const env = { ...scrubbedEnv(), GIT_AUTHOR_NAME: 'Forge Test', GIT_AUTHOR_EMAIL: 'forge@local', GIT_COMMITTER_NAME: 'Forge Test',
      GIT_COMMITTER_EMAIL: 'forge@local' }
    execFileSync('git', ['init', '-b', 'main'], { cwd: dir, env, stdio: 'ignore' })
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'fixture', scripts: { test: 'node --test' } }))
    writeFileSync(join(dir, 'AGENTS.md'), '# Agents\nRule one.\n')
    execFileSync('git', ['add', '.'], { cwd: dir, env, stdio: 'ignore' })
    execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, env, stdio: 'ignore' })
    const happy = runRepoXray(dir, dir)
    const happyOk = happy.ok && 'branch' in happy && happy.branch === 'main' && happy.agentsMd.lines === 2
    const defect = runRepoXray(nonGit, nonGit)
    const oodDeoptExit75 = !defect.ok && defect.exitCode === EXIT_DEOPT && 'deopt' in defect && defect.deopt === true
    const mem = runRepoXray('x; id', dir)
    const membraneOk = !mem.ok && mem.exitCode === EXIT_DEOPT
    const ok = happyOk && oodDeoptExit75 && membraneOk
    return { schema: CAST_ABI_SCHEMA, ok, exitCode: ok ? EXIT_OK : EXIT_FAIL, scriptId: META.id, happyOk, plantedDefectCaught: oodDeoptExit75, oodDeoptExit75,
      membraneOk, wallMs: Number((performance.now() - t0).toFixed(3)), tokens: 0 as const, costUsd: 0 as const }
  } finally {
    rmSync(dir, { recursive: true, force: true }); rmSync(nonGit, { recursive: true, force: true })
  }
}

function main(argv: readonly string[]): number {
  const t0 = performance.now()
  let repo = '.', dryRun = false
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] ?? ''
    if (a === '--json') continue
    if (a === '--dry-run') { dryRun = true; continue }
    if (a === '--schema' || a === '--help' || a === '-h') { process.stdout.write(`${JSON.stringify(META)}\n`); return EXIT_OK }
    if (a === '--self-test') { const r = runSelfTest(); process.stdout.write(`${JSON.stringify(r)}\n`); return r.exitCode }
    if (a === '--repo') { repo = argv[++i] ?? '.'; continue }
    if (a.startsWith('--repo=')) { repo = a.slice('--repo='.length); continue }
    const pkt = deopt(`unknown argument "${a}"`, { argv }, t0)
    process.stderr.write(`[repo-xray] deopt (exit 75): ${pkt.deoptReason}\n`)
    process.stdout.write(`${JSON.stringify(pkt)}\n`)
    return EXIT_DEOPT
  }
  const res = runRepoXray(repo, process.cwd(), dryRun)
  if ('deopt' in res && res.deopt) process.stderr.write(`[repo-xray] deopt (exit 75): ${res.deoptReason}\n`)
  process.stdout.write(`${JSON.stringify(res)}\n`)
  return res.exitCode
}

if (import.meta.main) process.exit(main(process.argv.slice(2)))
