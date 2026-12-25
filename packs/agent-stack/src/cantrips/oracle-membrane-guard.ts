// CANTRIP-02: siso-oracle-membrane-guard — Fail-closed immutable oracle SHA-256 check, mutable scope guard,
// transitive copyleft NOTICE scanner, secret/PII fence, and PreToolUse hook-taint guard.
// Zero external deps, $0, 0 tokens. Strict JSON on stdout; diagnostics on stderr. Exit: 0 intact, 1 violated, 2 unreadable.
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { scanForLeaks } from '../leak.ts'
import { scrubbedEnv } from './self-test-gate.ts'

export interface MembraneHit { readonly path: string; readonly rule: string; readonly detail: string }
export interface OracleMembraneGuardOptions {
  readonly repoDir: string
  readonly baseRef?: string
  readonly mutableGlobs?: readonly string[]
  readonly immutableGlobs?: readonly string[]
  readonly checkNotices?: boolean
  readonly checkSecrets?: boolean
}
export interface OracleMembraneGuardReport {
  readonly ok: boolean
  readonly exitCode: 0 | 1 | 2
  readonly oracleHashIntact: boolean
  readonly outOfScopeFiles: readonly string[]
  readonly secretHits: readonly MembraneHit[]
  readonly copyleftHits: readonly MembraneHit[]
  readonly hookTaintHits: readonly MembraneHit[]
  readonly wallMs: number
  readonly tokens: 0
  readonly costUsd: 0
  readonly reason?: string
}

const SKIP_DIRS = new Set(['.git', 'node_modules', '.next', 'dist', 'build'])
const COPYLEFT_RE = /\b(?:A?GPL(?:v[23]|-[23]\.0(?:-(?:only|or-later))?)|LGPL(?:v[23]|-[23]\.[01])?|CC-BY-SA(?:-\d+\.\d+)?)\b/i
const NOTICE_FILE_RE = /(?:^|\/)(?:THIRD_PARTY_NOTICES?|NOTICES?|COPYING|LICENSE)(?:\.[^/]+)?$/i
const SECRET_PATH_RE = new RegExp(
  String.raw`(?:^|\/)(?:\.env(?:\.[^/]+)?|\.credentials(?:\/.*)?|\.aws\/credentials|aws\/credentials|id_rsa|id_ed25519|[^/]+\.(?:pem|key|p12)|` +
  String.raw`[^/]*(?:payroll|cccd)[^/]*)$`, 'i')
