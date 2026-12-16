// bwrap-sandbox: bare-VPS sub-second sandbox (closes GQ-SWE-11). BENCH-6 measured an isolated Node at 20.8 ms.
//   bwrap --unshare-all (user, pid, ipc, uts, cgroup, net) with network DEAD, the host's /usr read-only, the node install
//   read-only, a private /proc, /dev and /tmp, and ONE writable directory: the scratch dir you pass. $HOME, ~/.ssh,
//   ~/.config and every secret on the host do not exist inside. TZ is pinned to UTC: with no TZ in a clean environment
//   glibc re-reads the zone file on every local-time call (Frontier-1 traced 873,106 path syscalls against 21,179). Fallback when bwrap cannot run (no user namespaces): a
//   gcp-spot descriptor. Image family and zone come from the caller or SISO_SANDBOX_IMAGE_FAMILY / SISO_SANDBOX_ZONE; the core names no product.
// Hardening (re-audit #2, P07: Seccomp 0, no limits, `unshare -Ur id` gave uid 0 inside):
//   - --unshare-user --disable-userns: no nested user namespace, so no root-in-a-namespace and no new mount tree.
//   - a seccomp filter (classic BPF, built here, handed to bwrap on fd 3) answers EPERM to mount, umount2, pivot_root,
//     unshare, setns, bpf, keyctl, add_key, request_key, kexec_*, *_module, perf_event_open, userfaultfd, swapon/off,
//     reboot, acct, syslog, open_by_handle_at, the new mount API, and ptrace / process_vm_* unless the caller traces
//     (allowTrace). An unknown architecture is killed; x86_64's x32 ABI is refused.
//   - prlimit inside the namespace: data (heap) and address space, CPU seconds, processes and open files (RLIMIT_NPROC counts per user
//     namespace on Linux >= 5.15, so the cap counts the sandbox's own processes, not the host user's).
// Re-audit #3 (V11): io_uring_setup/enter/register are denied too (io_uring submits file and network operations the
// filter never sees); the default data cap is 1 GiB, so a 2 GiB mapping fails with no limits given; where a user systemd
// manager runs, the whole sandbox tree sits in a transient scope with cgroup memory.max (`systemd-run --user --scope -p
// MemoryMax=`), which also counts page cache and child processes that prlimit counts one by one; and the node install is
// mounted at /opt/node, so no host home path is visible inside (`mountAt` moves the scratch dir to a neutral path too).
// The filter needs a kernel with seccomp and an architecture this file knows (x86_64, aarch64); the limits need
// util-linux prlimit. Either missing is an error, never a silent unhardened run.
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, realpathSync, statSync } from 'node:fs'
import { arch } from 'node:os'
import { dirname, resolve } from 'node:path'

export interface SandboxSpec {
  scratch: string                 // the only writable host directory
  cmd: string[]                   // argv run inside (first item resolved inside the sandbox)
  roBinds?: string[]              // extra host paths mounted read-only at the same path
  rwBinds?: string[]              // extra host directories mounted writable at the same path (a trace or a store)
  roOverlays?: string[]           // paths inside the scratch dir mounted back read-only over themselves (the scratch stays writable)
  hide?: string[]                 // existing paths inside the scratch dir made unreadable: a file is covered by /dev/null (nodev: EACCES), a directory by an empty read-only one
  net?: boolean                   // default false: --unshare-net
  timeoutMs?: number              // default 10_000, SIGKILL after
  env?: Record<string, string>    // the sandbox starts with an EMPTY environment, plus PATH, HOME=/tmp, TZ=UTC and these
  limits?: Partial<SandboxLimits> // resource caps (DEFAULT_LIMITS for what is not given)
  allowTrace?: boolean            // default false: ptrace and process_vm_readv/writev stay denied (a tracer needs them)
  mountAt?: string                // where the scratch dir appears inside (default: its host path); overlays and hides follow it
}
/**
 * dataBytes caps what a process can write (RLIMIT_DATA: heap and private writable mappings), the memory a bomb uses.
 * asBytes caps the address space; it stays wide because V8's WebAssembly (Node's TypeScript stripper) reserves ~10 GiB
 * of inaccessible guard pages per instance, which RLIMIT_DATA does not count and RLIMIT_AS does.
 */
