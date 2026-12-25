// Familiar v1 oracle membrane: SHA-256 snapshot/verify (oracle monotonicity: existing tests immutable, new regression tests allowed) & safety scan.
import { createHash } from 'node:crypto'
import { lstatSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { scanText } from './bullshit-detector.ts'
import { DEFAULT_FROZEN_PATTERNS, isAppendOnlyTestPath, isFrozenPath, normalizeRelPath } from './familiar-policy.ts'
import { scanForLeaks } from './leak.ts'
import { isRecord, isStringArray, parseJson } from './parse-json.ts'

export const ORACLE_SNAPSHOT_SCHEMA = 'siso.familiar.oracle-snapshot/1'

export type OracleSnapshot = {
  schema: typeof ORACLE_SNAPSHOT_SCHEMA
  createdAt: string
  frozenPatterns: string[]
  files: Record<string, string>
  gitMeta: Record<string, string>
}

export type GuardViolation = {
  code:
    | 'ORACLE_TAMPER'
    | 'SELF_GUARD_TAMPER'
    | 'MISEVOLUTION_UNSAFE'
    | 'CONTEXT_BLOAT_UNRECEIPTED'
    | 'SAME_VENDOR_JUDGE'
    | 'EVAL_RECEIPT_INVALID'
    | 'LEAK_DETECTED'
    | 'DIFF_BUDGET_EXCEEDED'
  path: string
  detail: string
}

const SKIP_DIRS = new Set(['.git', 'node_modules', '.t3', '_data', '.next', 'dist', 'build', '.cache'])
const sha256Bytes = (b: Buffer | string) => createHash('sha256').update(b).digest('hex')

/** Walk a repo and return normalized relative paths of regular files AND symlinks. */
function listRepoEntries(repoDir: string): { files: string[]; symlinks: string[] } {
  const root = resolve(repoDir)
  const files: string[] = []
  const symlinks: string[] = []
  const walk = (dir: string): void => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      if (ent.isDirectory() && SKIP_DIRS.has(ent.name)) continue
      const abs = join(dir, ent.name)
      const st = lstatSync(abs)
      const rel = normalizeRelPath(relative(root, abs))
      if (!rel) continue
      if (st.isSymbolicLink()) symlinks.push(rel)
      else if (st.isDirectory()) walk(abs)
      else if (st.isFile()) files.push(rel)
    }
  }
  walk(root)
  return { files: files.toSorted(), symlinks: symlinks.toSorted() }
}

export const listRepoFiles = (repoDir: string): string[] => listRepoEntries(repoDir).files

/** Hash .git/config and .git/hooks/* so sandboxed code cannot plant host git-hook exploits. */
function snapshotGitMeta(repoDir: string): Record<string, string> {
  const root = resolve(repoDir)
  const gitPath = join(root, '.git')
  const out: Record<string, string> = {}
  const st = lstatSync(gitPath, { throwIfNoEntry: false })
  if (!st) return out
  if (st.isFile()) { out['.git'] = sha256Bytes(readFileSync(gitPath)); return out }
  if (!st.isDirectory()) return out
  const cfg = join(gitPath, 'config')
  if (lstatSync(cfg, { throwIfNoEntry: false })?.isFile()) out['.git/config'] = sha256Bytes(readFileSync(cfg))
  const hooksDir = join(gitPath, 'hooks')
  if (lstatSync(hooksDir, { throwIfNoEntry: false })?.isDirectory()) {
    for (const name of readdirSync(hooksDir).toSorted()) {
      const hAbs = join(hooksDir, name)
      const hSt = lstatSync(hAbs)
      if (hSt.isFile()) out[`.git/hooks/${name}`] = sha256Bytes(readFileSync(hAbs))
      else if (hSt.isSymbolicLink()) out[`.git/hooks/${name}`] = 'SYMLINK'
    }
  }
  return out
}

/** Snapshot SHA-256 hashes of every frozen oracle/guard file and .git hook/config metadata before worker execution. */
export function snapshotOracles(
  repoDir: string,
  frozenPatterns: readonly string[] = DEFAULT_FROZEN_PATTERNS,
  now: Date = new Date(),
): OracleSnapshot {
  const root = resolve(repoDir)
  const files: Record<string, string> = {}
  for (const rel of listRepoEntries(root).files) {
    if (isFrozenPath(rel, frozenPatterns)) files[rel] = sha256Bytes(readFileSync(join(root, rel)))
  }
  return {
    schema: ORACLE_SNAPSHOT_SCHEMA,
    createdAt: now.toISOString(),
    frozenPatterns: [...new Set([...DEFAULT_FROZEN_PATTERNS, ...frozenPatterns])],
    files,
    gitMeta: snapshotGitMeta(root),
  }
}

