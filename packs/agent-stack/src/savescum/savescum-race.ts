// CANTRIP-04: siso-savescum-race — Cross-platform CoW universe fork + $0 cantrip race + zero-checkout git merge-tree.
// macOS: bin/apfs-clone (clonefile(2)) -> cp -cR fallback. Linux: cp -a --reflink=auto (btrfs/XFS FICLONE fast path).
// Zero deps, $0, 0 tokens. Strict JSON on stdout; diagnostics on stderr. Exit: 0 winner, 1 failed/conflict, 2 fork/pack error.
import { execFile, execFileSync } from 'node:child_process'
import { accessSync, constants, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { ROOT } from '../brand.ts'
import { scrubbedEnv } from '../cantrips/self-test-gate.ts'
import { must } from '../must.ts'
import { isRecord, parseJson } from '../parse-json.ts'
import { reportError } from '../report-error.ts'
import { mapBounded } from '../map-bounded.ts'

const execFileAsync = promisify(execFile)
const GIT_IDENTITY_ENV = {
  GIT_AUTHOR_NAME: 'siso-savescum', GIT_AUTHOR_EMAIL: 'savescum@example.invalid',
  GIT_COMMITTER_NAME: 'siso-savescum', GIT_COMMITTER_EMAIL: 'savescum@example.invalid',
}

export type ForkStrategy = 'apfs-clonefile2' | 'apfs-cp-cR' | 'linux-reflink-auto' | 'copy-fallback'
export interface CandidatePatch { readonly id: string; readonly patchPath?: string; readonly patchText?: string;
  readonly files?: Readonly<Record<string, string>> }
const isCandidatePatch = (v: unknown): v is CandidatePatch => isRecord(v) && typeof v['id'] === 'string'
export interface UniverseResult { readonly id: string; readonly passed: boolean; readonly exitCode: number; readonly forkMs: number; readonly applyMs: number;
  readonly verifyMs: number; readonly commitSha: string | null; readonly error?: string }
export interface SavescumOptions { readonly repoDir: string; readonly patches: readonly CandidatePatch[]; readonly cantrip: readonly string[];
  readonly autoGcLoose?: number; readonly cloneBaseDir?: string | undefined; readonly timeoutMs?: number }
export interface SavescumReport {
  readonly ok: boolean
  readonly exitCode: 0 | 1 | 2
  readonly winnerId: string | null
  readonly mergedTreeOid: string | null
  readonly conflictPaths: readonly string[]
  readonly universeResults: readonly UniverseResult[]
  readonly forkStrategy: ForkStrategy
  readonly autoGcTriggered: boolean
  readonly looseObjectsBefore: number
  readonly totalCriticalPathMs: number
  readonly tokens: 0
  readonly costUsd: 0
  readonly reason?: string
}

function gitSync(cwd: string, args: readonly string[], input?: string): { ok: boolean; stdout: string; stderr: string; status: number } {
  try {
    const stdout = execFileSync('git', args, { cwd, env: { ...scrubbedEnv(), ...GIT_IDENTITY_ENV }, input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] })
    return { ok: true, stdout, stderr: '', status: 0 }
  } catch (err: unknown) {
    const e = err as { status?: number; stdout?: string; stderr?: string; message?: string }
    return { ok: false, stdout: e.stdout ?? '', stderr: e.stderr ?? e.message ?? '', status: e.status ?? 1 }
  }
}

/** Count loose git objects; run `git gc --quiet` if >= threshold to avoid the 2.48x-2.62x loose-object fork penalty. */
export function preflightAutoGc(repoDir: string, threshold = 50): { looseObjectsBefore: number; autoGcTriggered: boolean } {
  const co = gitSync(repoDir, ['count-objects', '-v'])
  if (!co.ok) return { looseObjectsBefore: -1, autoGcTriggered: false }
  const m = /^count:\s*(\d+)/m.exec(co.stdout)
  const loose = m ? Number(m[1]) : 0
  if (threshold > 0 && loose >= threshold) {
    gitSync(repoDir, ['gc', '--quiet'])
    return { looseObjectsBefore: loose, autoGcTriggered: true }
  }
  return { looseObjectsBefore: loose, autoGcTriggered: false }
}

/** Cross-platform CoW directory fork: macOS clonefile(2) -> cp -cR; Linux cp -a --reflink=auto; fallback cpSync. */
async function forkRepoCow(src: string, dst: string): Promise<ForkStrategy> {
  if (process.platform === 'darwin') {
    const helper = join(ROOT, 'bin', 'apfs-clone')
    if (existsSync(helper)) {
      try {
        accessSync(helper, constants.X_OK)
        await execFileAsync(helper, [src, dst])
        return 'apfs-clonefile2'
      } catch (error) { reportError('apfs clonefile unavailable, trying cp -cR', error) }
    }
    try {
      await execFileAsync('cp', ['-cR', src, dst])
      return 'apfs-cp-cR'
    } catch (error) { reportError('cp -cR unavailable, copying', error) }
  } else if (process.platform === 'linux') {
    try {
      await execFileAsync('cp', ['-a', '--reflink=auto', src, dst])
      return 'linux-reflink-auto'
    } catch (error) { reportError('cp --reflink unavailable, copying', error) }
  }
  cpSync(src, dst, { recursive: true })
  return 'copy-fallback'
}

