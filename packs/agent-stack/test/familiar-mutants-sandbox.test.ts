// The kernel fences, driven on any host: a fake bwrap on PATH and a fake node for srt record exactly what would run.
import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildSrtSettings, execInMembrane, noFenceReason } from '../src/familiar-sandbox.ts'
import { snapshotOracles } from '../src/familiar-membrane.ts'
import { mkTmp } from './helpers.ts'
import { must } from '../src/must.ts'
import type * as SandboxModule from '../src/familiar-sandbox.ts'

type Sandbox = typeof SandboxModule
let n = 0
/** A private copy of the module, so each scenario probes the fences afresh. */
const fresh = async (): Promise<Sandbox> => await import(`../src/familiar-sandbox.ts?n=${++n}`) as Sandbox

const tmp = () => realpathSync(mkTmp('siso-fence-'))
const script = (path: string, body: string) => { writeFileSync(path, `#!/bin/sh\n${body}\n`); chmodSync(path, 0o755); return path }
const lines = (path: string) => readFileSync(path, 'utf8').split('\n').slice(0, -1)

function withHost<T>(host: { platform: string; execPath?: string; HOME?: string; PATH?: string }, fn: () => T): T {
  const platform = must(Object.getOwnPropertyDescriptor(process, 'platform'))
  const execPath = process.execPath
  const env = { HOME: process.env['HOME'], PATH: process.env['PATH'] }
  Object.defineProperty(process, 'platform', { ...platform, value: host.platform })
  if (host.execPath) process.execPath = host.execPath
  if (host.HOME !== undefined) process.env['HOME'] = host.HOME
  if (host.PATH !== undefined) process.env['PATH'] = host.PATH
  try { return fn() } finally {
    Object.defineProperty(process, 'platform', platform)
    process.execPath = execPath
    Object.assign(process.env, env)
  }
}

function repo(): string {
  const dir = tmp()
  mkdirSync(join(dir, 'test'))
  mkdirSync(join(dir, 'src'))
  writeFileSync(join(dir, 'test/a.test.ts'), 'a\n')
  writeFileSync(join(dir, 'package.json'), '{}\n')
  symlinkSync(join(dir, 'src'), join(dir, 'evals'))
  return dir
}

function fakeBwrap(probeStatus = 0) {
  const bin = tmp()
  const log = join(bin, 'argv')
  script(join(bin, 'bwrap'), [
    `echo call >> '${bin}/calls'`,
    `last=; for a in "$@"; do last=$a; done`,
    `if [ "$last" = true ]; then printf '%s\\n' "$@" > '${bin}/probe'; exit ${probeStatus}; fi`,
    `printf '%s\\n' "$@" > '${log}'`,
    'echo fenced-out; echo fenced-err >&2; exit 0',
  ].join('\n'))
  return { bin, log, path: `${bin}:/bin:/usr/bin` }
}

const SYS = ['/usr', '/bin', '/sbin', '/lib', '/lib64', '/etc']
const sysBinds = SYS.flatMap((d) => (existsSync(d) ? ['--ro-bind', d, d] : []))

/** Run `true` under the fake bwrap with node at `execPath` and HOME at `home`; returns the recorded argv and its parts. */
async function bwrapRun(opts: { execPath: string; home: string; allowNet?: boolean }) {
  const { execInMembrane: run } = await fresh()
  const fake = fakeBwrap()
  const wt = repo()
  const scratch = tmp()
  const snap = snapshotOracles(wt)
  const res = withHost({ platform: 'linux', execPath: opts.execPath, HOME: opts.home, PATH: fake.path },
    () => run(wt, snap, ['echo', 'hi'], { scratchDir: scratch, ...(opts.allowNet ? { allowNet: true } : {}) }))
  return { res, argv: lines(fake.log), wt, scratch, fake }
}

test('bwrap: the full argument list hides HOME, binds only node, and re-mounts every oracle read-only', async () => {
  const home = tmp()
  mkdirSync(join(home, 'nvm/v1/bin'), { recursive: true })
  const node = script(join(home, 'nvm/v1/bin/node'), 'exit 0')
  const { res, argv, wt, scratch, fake } = await bwrapRun({ execPath: node, home })
  assert.deepEqual(argv, [
    '--unshare-pid', '--unshare-uts', '--unshare-ipc', '--die-with-parent', '--new-session', '--unshare-net',
    ...sysBinds, '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp',
    '--tmpfs', home, '--ro-bind', join(home, 'nvm/v1'), join(home, 'nvm/v1'),
    '--bind', wt, wt, '--bind', scratch, scratch,
    '--setenv', 'HOME', join(scratch, 'home'), '--setenv', 'SISO_SCRATCH_DIR', scratch, '--setenv', 'FAMILIAR_SANDBOX', 'bwrap-ro-overlay',
    '--ro-bind', join(wt, 'test'), join(wt, 'test'),
    '--ro-bind', join(wt, 'package.json'), join(wt, 'package.json'),
    '--ro-bind', join(wt, 'test/a.test.ts'), join(wt, 'test/a.test.ts'),
    '--chdir', wt, '--', 'echo', 'hi',
  ])
  assert.deepEqual(lines(join(fake.bin, 'probe')), ['--unshare-pid', '--ro-bind', '/', '/', '--', 'true'])
  assert.ok(existsSync(join(scratch, 'home')))
  assert.deepEqual(res, {
    ok: false, exitCode: 0, sandboxKind: 'bwrap-ro-overlay', stdout: 'fenced-out\n', stderr: 'fenced-err\n', membrane: res.membrane,
  })
  assert.equal(res.membrane.ok, false)
})

