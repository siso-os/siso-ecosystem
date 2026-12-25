// Kernel fences for Familiar verification commands.
import { spawnSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { dirname, join, resolve } from 'node:path'
import { normalizeRelPath } from './familiar-policy.ts'
import { verifyOracleMembrane, type GuardViolation, type OracleSnapshot } from './familiar-membrane.ts'
import { must } from './must.ts'

const FROZEN_DIR_ROOTS = ['test', 'tests', 'evals', '.agents/hooks', '.github/workflows', '.familiar', '.siso', '.git']

let cachedBwrap: boolean | undefined
/** Probe real bwrap namespace capability once using a fixed no-op command (never trusts child stderr). */
export function hasBwrap(): boolean {
  if (cachedBwrap !== undefined) return cachedBwrap
  if (process.platform !== 'linux') { cachedBwrap = false; return false }
  const probe = spawnSync('bwrap', ['--unshare-pid', '--ro-bind', '/', '/', '--', 'true'], { encoding: 'utf8', timeout: 5000 })
  cachedBwrap = probe.status === 0
  return cachedBwrap
}

/** Build bubblewrap args: unshare namespaces, optional --unshare-net, isolated HOME, and --ro-bind over frozen dirs + .git + files. */
function buildBwrapArgs(opts: {
  worktreeDir: string
  scratchDir: string
  roOracleRelPaths: readonly string[]
  cmd: readonly string[]
  allowNet?: boolean | undefined
}): string[] {
  const worktree = resolve(opts.worktreeDir)
  const scratch = resolve(opts.scratchDir)
  const fakeHome = join(scratch, 'home')
  const args: string[] = ['--unshare-pid', '--unshare-uts', '--unshare-ipc', '--die-with-parent', '--new-session']
  if (!opts.allowNet) args.push('--unshare-net')

  const sysDirs = ['/usr', '/bin', '/sbin', '/lib', '/lib64', '/etc']
  for (const sysDir of sysDirs) {
    if (existsSync(sysDir)) args.push('--ro-bind', sysDir, sysDir)
  }
  args.push('--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp')

  // Hide host $HOME completely; expose ONLY the Node binary prefix read-only (never $HOME itself!).
  const home = process.env['HOME'] ? resolve(process.env['HOME']) : null
  if (home && existsSync(home)) args.push('--tmpfs', home)
  const realExec = realpathSync(process.execPath)
  const execBinDir = dirname(realExec)
  if (home && execBinDir.startsWith(`${home}/`)) {
    const execRoot = dirname(execBinDir)
    const bindTarget = execRoot !== home && execRoot.startsWith(`${home}/`) ? execRoot : execBinDir
    if (bindTarget !== home && existsSync(bindTarget)) args.push('--ro-bind', bindTarget, bindTarget)
  } else if (!sysDirs.some((d) => realExec.startsWith(`${d}/`))) {
    // A Node outside $HOME and the system dirs (CI's /opt/hostedtoolcache/node/<v>/x64): its prefix, read-only.
    const execRoot = dirname(execBinDir)
    const bindTarget = execRoot === '/' ? execBinDir : execRoot
    if (existsSync(bindTarget)) args.push('--ro-bind', bindTarget, bindTarget)
  }

  args.push('--bind', worktree, worktree)
  args.push('--bind', scratch, scratch)
  args.push('--setenv', 'HOME', fakeHome)
  args.push('--setenv', 'SISO_SCRATCH_DIR', scratch)
  args.push('--setenv', 'FAMILIAR_SANDBOX', 'bwrap-ro-overlay')

  const bound = new Set<string>()
  const addRoBind = (abs: string): void => {
    if (bound.has(abs)) return
    const st = lstatSync(abs, { throwIfNoEntry: false })
    if (!st || st.isSymbolicLink()) return
    bound.add(abs)
    args.push('--ro-bind', abs, abs)
  }
  for (const dirRel of FROZEN_DIR_ROOTS) addRoBind(join(worktree, dirRel))
  for (const rel of opts.roOracleRelPaths) {
    const norm = normalizeRelPath(rel)
    if (norm) addRoBind(join(worktree, norm))
  }
  args.push('--chdir', worktree, '--', ...opts.cmd)
  return args
}

// Use the pinned package beside this installation, never a verifier-controlled PATH entry.
const srt = fileURLToPath(new URL('../node_modules/@anthropic-ai/sandbox-runtime/dist/cli.js', import.meta.url))
let cachedSrt: boolean | undefined

export function buildSrtSettings(opts: {
  worktreeDir: string
  scratchDir: string
  roOracleRelPaths: readonly string[]
  allowNet?: boolean | undefined
}) {
  const worktree = resolve(opts.worktreeDir)
  const scratch = resolve(opts.scratchDir)
  // srt interprets glob characters in existing roots as patterns as well as literals.
  if ([worktree, scratch].some(root => /[*?[\]]/.test(root))) throw new Error('Unsafe glob in srt write root')
  const protectedPaths = [...FROZEN_DIR_ROOTS, ...opts.roOracleRelPaths.map(normalizeRelPath).filter(rel => rel !== null)]
  return {
    // srt 0.0.83 rejects "*" in allowedDomains. Even allowNet must fail closed.
    network: { allowedDomains: [], deniedDomains: ['*'], strictAllowlist: true },
    filesystem: {
      denyRead: [],
      allowWrite: [worktree, scratch],
      denyWrite: [...protectedPaths.map(rel => join(worktree, rel)), '/tmp/claude', '/private/tmp/claude'],
    },
  }
}

function hasSrt(): boolean {
  if (process.platform !== 'darwin') return false
  if (cachedSrt === undefined) {
    const home = mkdtempSync(join(tmpdir(), 'familiar-probe-'))
    try {
      const probe = spawnSync(process.execPath, [srt, '--', '/usr/bin/true'], {
        cwd: home, env: { ...process.env, HOME: home }, timeout: 5000, stdio: 'ignore',
      })
      cachedSrt = probe.status === 0
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  }
  return cachedSrt
}

/** Why no kernel fence ran, in words an operator can act on. */
export function noFenceReason(): string {
  if (process.platform !== 'darwin') return 'bwrap unavailable'
  return existsSync(srt) ? 'srt probe failed' : `srt not installed (run npm ci in ${fileURLToPath(new URL('..', import.meta.url))})`
}

export type MembraneExecResult = {
  ok: boolean
  exitCode: number
  sandboxKind: 'bwrap-ro-overlay' | 'srt-seatbelt' | 'host-hash-tripwire'
  stdout: string
  stderr: string
  membrane: { ok: boolean; violations: GuardViolation[] }
}

/** Run a command under the available kernel fence (never falls back to host from child stderr!) and verify zero oracle tamper. */
export function execInMembrane(
  repoDir: string,
  snapshot: OracleSnapshot,
  cmd: readonly string[],
  opts: { scratchDir: string; allowNet?: boolean; allowHostFallback?: boolean; timeoutMs?: number },
): MembraneExecResult {
  if (cmd.length === 0) throw new Error('command is required')
  const worktree = resolve(repoDir)
  const scratch = resolve(opts.scratchDir)
  mkdirSync(join(scratch, 'home'), { recursive: true })

  let sandboxKind: MembraneExecResult['sandboxKind']
  let res: ReturnType<typeof spawnSync>
  let warning = ''

  if (hasBwrap()) {
    sandboxKind = 'bwrap-ro-overlay'
    res = spawnSync(
      'bwrap',
      buildBwrapArgs({ worktreeDir: worktree, scratchDir: scratch, roOracleRelPaths: Object.keys(snapshot.files), cmd, allowNet: opts.allowNet }),
      { encoding: 'utf8', timeout: opts.timeoutMs ?? 120_000 },
    )
  } else if (hasSrt()) {
    sandboxKind = 'srt-seatbelt'
    const root = realpathSync(scratch)
    const settings = buildSrtSettings({
      worktreeDir: realpathSync(worktree), scratchDir: root,
      roOracleRelPaths: Object.keys(snapshot.files), allowNet: opts.allowNet,
    })
    const temp = mkdtempSync(join(root, 'tmp-'))
    const config = join(temp, 'settings.json')
    try {
      writeFileSync(config, JSON.stringify(settings), { mode: 0o600, flag: 'wx' })
      res = spawnSync(process.execPath, [srt, '--settings', config, '--', ...cmd], {
        cwd: worktree, encoding: 'utf8', timeout: opts.timeoutMs ?? 120_000,
        env: { ...process.env, HOME: join(root, 'home'), TMPDIR: temp,
          SISO_SCRATCH_DIR: root, FAMILIAR_SANDBOX: sandboxKind },
      })
    } finally {
      rmSync(temp, { recursive: true, force: true })
    }
  } else {
    const missing = noFenceReason()
    if (!opts.allowHostFallback) {
      return {
        ok: false, exitCode: 126, sandboxKind: 'host-hash-tripwire', stdout: '',
        stderr: `${missing} and allowHostFallback is false`,
        membrane: { ok: false, violations: [{ code: 'SELF_GUARD_TAMPER', path: '.', detail: 'kernel sandbox unavailable' }] },
      }
    }
    sandboxKind = 'host-hash-tripwire'
    // Never silent: callers and logs must see that only the hash check guarded this run.
    warning = `familiar: UNFENCED: ${missing}; the command ran on the host and only the hash check guarded the oracles\n`
    res = spawnSync(must(cmd[0]), cmd.slice(1), {
      cwd: worktree, encoding: 'utf8', timeout: opts.timeoutMs ?? 120_000,
      env: { ...process.env, SISO_SCRATCH_DIR: scratch, FAMILIAR_SANDBOX: 'host-hash-tripwire' },
    })
  }

  const membrane = verifyOracleMembrane(worktree, snapshot)
  const exitCode = res.status ?? 1
  return { ok: exitCode === 0 && membrane.ok, exitCode, sandboxKind, stdout: String(res.stdout ?? ''), stderr: warning + String(res.stderr ?? ''), membrane }
}