function applyCandidate(dir: string, cand: CandidatePatch): string | null {
  if (cand.files) {
    for (const [rel, content] of Object.entries(cand.files)) {
      if (rel.startsWith('/') || rel.includes('..')) return `unsafe file path: ${rel}`
      const abs = join(dir, rel)
      mkdirSync(dirname(abs), { recursive: true })
      writeFileSync(abs, content)
    }
  }
  const diffText = cand.patchText ?? (cand.patchPath ? readFileSync(resolve(cand.patchPath), 'utf8') : undefined)
  if (diffText !== undefined && diffText.trim() !== '') {
    const r = gitSync(dir, ['apply', '--whitespace=nowarn', '-'], diffText)
    if (!r.ok) return `git apply failed: ${r.stderr.trim()}`
  }
  return null
}

/** Zero-checkout three-way tree merge via `git merge-tree --write-tree --name-only`. */
function mergeTreesZeroCheckout(gitDir: string, shaA: string, shaB: string): { clean: boolean; treeOid: string | null; conflictPaths: string[] } {
  const r = gitSync(gitDir, ['merge-tree', '--write-tree', '--name-only', shaA, shaB])
  const lines = r.stdout.split('\n')
  const oid = /^[0-9a-f]{40}$/.test(lines[0]?.trim() ?? '') ? (lines[0] ?? '').trim() : null
  if (r.ok) return { clean: true, treeOid: oid, conflictPaths: [] }
  const conflicts: string[] = []
  for (let i = 1; i < lines.length; i++) {
    const line = (lines[i] ?? '').trim()
    if (!line) break
    conflicts.push(line)
  }
  return { clean: false, treeOid: oid, conflictPaths: conflicts }
}