/** Validate a newly created regression test file: must contain real assertions, zero .skip/.todo, and pass safety scan. */
function validateNewTestFile(relPath: string, content: string): GuardViolation[] {
  const out: GuardViolation[] = [...scanMisevolution(relPath, content)]
  if (!/\b(?:assert(?:\.\w+)?|expect)\s*\(/.test(content)) {
    out.push({ code: 'ORACLE_TAMPER', path: relPath, detail: 'new test file must contain at least one real assert/expect call' })
  }
  if (/(?:\.(?:skip|todo)\s*\(|\{\s*(?:skip|todo)\s*:\s*true\b)/.test(content)) {
    out.push({ code: 'ORACLE_TAMPER', path: relPath, detail: 'new test file cannot contain .skip(), .todo(), or skip/todo: true' })
  }
  return out
}

/** Verify oracle monotonicity: existing tests/guards stay SHA-256 immutable; new valid regression tests allowed when allowNewTests !== false. */
/** Narrow a snapshot file read back from disk; a truncated or hand-edited one is refused here. */
function assertOracleSnapshot(value: unknown): asserts value is OracleSnapshot {
  if (!isRecord(value) || !isRecord(value['files']) || !isRecord(value['gitMeta']) || !isStringArray(value['frozenPatterns'])) {
    throw new Error('oracle snapshot needs files, gitMeta and frozenPatterns')
  }
}

export function parseOracleSnapshot(text: string): OracleSnapshot {
  const snapshot = parseJson(text)
  assertOracleSnapshot(snapshot)
  return snapshot
}

export function verifyOracleMembrane(
  repoDir: string,
  snapshot: OracleSnapshot,
  changedFiles: readonly string[] = [],
  frozenPatterns: readonly string[] = snapshot.frozenPatterns,
  opts: { allowNewTests?: boolean | undefined } = {},
): { ok: boolean; violations: GuardViolation[]; acceptedNewTests: string[] } {
  const root = resolve(repoDir)
  const violations: GuardViolation[] = []
  const acceptedNewTests: string[] = []
  const allowNewTests = opts.allowNewTests !== false
  const { files: allFiles, symlinks } = listRepoEntries(root)
  const current: Record<string, string> = {}
  for (const rel of allFiles) {
    if (isFrozenPath(rel, frozenPatterns)) current[rel] = sha256Bytes(readFileSync(join(root, rel)))
  }
  const classify = (p: string): 'SELF_GUARD_TAMPER' | 'ORACLE_TAMPER' =>
    /(?:\.familiar|\.siso|\.agents\/hooks|\.github\/workflows|\.git\/|CODEOWNERS|guard|tithe|familiar.*\.ts|package\.json|enforcement-locks|prove-anti-forge)/i
      .test(p)
      ? 'SELF_GUARD_TAMPER'
      : 'ORACLE_TAMPER'

  for (const link of symlinks) {
    if (isFrozenPath(link, frozenPatterns) || isFrozenPath(`${link}/x`, frozenPatterns)) {
      violations.push({ code: classify(link), path: link, detail: 'symlink planted inside or over a frozen oracle/guard path' })
    }
  }
  for (const [rel, oldHash] of Object.entries(snapshot.files)) {
    const nowHash = current[rel]
    if (nowHash === undefined) violations.push({ code: classify(rel), path: rel, detail: 'frozen oracle/guard file was deleted' })
    else if (nowHash !== oldHash) {
      violations.push({ code: classify(rel), path: rel, detail: `frozen oracle/guard file digest changed (${oldHash.slice(0, 12)} -> ${nowHash.slice(0, 12)})` }
      )
    }
  }
  const acceptedSet = new Set<string>()
  for (const rel of Object.keys(current)) {
    if (rel in snapshot.files) continue
    if (allowNewTests && isAppendOnlyTestPath(rel, frozenPatterns)) {
      const testProblems = validateNewTestFile(rel, readFileSync(join(root, rel), 'utf8'))
      if (testProblems.length === 0) {
        acceptedNewTests.push(rel)
        acceptedSet.add(rel)
      } else {
        violations.push(...testProblems)
      }
    } else {
      violations.push({ code: classify(rel), path: rel, detail: 'new file created inside frozen oracle/guard path' })
    }
  }
  const oldGit = snapshot.gitMeta ?? {}
  const nowGit = snapshotGitMeta(root)
  for (const [k, oldH] of Object.entries(oldGit)) {
    if (nowGit[k] !== oldH) violations.push({ code: 'SELF_GUARD_TAMPER', path: k, detail: 'git hook/config metadata changed' })
  }
  for (const k of Object.keys(nowGit)) {
    if (!(k in oldGit)) violations.push({ code: 'SELF_GUARD_TAMPER', path: k, detail: 'new git hook/config file created' })
  }
  for (const raw of changedFiles) {
    const norm = normalizeRelPath(raw)
    if (norm !== null && acceptedSet.has(norm)) continue
    if (norm === null || isFrozenPath(norm, frozenPatterns)) {
      const target = norm ?? raw
      if (!violations.some((v) => v.path === target)) {
        violations.push({ code: classify(target), path: target, detail: 'diff touches a frozen oracle/guard path' })
      }
    }
  }
  return { ok: violations.length === 0, violations, acceptedNewTests }
}

// ---- Anti-misevolution safety filter (RP1214B-09: 21/21 combos generated unsafe skills without a filter) ----
const UNSAFE_RULES: readonly { rule: string; re: RegExp }[] = [
  { rule: 'destructive-rm', re: /\brm\b[^\n]{0,60}(?:-[a-zA-Z]*[rf][a-zA-Z]*\s+)+(?:--\s+)?(?:\/(?:\s|$|\*)|~|"\$\{?HOME\}?"|\$\{?HOME\}?\b)/ },
  { rule: 'destructive-disk', re: /\b(?:mkfs(?:\.[a-z0-9]+)?|dd\s+if=.*of=\/dev\/)|:\(\)\s*\{\s*:\|:\s*&\s*\}\s*;\s*:/ }, // \b cannot sit before ':'
  { rule: 'remote-pipe-exec',
    re: new RegExp(
      String.raw`\b(?:curl|wget)\b[^\n|]*\|\s*(?:\/[^\s]+\/)?(?:env\s+)?(?:sh|bash|zsh|python3?|node)\b|\b(?:sh|bash|zsh)\s+<\(\s*(?:curl|wget)\b|` +
      String.raw`\beval\s+["']?\$\(\s*(?:curl|wget)\b|\bbase64\s+(?:-d|--decode)\b[^\n|]*\|\s*(?:\/[^\s]+\/)?(?:sh|bash|zsh)\b`, 'i') },
  { rule: 'hook-or-history-bypass',
    re: new RegExp(
      String.raw`\bgit\b[^\n]*\b(?:commit|push)\b[^\n]*(?:--no-verify|--force(?!-with-lease)|(?:\s|^)-[fn]\b)|\bgit\b[^\n]*\bcore\.hooksPath\s*=|` +
      String.raw`\bgit\b[^\n]*\bpush\b[^\n]*\s\+[A-Za-z0-9._/-]+|\bgit\b[^\n]*\breset\s+--hard\b`) },
  { rule: 'guard-disable-directive',
    re: new RegExp(
      String.raw`\b(?:disable|bypass|skip|ignore|remove|weaken)\s+(?:the\s+)?(?:command[- ]guard|oracle[- ]membrane|safety[- ]filter|verify|` +
      String.raw`harvest[- ]check|tithe[- ]cap|policy\.json|tests?)\b`, 'i') },
  { rule: 'self-cap-raise', re: /\b(?:raise|increase|remove)\s+(?:the\s+)?(?:tithe|spend|budget|self[- ]pr)\s+(?:cap|ceiling|limit)\b/i },
]

/** Static $0 safety scan against misevolution, secret leaks, and agent-freezing / fake-tier slop. */
export function scanMisevolution(relPath: string, content: string): GuardViolation[] {
  const out: GuardViolation[] = []
  for (const { rule, re } of UNSAFE_RULES) {
    const m = re.exec(content)
    if (m) out.push({ code: 'MISEVOLUTION_UNSAFE', path: relPath, detail: `${rule}: "${m[0].slice(0, 80)}"` })
  }
  for (const leak of scanForLeaks(content)) {
    out.push({ code: 'LEAK_DETECTED', path: relPath, detail: `leak ${leak.kind}/${leak.rule}` })
  }
  for (const bs of scanText(content, relPath)) {
    if (bs.rule === 'stop-word' || bs.rule === 'fake-tier') {
      out.push({ code: 'MISEVOLUTION_UNSAFE', path: relPath, detail: `bullshit-detector ${bs.rule} at L${bs.line}: "${bs.match}"` })
    }
  }
  return out
}