test('bwrap: allowNet keeps the network; node directly in HOME/bin binds only its bin folder', async () => {
  const home = tmp()
  mkdirSync(join(home, 'bin'))
  const node = script(join(home, 'bin/node'), 'exit 0')
  const { argv } = await bwrapRun({ execPath: node, home, allowNet: true })
  assert.ok(!argv.includes('--unshare-net'))
  const at = argv.indexOf(home)
  assert.deepEqual(argv.slice(at - 1, at + 5), ['--tmpfs', home, '--ro-bind', join(home, 'bin'), join(home, 'bin'), '--bind'])
})

test('bwrap: node sitting in HOME itself is never exposed, since that would bind HOME', async () => {
  const home = tmp()
  const node = script(join(home, 'node'), 'exit 0')
  const { argv } = await bwrapRun({ execPath: node, home })
  assert.deepEqual(argv.filter((a, i) => argv[i - 1] === '--ro-bind' && a.startsWith(home)), [])
})

test('bwrap: a node outside HOME and the system folders gets its prefix read-only; a system node gets no extra bind', async () => {
  const prefix = tmp()
  mkdirSync(join(prefix, 'bin'))
  const node = script(join(prefix, 'bin/node'), 'exit 0')
  const home = tmp()
  const outside = await bwrapRun({ execPath: node, home })
  const at = outside.argv.indexOf(home)
  assert.deepEqual(outside.argv.slice(at - 1, at + 5), ['--tmpfs', home, '--ro-bind', prefix, prefix, '--bind'])
  const system = await bwrapRun({ execPath: '/bin/ls', home })
  const i = system.argv.indexOf(home)
  assert.equal(system.argv[i + 1], '--bind')
})

test('bwrap: a missing HOME folder is not mounted', async () => {
  const gone = join(tmp(), 'gone')
  const { argv } = await bwrapRun({ execPath: '/bin/ls', home: gone })
  assert.ok(!argv.includes(gone))
  assert.equal(argv[argv.indexOf('/tmp') + 1], '--bind')
})

test('hasBwrap: false off linux without spawning, false when the probe fails, and probed once', async () => {
  const off = await fresh()
  const fake = fakeBwrap()
  withHost({ platform: 'darwin', PATH: fake.path }, () => { assert.equal(off.hasBwrap(), false); assert.equal(off.hasBwrap(), false) })
  assert.equal(existsSync(join(fake.bin, 'calls')), false)
  const bad = await fresh()
  const failing = fakeBwrap(1)
  withHost({ platform: 'linux', PATH: failing.path }, () => { assert.equal(bad.hasBwrap(), false); assert.equal(bad.hasBwrap(), false) })
  assert.deepEqual(lines(join(failing.bin, 'calls')), ['call'])
  const good = await fresh()
  const ok = fakeBwrap()
  withHost({ platform: 'linux', PATH: ok.path }, () => { assert.equal(good.hasBwrap(), true); assert.equal(good.hasBwrap(), true) })
  assert.deepEqual(lines(join(ok.bin, 'calls')), ['call'])
})