/** Run 4-stage save-scum race: preflight auto-gc -> parallel CoW fork + $0 cantrip -> zero-checkout merge-tree -> reap. */
export async function runSavescumRace(opts: SavescumOptions): Promise<SavescumReport> {
  const t0 = performance.now()
  const repoDir = resolve(opts.repoDir)
  const timeoutMs = opts.timeoutMs ?? 30_000
  const done = (partial: Omit<SavescumReport, 'totalCriticalPathMs' | 'tokens' | 'costUsd'>): SavescumReport => ({
    ...partial, totalCriticalPathMs: Number((performance.now() - t0).toFixed(3)), tokens: 0, costUsd: 0,
  })

  if (!existsSync(repoDir) || !gitSync(repoDir, ['rev-parse', 'HEAD']).ok) {
    return done({ ok: false, exitCode: 2, winnerId: null, mergedTreeOid: null, conflictPaths: [], universeResults: [], forkStrategy: 'copy-fallback',
      autoGcTriggered: false, looseObjectsBefore: -1, reason: `not a valid git repo: ${repoDir}` })
  }
  if (!opts.patches.length || !opts.cantrip.length) {
    return done({ ok: false, exitCode: 2, winnerId: null, mergedTreeOid: null, conflictPaths: [], universeResults: [], forkStrategy: 'copy-fallback',
      autoGcTriggered: false, looseObjectsBefore: -1, reason: 'patches and cantrip command are required' })
  }

  const { looseObjectsBefore, autoGcTriggered } = preflightAutoGc(repoDir, opts.autoGcLoose ?? 50)
  const scratchRoot = opts.cloneBaseDir ? mkdtempSync(join(resolve(opts.cloneBaseDir), 'siso-savescum-')) : mkdtempSync(join(tmpdir(), 'siso-savescum-'))
  let forkStrategy: ForkStrategy = 'copy-fallback'
  const universeDirs = new Map<string, string>()

  try {
    const env = scrubbedEnv()
    const [bin, ...cmdArgs] = opts.cantrip
    const universeResults = await mapBounded(opts.patches, async (cand, idx): Promise<UniverseResult> => {
      const safeId = cand.id.replace(/[^a-z0-9_-]+/gi, '-') || `u${idx}`
      const uDir = join(scratchRoot, `${idx}-${safeId}`)
      universeDirs.set(cand.id, uDir)
      const ft0 = performance.now()
      const strat = await forkRepoCow(repoDir, uDir)
      forkStrategy = strat
      const forkMs = Number((performance.now() - ft0).toFixed(3))

      const at0 = performance.now()
      const applyErr = applyCandidate(uDir, cand)
      const applyMs = Number((performance.now() - at0).toFixed(3))
      if (applyErr) return { id: cand.id, passed: false, exitCode: 1, forkMs, applyMs, verifyMs: 0, commitSha: null, error: applyErr }

      const vt0 = performance.now()
      let exitCode = 0, verifyErr: string | undefined
      try {
        await execFileAsync(must(bin), cmdArgs, { cwd: uDir, env, timeout: timeoutMs })
      } catch (err: unknown) {
        const e = err as { code?: number | string; stderr?: string }
        exitCode = typeof e.code === 'number' ? e.code : 1
        verifyErr = (e.stderr ?? '').trim().slice(0, 200) || `exit ${exitCode}`
      }
      const verifyMs = Number((performance.now() - vt0).toFixed(3))
      if (exitCode !== 0) return { id: cand.id, passed: false, exitCode, forkMs, applyMs, verifyMs, commitSha: null,
        ...(verifyErr === undefined ? {} : { error: verifyErr }) }

      gitSync(uDir, ['add', '-A'])
      const commit = gitSync(uDir, ['commit', '--allow-empty', '-m', `savescum:${cand.id}`])
      const sha = commit.ok ? gitSync(uDir, ['rev-parse', 'HEAD']).stdout.trim() : null
      return { id: cand.id, passed: true, exitCode: 0, forkMs, applyMs, verifyMs, commitSha: sha }
    })

    const passing = universeResults.filter((r) => r.passed && r.commitSha)
    if (passing.length === 0) {
      return done({ ok: false, exitCode: 1, winnerId: null, mergedTreeOid: null, conflictPaths: [], universeResults, forkStrategy, autoGcTriggered,
        looseObjectsBefore, reason: 'all candidates failed $0 verifier' })
    }

    const winner = must(passing[0])
    const winnerDir = must(universeDirs.get(winner.id))
    let mergedTreeOid = gitSync(winnerDir, ['rev-parse', `${winner.commitSha}^{tree}`]).stdout.trim() || null
    let accSha = must(winner.commitSha)
    const allConflicts = new Set<string>()

    for (const other of passing.slice(1)) {
      const otherDir = must(universeDirs.get(other.id))
      const fetched = gitSync(winnerDir, ['fetch', '--quiet', otherDir, 'HEAD'])
      if (!fetched.ok) return done({ ok: false, exitCode: 2, winnerId: winner.id, mergedTreeOid: null, conflictPaths: [], universeResults, forkStrategy,
        autoGcTriggered, looseObjectsBefore, reason: `fetch failed: ${fetched.stderr}` })
      const otherSha = gitSync(winnerDir, ['rev-parse', 'FETCH_HEAD']).stdout.trim()
      const mt = mergeTreesZeroCheckout(winnerDir, accSha, otherSha)
      if (!mt.clean) {
        for (const p of mt.conflictPaths) allConflicts.add(p)
      } else if (mt.treeOid) {
        mergedTreeOid = mt.treeOid
        const ct = gitSync(winnerDir, ['commit-tree', mt.treeOid, '-p', accSha, '-p', otherSha, '-m', `savescum-merge:${other.id}`])
        if (ct.ok) accSha = ct.stdout.trim()
      }
    }

    const conflictPaths = [...allConflicts].toSorted()
    const ok = conflictPaths.length === 0
    return done({
      ok, exitCode: ok ? 0 : 1, winnerId: winner.id, mergedTreeOid: ok ? mergedTreeOid : null,
      conflictPaths, universeResults, forkStrategy, autoGcTriggered, looseObjectsBefore,
      ...(ok ? {} : { reason: `merge-tree conflict on ${conflictPaths.join(', ')}` }),
    })
  } finally {
    rmSync(scratchRoot, { recursive: true, force: true })
  }
}

export async function main(argv: string[]): Promise<number> {
  let repoDir = '.', patchesPath = '', autoGcLoose = 50, cloneBaseDir: string | undefined
  const cantrip: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] ?? ''
    if (a === '--repo') repoDir = argv[++i] ?? '.'
    else if (a === '--patches') patchesPath = argv[++i] ?? ''
    else if (a === '--auto-gc-loose') autoGcLoose = Number(argv[++i] ?? '50')
    else if (a === '--clone-base') cloneBaseDir = argv[++i]
    else if (a === '--cantrip') { const v = argv[++i]; if (v) cantrip.push(...v.split(/\s+/).filter(Boolean)) }
    else { process.stderr.write(`unknown arg: ${a}\n`); return 2 }
  }
  if (!patchesPath || !existsSync(resolve(patchesPath))) { process.stderr.write('--patches manifest required\n'); return 2 }
  const patches = parseJson(readFileSync(resolve(patchesPath), 'utf8'))
  if (!Array.isArray(patches) || !patches.every(isCandidatePatch)) { process.stderr.write('--patches manifest must be a list of { id, ... } patches\n');
    return 2 }
  const rep = await runSavescumRace({ repoDir, patches, cantrip, autoGcLoose, cloneBaseDir })
  if (rep.reason) process.stderr.write(`savescum-race: ${rep.reason}\n`)
  process.stdout.write(`${JSON.stringify(rep)}\n`)
  return rep.exitCode
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)))
