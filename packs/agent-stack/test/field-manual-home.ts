// A home folder with every optional thing the field-manual scanner looks for, removed after the file that built it.
import { after } from 'node:test'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

const made: string[] = []
after(() => { for (const d of made) rmSync(d, { recursive: true, force: true }) })
export const mkDir = () => { const d = mkdtempSync(join(tmpdir(), 'siso-fm-c-')); made.push(d); return d }
export const put = (file: string, text = '', mode = 0o644) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text); chmodSync(
  file, mode) }
export const exe = (file: string) => put(file, '#!/bin/sh\nexit 0\n', 0o755)
export const dir = (path: string) => mkdirSync(path, { recursive: true })
export const json = (file: string, value: unknown) => put(file, JSON.stringify(value))

export const TOOLS = ['git', 'gh', 'node', 'python3', 'ast-grep', 'caddy', 'ffmpeg', 'limactl', 'docker', 'colima']
export const PIN = 'abcdef0123456789abcdef0123456789abcdef01'

/** A home with every optional thing the scanner looks for. */
export function fullHome() {
  const home = mkDir()
  const projects = join(home, 'Projects')
  const stack = join(home, 'stack')
  json(join(stack, 'package.json'), { version: '9.8.7', bin: { 'siso-zed': 'z', 'siso-able': 'a', 'cyto-x': 'x' } })
  for (const s of ['skills/beta', 'skills/alpha', 'skills/.hidden', 'spells/one', 'spells/two', 'spells/three']) dir(join(stack, s))
  put(join(stack, 'skills/file.md'))

  json(join(projects, 'siso-ecosystem/package.json'), {
    version: '4.5.6', scripts: { verify: 'v', check: 'c', gates: 'g', ctx: 'x', next: 'n', ship: 's', test: 't', build: 'b', 'x-verify': 'no' },
  })
  const os = join(projects, 'siso-os')
  exe(join(os, 'bin/ci-run'))
  put(join(os, 'bin/siso-warm-ci-ctl'))
  const capabilities: Record<string, unknown> = { zed: { owner: ' z-owner ' }, 'no-owner': {}, blank: { owner: '  ' }, num: { owner: 3 }, none: null,
    text: 'x' }
  for (let i = 10; i < 25; i++) capabilities[`cap-${i}`] = { owner: `own-${i}` }
  json(join(os, 'capabilities.json'), { capabilities })

  const all = join(projects, 'a-all')
  put(join(all, 'ops/ci/local-verify.ts'))
  dir(join(all, 'ops/warm-ci/a-dir'))
  exe(join(all, 'ops/warm-ci/a.sh'))
  put(join(all, 'ops/warm-ci/b-plain'))
  exe(join(all, 'ops/warm-ci/d-later'))
  exe(join(all, 'ops/warm-ci/c-run'))
  put(join(all, 'ops/ci-v3/verify-all.ts'))
  put(join(all, 'bin/ci-run'))
  json(join(all, 'package.json'), { scripts: { verify: 'v', 'check:fast': 'f', gates: 'g', typecheck: 't', test: 'n' } })
  json(join(projects, 'b-test-only/package.json'), { scripts: { test: 'n' } })
  json(join(projects, 'c-empty/package.json'), { scripts: { verify: 1, 'check:fast': 1, gates: 1, typecheck: 1, test: 1 } })
  json(join(projects, 'd-array/package.json'), [1])
  put(join(projects, 'e-broken/package.json'), '{')
  json(join(projects, '.hidden/package.json'), { scripts: { test: 'n' } })
  for (let i = 0; i < 15; i++) json(join(projects, `m-${String(i).padStart(2, '0')}/package.json`), { scripts: { gates: 'g' } })

  const tools = join(home, 'tools')
  for (const t of TOOLS) exe(join(tools, t))
  const pg = join(home, 'pg')
  exe(join(pg, 'pg_ctl'))
  const kit = join(home, '.cache/siso-kit')
  for (const n of [PIN, 'abcdef0', 'abcdef', `${PIN}a`, 'zzzzzzzz', 'x1234567', '1234567x']) dir(join(kit, n))
  for (let i = 1; i <= 7; i++) dir(join(home, '.local/share/siso/agent-kit/releases', String(i).repeat(16)))
  dir(join(home, '.local/share/siso/agent-kit/releases/latest'))
  put(join(home, '.lima/vm-b/lima.yaml'))
  put(join(home, '.lima/vm-a/lima.yaml'))
  dir(join(home, '.lima/not-a-vm'))
  const bin = join(home, '.local/bin')
  for (const n of ['siso-z', 'quiet-pass', 'factory', 'tf', 'wg', 'ci-run', 'app-ci-keep', 'quiet-pass2', 'xsiso-a', 'tfx', 'other']) exe(join(bin, n))
  put(join(bin, 'siso-not-exec'))
  dir(join(bin, 'siso-dir'))
  symlinkSync(join(bin, 'other'), join(bin, 'siso-link'))
  return { home, projects, stack, tools, pg, env: { NODE_COMPILE_CACHE: process.env['NODE_COMPILE_CACHE'], PATH: `:${tools}`, PG_BIN: `  ${pg}  ` } }
}