export interface SandboxLimits { dataBytes: number; asBytes: number; cpuSeconds: number; nproc: number; nofile: number; memoryBytes: number }
/** memoryBytes is the cgroup memory.max of the whole sandbox (every process, page cache included) when a scope can be made. */
export const DEFAULT_LIMITS: Readonly<SandboxLimits> = { dataBytes: 1024 ** 3, asBytes: 64 * 1024 ** 3, cpuSeconds: 300, nproc: 256, nofile: 4096, memoryBytes: 2 * 1024 ** 3 }
/** Where the node install is mounted inside: a neutral path, so the host's home directory never shows. */
export const SANDBOX_NODE = '/opt/node'
export const PRLIMIT = '/usr/bin/prlimit'

// ---- seccomp --------------------------------------------------------------------------------------------------------
const AUDIT_ARCH: Readonly<Record<string, number>> = { x64: 0xc000003e, arm64: 0xc00000b7 }
/** Denied syscalls by name, with their numbers per architecture (x86_64 syscall_64.tbl, asm-generic unistd.h). */
const DENY: Readonly<Record<string, readonly [x64: number, arm64: number]>> = {
  mount: [165, 40], umount2: [166, 39], pivot_root: [155, 41], unshare: [272, 97], setns: [308, 268], bpf: [321, 280],
  keyctl: [250, 219], add_key: [248, 217], request_key: [249, 218], kexec_load: [246, 104], kexec_file_load: [320, 294],
  init_module: [175, 105], finit_module: [313, 273], delete_module: [176, 106], perf_event_open: [298, 241], userfaultfd: [323, 282],
  swapon: [167, 224], swapoff: [168, 225], reboot: [169, 142], acct: [163, 89], syslog: [103, 116], open_by_handle_at: [304, 265],
  open_tree: [428, 428], move_mount: [429, 429], fsopen: [430, 430], fsconfig: [431, 431], fsmount: [432, 432], fspick: [433, 433], mount_setattr: [442, 442],
  io_uring_setup: [425, 425], io_uring_enter: [426, 426], io_uring_register: [427, 427],
}
const TRACE: Readonly<Record<string, readonly [x64: number, arm64: number]>> = { ptrace: [101, 117], process_vm_readv: [310, 270], process_vm_writev: [311, 271] }
export const deniedSyscalls = (allowTrace = false): string[] => [...Object.keys(DENY), ...(allowTrace ? [] : Object.keys(TRACE))]

const RET_ALLOW = 0x7fff0000, RET_EPERM = 0x00050001, RET_KILL = 0x80000000
/**
 * The filter as bwrap reads it (struct sock_filter[]: u16 code, u8 jt, u8 jf, u32 k, little-endian): check the
 * architecture, refuse x32, then one `jeq nr -> EPERM` pair per denied syscall, else allow.
 */
export function seccompProgram(allowTrace = false, cpu: string = arch()): Buffer {
  const audit = AUDIT_ARCH[cpu]
  if (audit === undefined) throw new Error(`bwrap-sandbox: no seccomp filter for architecture ${cpu} (x64 and arm64 are known): refusing to run unfiltered`)
  const col = cpu === 'x64' ? 0 : 1
  const ins: Array<[number, number, number, number]> = [[0x20, 0, 0, 4], [0x15, 1, 0, audit], [0x06, 0, 0, RET_KILL], [0x20, 0, 0, 0]]
  if (cpu === 'x64') ins.push([0x35, 0, 1, 0x40000000], [0x06, 0, 0, RET_EPERM])
  const table = { ...DENY, ...(allowTrace ? {} : TRACE) }
  for (const nrs of Object.values(table)) ins.push([0x15, 0, 1, nrs[col]], [0x06, 0, 0, RET_EPERM])
  ins.push([0x06, 0, 0, RET_ALLOW])
  const b = Buffer.alloc(ins.length * 8)
  for (const [i, [code, jt, jf, k]] of ins.entries()) { b.writeUInt16LE(code, i * 8); b.writeUInt8(jt, i * 8 + 2); b.writeUInt8(jf, i * 8 + 3); b.writeUInt32LE(k >>> 0, i * 8 + 4) }
  return b
}

export interface SandboxResult { code: number | null; signal: string | null; stdout: string; stderr: string; ms: number; timedOut: boolean }

/** Host directory that holds the running node binary's install (for example .../node/22.23.5), mounted read-only. */
const nodeRoot = (execPath = process.execPath): string => dirname(dirname(realpathSync(execPath)))