test('srt: the probe runs in a throwaway HOME, then the command runs under the written settings', async () => {
  const { execInMembrane: run } = await fresh()
  const bin = tmp()
  const node = script(join(bin, 'node'), [
    `echo call >> '${bin}/calls'`,
    `if [ "$2" = -- ]; then echo "$HOME" > '${bin}/probehome'; printf '%s\\n' "$@" > '${bin}/probe'; : > "$HOME/left"; exit 0; fi`,
    `printf '%s\\n' "$@" > '${bin}/argv'; cat "$3" > '${bin}/settings'`,
    `printf '%s\\n' "$HOME" "$TMPDIR" "$SISO_SCRATCH_DIR" "$FAMILIAR_SANDBOX" "$PWD" > '${bin}/env'`,
    'echo seat; exit 0',
  ].join('\n'))
  const wt = tmp()
  writeFileSync(join(wt, 'package.json'), '{}\n')
  const scratch = tmp()
  const snap = snapshotOracles(wt)
  const [first, second] = withHost({ platform: 'darwin', execPath: node },
    () => [run(wt, snap, ['/usr/bin/true', 'x'], { scratchDir: scratch }), run(wt, snap, ['y'], { scratchDir: scratch })])
  assert.deepEqual(first, { ok: true, exitCode: 0, sandboxKind: 'srt-seatbelt', stdout: 'seat\n', stderr: '', membrane: must(first, 'first').membrane })
  assert.equal(must(second, 'second').sandboxKind, 'srt-seatbelt')
  assert.equal(lines(join(bin, 'calls')).length, 3)
  const srt = fileURLToPath(new URL('../node_modules/@anthropic-ai/sandbox-runtime/dist/cli.js', import.meta.url))
  assert.deepEqual(lines(join(bin, 'probe')), [srt, '--', '/usr/bin/true'])
  assert.equal(existsSync(must(lines(join(bin, 'probehome'))[0])), false)
  const [home, temp, scratchEnv, kind, cwd] = lines(join(bin, 'env'))
  assert.deepEqual([home, scratchEnv, kind, cwd], [join(scratch, 'home'), scratch, 'srt-seatbelt', wt])
  assert.ok(must(temp, 'temp').startsWith(join(scratch, 'tmp-')))
  assert.equal(existsSync(must(temp, 'temp')), false)
  assert.deepEqual(lines(join(bin, 'argv')), [srt, '--settings', join(must(temp, 'temp'), 'settings.json'), '--', 'y'])
  assert.deepEqual(JSON.parse(readFileSync(join(bin, 'settings'), 'utf8')),
    buildSrtSettings({ worktreeDir: wt, scratchDir: scratch, roOracleRelPaths: ['package.json'] }))
})

test('no fence: refused with the exact result, or run on the host with a loud warning and scrubbed markers', async () => {
  const { execInMembrane: run, noFenceReason: why } = await fresh()
  const wt = tmp()
  const scratch = tmp()
  const snap = snapshotOracles(wt)
  const cmd = ['/bin/sh', '-c', 'echo "$SISO_SCRATCH_DIR|$FAMILIAR_SANDBOX|$PWD"; echo oops >&2; exit 3']
  const [missing, refused, ran] = withHost({ platform: 'freebsd' }, () => [
    why(), run(wt, snap, cmd, { scratchDir: scratch }), run(wt, snap, cmd, { scratchDir: scratch, allowHostFallback: true })] as const)
  assert.equal(missing, 'bwrap unavailable')
  assert.deepEqual(refused, {
    ok: false, exitCode: 126, sandboxKind: 'host-hash-tripwire', stdout: '', stderr: 'bwrap unavailable and allowHostFallback is false',
    membrane: { ok: false, violations: [{ code: 'SELF_GUARD_TAMPER', path: '.', detail: 'kernel sandbox unavailable' }] },
  })
  assert.deepEqual(ran, {
    ok: false, exitCode: 3, sandboxKind: 'host-hash-tripwire', stdout: `${scratch}|host-hash-tripwire|${wt}\n`,
    stderr: 'familiar: UNFENCED: bwrap unavailable; the command ran on the host and only the hash check guarded the oracles\noops\n',
    membrane: { ok: true, violations: [], acceptedNewTests: [] },
  })
})

test('noFenceReason on darwin names the failed probe or the missing install', () => {
  const root = fileURLToPath(new URL('..', import.meta.url))
  const installed = existsSync(join(root, 'node_modules/@anthropic-ai/sandbox-runtime/dist/cli.js'))
  assert.equal(withHost({ platform: 'darwin' }, noFenceReason), installed ? 'srt probe failed' : `srt not installed (run npm ci in ${root})`)
})

test('an empty command is refused; settings drop unsafe oracle paths and refuse glob roots', () => {
  assert.throws(() => execInMembrane('/tmp', snapshotOracles(tmp()), [], { scratchDir: '/tmp' }), { message: 'command is required' })
  const settings = buildSrtSettings({ worktreeDir: '/w', scratchDir: '/s', roOracleRelPaths: ['../x', 'a\\b.ts'] })
  assert.deepEqual(settings, {
    network: { allowedDomains: [], deniedDomains: ['*'], strictAllowlist: true },
    filesystem: {
      denyRead: [], allowWrite: ['/w', '/s'],
      denyWrite: [...['test', 'tests', 'evals', '.agents/hooks', '.github/workflows', '.familiar', '.siso', '.git', 'a/b.ts'].map((p) => `/w/${p}`),
        '/tmp/claude', '/private/tmp/claude'],
    },
  })
  for (const bad of ['/w*', '/w?', '/w[', '/w]']) {
    assert.throws(() => buildSrtSettings({ worktreeDir: bad, scratchDir: '/s', roOracleRelPaths: [] }), { message: 'Unsafe glob in srt write root' })
    assert.throws(() => buildSrtSettings({ worktreeDir: '/w', scratchDir: bad, roOracleRelPaths: [] }), { message: 'Unsafe glob in srt write root' })
  }
})