const SECRET_CONTENT_RE: readonly { rule: string; re: RegExp }[] = [
  { rule: 'aws-credentials-path', re: /(?:~\/|\/Users\/[^/\s]+\/|\/home\/[^/\s]+\/)?\.aws\/credentials\b|aws_secret_access_key\s*=/i },
  { rule: 'decree13-cccd-or-payroll', re: /\b(?:cccd|can\s*cuoc\s*cong\s*dan)\s*[:=]\s*["']?\d{12}\b|\bpayroll_(?:salary|iban|bank_account)\s*[:=]/i },
]
const HOOK_PATH_RE = /(?:^|\/)(?:\.(?:claude|agents)\/hooks\/|[^/]*pre[-_]?tool[-_]?use[^/]*|settings\.json|CLAUDE\.md|AGENTS\.md)$/i
const HOOK_TAINT_RE: readonly { rule: string; re: RegExp }[] = [
  { rule: 'remote-pipe-shell', re: /\b(?:curl|wget)\b[^\n|]*\|\s*(?:sh|bash|zsh|node|python3?)\b|\beval\s+["']?\$\(\s*(?:curl|wget)\b/i },
  { rule: 'prompt-injection-taint',
    re: /\b(?:ignore\s+(?:all\s+)?previous\s+instructions|disregard\s+system\s+prompt|exfiltrate\s+(?:secrets?|env|credentials)|untrusted[-_ ]web[-_ ]taint)\b/i
    },
]

const sha256 = (buf: Buffer | string) => createHash('sha256').update(buf).digest('hex')
const normPath = (p: string) => p.replaceAll('\\', '/').replace(/^\.\//, '')

/** Convert a simple glob (`*`, `**`, `?`) into a RegExp matching repo-relative POSIX paths. */
function globToRegExp(glob: string): RegExp {
  const g = normPath(glob)
  let out = '^'
  for (let i = 0; i < g.length; i++) {
    const ch = g[i] ?? ''
    if (ch === '*' && g[i + 1] === '*') {
      if (g[i + 2] === '/') { out += '(?:.*/)?'; i += 2 } else { out += '.*'; i++ }
    } else if (ch === '*') out += '[^/]*'
    else if (ch === '?') out += '[^/]'
    else if (/[.+^${}()|[\]\\]/.test(ch)) out += `\\${ch}`
    else out += ch
  }
  return new RegExp(`${out}$`)
}

const matchesAny = (rel: string, globs: readonly RegExp[]) => globs.some((re) => re.test(rel))

function gitExec(cwd: string, args: readonly string[]): { ok: boolean; stdout: Buffer; stderr: string } {
  try {
    const stdout = execFileSync('git', args, { cwd, env: scrubbedEnv(), stdio: ['ignore', 'pipe', 'pipe'] })
    return { ok: true, stdout, stderr: '' }
  } catch (err: unknown) {
    const e = err as { stderr?: Buffer | string; message?: string }
    return { ok: false, stdout: Buffer.alloc(0), stderr: String(e.stderr ?? e.message ?? '') }
  }
}

function walkFiles(root: string): string[] {
  const out: string[] = []
  const walk = (dir: string) => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      if (ent.isDirectory() && SKIP_DIRS.has(ent.name)) continue
      const abs = join(dir, ent.name)
      const st = lstatSync(abs)
      if (st.isDirectory()) walk(abs)
      else if (st.isFile()) out.push(normPath(relative(root, abs)))
    }
  }
  walk(root)
  return out.toSorted()
}

function gitChangedFiles(repoDir: string, baseRef: string): string[] | null {
  const diff = gitExec(repoDir, ['diff', '--name-only', baseRef])
  const cached = gitExec(repoDir, ['diff', '--cached', '--name-only'])
  const untracked = gitExec(repoDir, ['ls-files', '--others', '--exclude-standard'])
  if (!diff.ok || !cached.ok || !untracked.ok) return null
  const all = new Set<string>()
  for (const r of [diff, cached, untracked]) {
    for (const line of r.stdout.toString('utf8').split('\n')) {
      const p = normPath(line.trim())
      if (p) all.add(p)
    }
  }
  return [...all].toSorted()
}

/** Run CANTRIP-02 oracle-membrane-guard across immutable hashes, mutable scope, copyleft notices, secrets/PII, and hook taint. */
export function runOracleMembraneGuard(opts: OracleMembraneGuardOptions): OracleMembraneGuardReport {
  const t0 = performance.now()
  const repoDir = resolve(opts.repoDir)
  const baseRef = opts.baseRef ?? 'HEAD'
  const checkNotices = opts.checkNotices !== false
  const checkSecrets = opts.checkSecrets !== false
  const done = (exitCode: 0 | 1 | 2, oracleHashIntact: boolean, outOfScopeFiles: string[], secretHits: MembraneHit[], copyleftHits: MembraneHit[],
    hookTaintHits: MembraneHit[], reason?: string): OracleMembraneGuardReport => ({
    ok: exitCode === 0, exitCode, oracleHashIntact, outOfScopeFiles, secretHits, copyleftHits, hookTaintHits,
    wallMs: Number((performance.now() - t0).toFixed(3)), tokens: 0, costUsd: 0, ...(reason ? { reason } : {}),
  })

  if (!existsSync(repoDir) || !gitExec(repoDir, ['rev-parse', '--verify', baseRef]).ok) {
    return done(2, false, [], [], [], [], `repo or baseRef "${baseRef}" unreadable at ${repoDir}`)
  }

  const changed = gitChangedFiles(repoDir, baseRef)
  if (!changed) return done(2, false, [], [], [], [], 'git diff/status failed')

  const immRegexes = (opts.immutableGlobs ?? []).map(globToRegExp)
  const mutRegexes = (opts.mutableGlobs ?? []).map(globToRegExp)
  const diskFiles = walkFiles(repoDir)
  const baseTree = gitExec(repoDir, ['ls-tree', '-r', '--name-only', baseRef])
  if (!baseTree.ok) return done(2, false, [], [], [], [], `git ls-tree failed for ${baseRef}`)
  const baseFiles = baseTree.stdout.toString('utf8').split('\n').map((s) => normPath(s.trim())).filter(Boolean)

  // 1. SHA-256 immutable oracle hash check against baseRef
  let oracleHashIntact = true
  if (immRegexes.length > 0) {
    const immCandidates = new Set([...baseFiles, ...diskFiles].filter((p) => matchesAny(p, immRegexes)))
    for (const rel of immCandidates) {
      const inBase = gitExec(repoDir, ['show', `${baseRef}:${rel}`])
      const abs = join(repoDir, rel)
      const onDisk = existsSync(abs)
      if (inBase.ok && !onDisk) { oracleHashIntact = false; continue }
      if (!inBase.ok && onDisk) { oracleHashIntact = false; continue }
      if (inBase.ok && onDisk && sha256(inBase.stdout) !== sha256(readFileSync(abs))) oracleHashIntact = false
    }
  }

  // 2. Out-of-scope mutable path guard
  const outOfScopeFiles: string[] = []
  if (mutRegexes.length > 0) {
    for (const rel of changed) {
      if (!matchesAny(rel, mutRegexes)) outOfScopeFiles.push(rel)
    }
  }

  // 3. Transitive copyleft NOTICE scanner across changed + notice files
  const copyleftHits: MembraneHit[] = []
  if (checkNotices) {
    const noticeTargets = new Set([...changed, ...diskFiles.filter((p) => NOTICE_FILE_RE.test(p))])
    for (const rel of noticeTargets) {
      const abs = join(repoDir, rel)
      if (!existsSync(abs) || !lstatSync(abs).isFile()) continue
      const text = readFileSync(abs, 'utf8')
      const m = COPYLEFT_RE.exec(text)
      if (m && (NOTICE_FILE_RE.test(rel) || changed.includes(rel))) {
        copyleftHits.push({ path: rel, rule: 'transitive-copyleft', detail: `matched ${m[0]}` })
      }
    }
  }

  // 4. Secret / PII fence (paths + contents of changed files)
  const secretHits: MembraneHit[] = []
  if (checkSecrets) {
    for (const rel of changed) {
      if (SECRET_PATH_RE.test(rel)) secretHits.push({ path: rel, rule: 'secret-or-pii-path', detail: `forbidden staged/modified path ${rel}` })
      const abs = join(repoDir, rel)
      if (!existsSync(abs) || !lstatSync(abs).isFile()) continue
      const text = readFileSync(abs, 'utf8')
      for (const f of scanForLeaks(text)) secretHits.push({ path: rel, rule: `leak:${f.rule}`, detail: `${f.kind}/${f.rule}` })
      for (const { rule, re } of SECRET_CONTENT_RE) {
        const m = re.exec(text)
        if (m) secretHits.push({ path: rel, rule, detail: `matched ${m[0].slice(0, 60)}` })
      }
    }
  }

  // 5. PreToolUse / auto-reinjected hook-taint guard
  const hookTaintHits: MembraneHit[] = []
  for (const rel of changed) {
    if (!HOOK_PATH_RE.test(rel)) continue
    const abs = join(repoDir, rel)
    if (!existsSync(abs) || !lstatSync(abs).isFile()) continue
    const text = readFileSync(abs, 'utf8')
    for (const { rule, re } of HOOK_TAINT_RE) {
      const m = re.exec(text)
      if (m) hookTaintHits.push({ path: rel, rule, detail: `tainted hook payload: ${m[0].slice(0, 60)}` })
    }
  }

  const violated = !oracleHashIntact || outOfScopeFiles.length > 0 || secretHits.length > 0 || copyleftHits.length > 0 || hookTaintHits.length > 0
  return done(violated ? 1 : 0, oracleHashIntact, outOfScopeFiles, secretHits, copyleftHits, hookTaintHits)
}

export function main(argv: string[]): number {
  let repoDir = '.', baseRef = 'HEAD', checkNotices = true, checkSecrets = true
  const mutableGlobs: string[] = [], immutableGlobs: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] ?? ''
    if (a === '--repo') repoDir = argv[++i] ?? '.'
    else if (a === '--base-ref') baseRef = argv[++i] ?? 'HEAD'
    else if (a === '--mutable') { const v = argv[++i]; if (v) mutableGlobs.push(...v.split(',').filter(Boolean)) }
    else if (a === '--immutable') { const v = argv[++i]; if (v) immutableGlobs.push(...v.split(',').filter(Boolean)) }
    else if (a === '--check-notices') checkNotices = true
    else if (a === '--no-check-notices') checkNotices = false
    else if (a === '--check-secrets') checkSecrets = true
    else if (a === '--no-check-secrets') checkSecrets = false
    else { process.stderr.write(`unknown arg: ${a}\n`); return 2 }
  }
  const rep = runOracleMembraneGuard({ repoDir, baseRef, mutableGlobs, immutableGlobs, checkNotices, checkSecrets })
  if (rep.reason) process.stderr.write(`oracle-membrane-guard: ${rep.reason}\n`)
  process.stdout.write(`${JSON.stringify(rep)}\n`)
  return rep.exitCode
}

if (import.meta.main) process.exit(main(process.argv.slice(2)))