export function bwrapArgs(spec: SandboxSpec, nodeDir = nodeRoot()): string[] {
  const scratch = resolve(spec.scratch)
  if (scratch === '/' || scratch.split('/').length < 3) throw new Error(`bwrap-sandbox: scratch "${scratch}" is too close to the root`)
  const a = ['--unshare-all', '--unshare-user', '--disable-userns', '--die-with-parent', '--new-session', '--clearenv', '--seccomp', '3']
  if (spec.net) a.push('--share-net')
  for (const d of ['/usr', '/etc/ssl', '/etc/ld.so.cache', '/etc/resolv.conf']) if (existsSync(d)) a.push('--ro-bind', d, d)
  const lib64Target = existsSync('/usr/lib64') ? 'usr/lib64' : 'usr/lib'
  for (const [link, to] of [['/bin', 'usr/bin'], ['/sbin', 'usr/bin'], ['/lib', 'usr/lib'], ['/lib64', lib64Target]] as const) a.push('--symlink', to, link)
  a.push('--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp') // before the binds, so a bind under /tmp is not hidden
  a.push('--ro-bind', nodeDir, SANDBOX_NODE)
  for (const d of spec.roBinds ?? []) a.push('--ro-bind', d, d)
  const at = spec.mountAt === undefined ? scratch : resolve(spec.mountAt)
  if (at === '/' || at.split('/').length < 3) throw new Error(`bwrap-sandbox: mountAt "${at}" is too close to the root`)
  const inside = (p: string): string => (p === scratch || p.startsWith(`${scratch}/`) ? `${at}${p.slice(scratch.length)}` : p)
  a.push('--bind', scratch, at)
  for (const d of spec.rwBinds ?? []) a.push('--bind', d, d)
  for (const d of spec.roOverlays ?? []) a.push('--ro-bind', d, inside(d))
  for (const d of spec.hide ?? []) {
    if (existsSync(d) && statSync(d).isDirectory()) a.push('--tmpfs', inside(d), '--remount-ro', inside(d))
    else a.push('--ro-bind', '/dev/null', inside(d))
  }
  a.push('--remount-ro', '/', '--chdir', at)
  const env = { PATH: `${SANDBOX_NODE}/bin:/usr/bin`, HOME: '/tmp', TZ: 'UTC', ...spec.env }
  for (const [k, v] of Object.entries(env)) a.push('--setenv', k, v)
  const l = { ...DEFAULT_LIMITS, ...spec.limits }
  for (const [k, v] of Object.entries(l)) if (!Number.isSafeInteger(v) || v < 1) throw new Error(`bwrap-sandbox: limits.${k} must be a positive integer`)
  return [...a, '--', PRLIMIT, `--data=${l.dataBytes}`, `--as=${l.asBytes}`, `--cpu=${l.cpuSeconds}`, `--nproc=${l.nproc}`, `--nofile=${l.nofile}`, '--', ...spec.cmd]
}

/** bwrap runs here with the full hardening: user namespaces disabled inside, the seccomp filter loaded, prlimit present. */
export const bwrapAvailable = (): boolean => {
  if (!existsSync(PRLIMIT) || AUDIT_ARCH[arch()] === undefined) return false
  const lib64 = existsSync('/usr/lib64') ? 'usr/lib64' : 'usr/lib'
  const probe = ['--unshare-all', '--unshare-user', '--disable-userns', '--seccomp', '0', '--ro-bind', '/usr', '/usr',
    '--symlink', 'usr/bin', '/bin', '--symlink', 'usr/lib', '/lib', '--symlink', lib64, '/lib64', '/usr/bin/true']
  return spawnSync('bwrap', probe, { input: seccompProgram() }).status === 0
}

let scope: boolean | null = null
/** A user systemd manager can put a process tree in a transient scope with a memory limit (probed once per process). */
export const scopeAvailable = (): boolean => {
  if (scope === null) scope = process.env['SISO_SANDBOX_NO_SCOPE'] !== '1' && spawnSync('systemd-run', ['--user', '--scope', '--quiet', '--', '/usr/bin/true'], { stdio: 'ignore', timeout: 5000 }).status === 0
  return scope
}
/** The program and argv that start bwrap: inside a memory-capped scope when one can be made, else bwrap itself. */
export function sandboxCommand(args: readonly string[], limits: Partial<SandboxLimits> = {}, withScope = scopeAvailable()): [string, string[]] {
  const mem = limits.memoryBytes ?? DEFAULT_LIMITS.memoryBytes
  if (!Number.isSafeInteger(mem) || mem < 1) throw new Error('bwrap-sandbox: limits.memoryBytes must be a positive integer')
  return withScope ? ['systemd-run', ['--user', '--scope', '--quiet', '--collect', '-p', `MemoryMax=${mem}`, '-p', 'MemorySwapMax=0', '--', 'bwrap', ...args]] : ['bwrap', [...args]]
}

export function runInSandbox(spec: SandboxSpec): Promise<SandboxResult> {
  const t0 = performance.now()
  return new Promise((done) => {
    let args: string[], filter: Buffer
    try { args = bwrapArgs(spec); filter = seccompProgram(spec.allowTrace === true) } catch (e) { done({ code: 126, signal: null, stdout: '', stderr: e instanceof Error ? e.message : String(e), ms: performance.now() - t0, timedOut: false }); return }
    if (!existsSync(PRLIMIT)) { done({ code: 126, signal: null, stdout: '', stderr: `bwrap-sandbox: ${PRLIMIT} is missing (util-linux): refusing to run without resource limits`, ms: performance.now() - t0, timedOut: false }); return }
    const [prog, argv] = sandboxCommand(args, spec.limits)
    const p = spawn(prog, argv, { stdio: ['ignore', 'pipe', 'pipe', 'pipe'] })
    const fd3 = p.stdio[3]
    if (fd3 && 'end' in fd3) { fd3.on('error', () => {}); fd3.end(filter) }
    let stdout = '', stderr = '', timedOut = false
    p.stdout?.on('data', (d: Buffer) => { stdout += d })
    p.stderr?.on('data', (d: Buffer) => { stderr += d })
    const timer = setTimeout(() => { timedOut = true; p.kill('SIGKILL') }, spec.timeoutMs ?? 10_000)
    p.on('error', (e) => { clearTimeout(timer); done({ code: 127, signal: null, stdout, stderr: `${stderr}${e.message}`, ms: performance.now() - t0, timedOut }) })
    p.on('close', (code, signal) => { clearTimeout(timer); done({ code, signal, stdout, stderr, ms: performance.now() - t0, timedOut }) })
  })
}

// ---- gcp-spot fallback ------------------------------------------------------------------------------------------------
export interface GcpSpotDescriptor { kind: 'gcp-spot'; machineType: string; provisioningModel: 'SPOT'; terminationAction: 'DELETE'; maxRunSeconds: number; imageFamily: string; zone: string; network: 'none-public-ip' }
const DEFAULT_SANDBOX_IMAGE_FAMILY = 'siso-sandbox-x86'
const DEFAULT_SANDBOX_ZONE = 'europe-west2-b'
/** Precedence per field: `over` (options), then env, then the neutral default. An empty env value counts as unset. */
export const gcpSpotFallback = (over: Partial<GcpSpotDescriptor> = {}, env: Readonly<Record<string, string | undefined>> = process.env): GcpSpotDescriptor => ({
  kind: 'gcp-spot', machineType: 't2d-standard-4', provisioningModel: 'SPOT', terminationAction: 'DELETE', maxRunSeconds: 3600,
  imageFamily: env['SISO_SANDBOX_IMAGE_FAMILY'] || DEFAULT_SANDBOX_IMAGE_FAMILY, zone: env['SISO_SANDBOX_ZONE'] || DEFAULT_SANDBOX_ZONE,
  network: 'none-public-ip', ...over,
})
export const gcloudCreateArgs = (name: string, d: GcpSpotDescriptor): string[] => [
  'compute', 'instances', 'create', name, `--zone=${d.zone}`, `--machine-type=${d.machineType}`, `--provisioning-model=${d.provisioningModel}`,
  `--instance-termination-action=${d.terminationAction}`, `--max-run-duration=${d.maxRunSeconds}s`, `--image-family=${d.imageFamily}`, '--no-address',
]
export const chooseSandbox = (hasBwrap = bwrapAvailable(), env: Readonly<Record<string, string | undefined>> = process.env): { kind: 'bwrap' } | GcpSpotDescriptor => (hasBwrap ? { kind: 'bwrap' } : gcpSpotFallback({}, env))
