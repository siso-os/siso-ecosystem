// Pins field-manual discovery, rendering and the write/refresh pair against a home folder built here.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, utimesSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { arch, cpus, platform, totalmem } from 'node:os'
import { join, resolve } from 'node:path'
import {
  DEFAULT_MANUAL_REL, discoverMachineCapabilities, isExecutableFile, listSubdirs, refreshFieldManualIfStale, renderFieldManual,
  writeFieldManual,
} from '../src/field-manual.ts'
import { discoverEcosystem } from '../src/field-manual-scan.ts'
import { ROOT } from '../src/brand.ts'
import { assertGolden } from './golden.ts'
import { PIN, TOOLS, dir, exe, fullHome, json, mkDir, put } from './field-manual-home.ts'
import { must } from '../src/must.ts'

test('isExecutableFile and listSubdirs', () => {
  const d = mkDir()
  exe(join(d, 'run'))
  put(join(d, 'plain'))
  dir(join(d, 'b'))
  dir(join(d, 'a'))
  dir(join(d, '.c'))
  assert.equal(isExecutableFile(join(d, 'run')), true)
  assert.equal(isExecutableFile(join(d, 'plain')), false)
  assert.equal(isExecutableFile(join(d, 'a')), false)
  assert.equal(isExecutableFile(join(d, 'gone')), false)
  assert.deepEqual(listSubdirs(d), ['a', 'b'])
  assert.deepEqual(listSubdirs(join(d, 'gone')), [])
})

test('machine discovery reads tools, pins, VMs, CLIs and disk from the home and environment given', () => {
  const h = fullHome()
  const m = discoverMachineCapabilities(h.home, h.env)
  assert.equal(m.os, platform())
  assert.equal(m.arch, arch())
  assert.equal(m.cpuCores, cpus().length)
  assert.equal(m.ramGiB, Math.round(totalmem() / 1024 ** 3))
  assert.equal(m.nodeVersion, process.version)
  assert.equal(typeof m.diskFreeGiB, 'number')
  assert.equal(m.diskFreeGiB, Math.round(must(m.diskFreeGiB, 'm.diskFreeGiB') * 10) / 10)
  assert.ok(must(m.diskFreeGiB, 'm.diskFreeGiB') < 1_000_000)
  assert.equal(m.diskLow, must(m.diskFreeGiB, 'm.diskFreeGiB') < 40)
  assert.equal(m.pgBin, h.pg)
  assert.deepEqual(m.tools, TOOLS)
  assert.deepEqual(m.missingTools, [])
  assert.deepEqual(m.kitPins, ['abcdef0', PIN])
  assert.deepEqual(m.agentKitReleases, [1, 2, 3, 4, 5, 6, 7].map((i) => String(i).repeat(16)))
  assert.deepEqual(m.limaVms, ['vm-a', 'vm-b'])
  assert.deepEqual(m.localSisoBins, ['app-ci-keep', 'ci-run', 'factory', 'quiet-pass', 'siso-link', 'siso-z', 'tf', 'wg'])
})

test('SISO_KIT_STORE is trimmed, ~/.local/bin is searched, and a non-executable or missing pg_ctl is passed over', () => {
  const home = mkDir()
  const store = mkDir()
  dir(join(store, 'fedcba9'))
  exe(join(home, '.local/bin/colima'))
  const first = join(home, 'first'), second = join(home, 'second')
  put(join(first, 'pg_ctl'))
  exe(join(second, 'pg_ctl'))
  const m = discoverMachineCapabilities(home, { SISO_KIT_STORE: ` ${store} `, PG_BIN: first, PATH: `${first}:${second}` })
  assert.deepEqual(m.kitPins, ['fedcba9'])
  assert.ok(m.tools.includes('colima'))
  assert.equal(m.pgBin, second)
  assert.deepEqual([...m.tools, ...m.missingTools].toSorted(), TOOLS.toSorted())
  assert.deepEqual(m.localSisoBins, [])
  const blank = discoverMachineCapabilities(mkDir(), { SISO_KIT_STORE: '  ' })
  assert.deepEqual(blank.kitPins, [])
})

test('ecosystem discovery reads the stack, Bedrock, SISO OS and local CI commands', () => {
  const h = fullHome()
  const extra = mkDir()
  json(join(extra, 'package.json'), { scripts: { typecheck: 't' } })
  const e = discoverEcosystem(`${h.home}/`, h.projects, h.stack, [extra, extra, join(h.home, 'gone'), join(h.projects, 'b-test-only')])
  assert.deepEqual(e.agentStack, { path: '~/stack', version: '9.8.7', bins: ['siso-able', 'siso-zed'], skills: ['alpha', 'beta'], spellCount: 3 })
  assert.deepEqual(e.bedrock, { path: '~/Projects/siso-ecosystem', version: '4.5.6', scripts: ['check', 'ctx', 'gates', 'next', 'ship', 'test', 'verify'] })
  assert.equal(e.sisoOs?.path, '~/Projects/siso-os')
  assert.equal(e.sisoOs?.hasCiRun, true)
  assert.equal(e.sisoOs?.hasWarmCiCtl, true)
  assert.deepEqual(e.sisoOs?.capabilities.map((c) => c.id), [...Array.from({ length: 15 }, (_, i) => `cap-${i + 10}`), 'zed'])
  assert.deepEqual(e.sisoOs?.capabilities.at(-1), { id: 'zed', owner: 'z-owner' })
  const repos = e.localCiRepos
  assert.deepEqual(repos[0], {
    name: 'a-all', path: '~/Projects/a-all',
    commands: [
      'node ops/ci/local-verify.ts --verify-only', 'node ops/ci/local-verify.ts', 'ops/warm-ci/c-run --mode focus', 'ops/warm-ci/c-run --mode pr',
      'node ops/ci-v3/verify-all.ts --mode pr-fast', 'bin/ci-run --changed', 'bin/ci-run --inventory', 'TZ=UTC npm run verify',
      'npm run check:fast -- <files>', 'npm run gates', 'npm run typecheck',
    ],
  })
  assert.deepEqual(repos[1], { name: 'b-test-only', path: '~/Projects/b-test-only', commands: ['npm test'] })
  assert.equal(repos.filter((r) => r.name === 'b-test-only').length, 1)
  assert.equal(repos.some((r) => ['c-empty', 'd-array', 'e-broken', '.hidden', 'gone'].includes(r.name)), false)
  assert.deepEqual(repos.at(-1), { name: resolve(extra).split('/').at(-1), path: extra, commands: ['npm run typecheck'] })
  assert.equal(repos.filter((r) => r.path === extra).length, 1)
})

test('ecosystem discovery of an empty home, and paths outside or equal to home', () => {
  const home = mkDir()
  assert.deepEqual(discoverEcosystem(home, join(home, 'Projects'), home), {
    bedrock: null, agentStack: { path: '~', version: null, bins: [], skills: [], spellCount: 0 }, sisoOs: null, localCiRepos: [],
  })
  const other = mkDir()
  json(join(other, 'package.json'), { version: 1, bin: 'x' })
  json(join(home, 'Projects/siso-ecosystem/package.json'), { version: 2, scripts: 'x' })
  dir(join(home, 'Projects/siso-os'))
  const e = discoverEcosystem(home, join(home, 'Projects'), other)
  assert.deepEqual(e.agentStack, { path: other, version: null, bins: [], skills: [], spellCount: 0 })
  assert.deepEqual(e.bedrock, { path: '~/Projects/siso-ecosystem', version: null, scripts: [] })
  assert.deepEqual(e.sisoOs, { path: '~/Projects/siso-os', capabilities: [], hasCiRun: false, hasWarmCiCtl: false })
  json(join(home, 'Projects/siso-os/capabilities.json'), { capabilities: 'x' })
  assert.deepEqual(discoverEcosystem(home).sisoOs?.capabilities, [])
  assert.equal(discoverEcosystem(home).agentStack.path, ROOT.startsWith(`${home}/`) ? `~/${ROOT.slice(home.length + 1)}` : ROOT)
})

/** The manual with this host's own facts replaced, so it compares byte for byte on any machine. */
const portable = (markdown: string, home: string) => markdown.replaceAll(home, '<HOME>')
  .replace(/^- \*\*Host:\*\*.*$/m, '- <host line>')
  .replace(/^- \*\*Free disk:\*\*.*$/m, '- <disk line>')

test('the full manual is exact, and its host and disk lines carry this machine\'s values', () => {
  const h = fullHome()
  const r = renderFieldManual({ homeDir: h.home, projectsDir: h.projects, stackRoot: h.stack, env: h.env, includeTimestamp: false })
  const m = r.machine
  const lines = r.markdown.split('\n')
  assert.ok(lines.includes(`- **Host:** \`${m.os}/${m.arch}\` · ${m.cpuCores} CPU cores · ${m.ramGiB} GiB RAM · Node \`${m.nodeVersion}\``))
  const warn = m.diskLow ? ' — **WARNING: below 40 GiB floor (local CI workers may refuse jobs with `disk-full`)**' : ' (healthy >= 40 GiB)'
  assert.ok(lines.includes(`- **Free disk:** ${m.diskFreeGiB} GiB${warn}`))
  assert.equal(r.bytes, Buffer.byteLength(r.markdown, 'utf8'))
  assert.equal(r.sha256, createHash('sha256').update(r.markdown, 'utf8').digest('hex'))
  assertGolden('manual-full.md', portable(r.markdown, h.home))
})

test('the manual of an empty home drops every optional section', () => {
  const home = mkDir()
  const stack = mkDir()
  const r = renderFieldManual({ homeDir: home, stackRoot: stack, env: { PATH: '' }, includeTimestamp: false })
  const m = r.machine
  const text = portable(r.markdown, home).replaceAll(stack, '<STACK>')
    .replace(/^- \*\*PostgreSQL 16\+.*$/m, '- <pg line>')
    .replace(/^- \*\*Detected tools:\*\*.*\n(- \*\*Not on PATH:\*\*.*\n)?/m, '- <tool lines>\n')
    .replaceAll(m.pgBin ? `PG_BIN=${m.pgBin} ` : '\u0000', '')
  assertGolden('manual-empty.md', text)
  const list = (xs: readonly string[]) => xs.map((t) => `\`${t}\``).join(', ')
  assert.ok(r.markdown.includes(`- **Detected tools:** ${m.tools.length ? list(m.tools) : 'none'}\n`))
  assert.equal(r.markdown.includes(`- **Not on PATH:** ${list(m.missingTools)}\n`), m.missingTools.length > 0)
  assert.ok(r.markdown.includes(m.pgBin ? `- **PostgreSQL 16+ (\`PG_BIN\`):** \`${m.pgBin}\` (export \`PG_BIN=${m.pgBin}\` for local DB tests)`
    : '- **PostgreSQL 16+ (`PG_BIN`):** not detected in standard paths — check Homebrew or Linux VM'))
})

test('the manual is stamped with the time unless told not to', () => {
  const r = renderFieldManual({ homeDir: mkDir(), stackRoot: mkDir() })
  assert.match(r.markdown, /^> Auto-generated on-demand reference \(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ\) · /m)
})

test('writeFieldManual writes the render to the default path, or only plans it', () => {
  const home = mkDir()
  const target = join(home, DEFAULT_MANUAL_REL)
  assert.equal(DEFAULT_MANUAL_REL, '.siso/SUPERCHARGED.md')
  const plan = writeFieldManual({ homeDir: home, dryRun: true, includeTimestamp: false })
  assert.equal(plan.outPath, target)
  assert.equal(plan.dryRun, true)
  assert.equal(plan.written, false)
  assert.equal(existsSync(target), false)
  const done = writeFieldManual({ homeDir: home, includeTimestamp: false })
  const { markdown, machine, ecosystem, wallMs, ...rest } = done
  assert.deepEqual(rest, {
    schema: 'siso.cast-abi/1', ok: true, exitCode: 0, scriptId: 'siso-field-manual', outPath: target, bytes: Buffer.byteLength(markdown),
    sha256: createHash('sha256').update(markdown).digest('hex'), written: true, dryRun: false, tokens: 0, costUsd: 0,
  })
  assert.equal(readFileSync(target, 'utf8'), markdown)
  assert.equal(typeof machine.os, 'string')
  assert.equal(ecosystem.sisoOs, null)
  assert.ok(wallMs >= 0)
})

test('refreshFieldManualIfStale keeps a fresh manual and regenerates a missing or old one', () => {
  const home = mkDir()
  const target = join(home, DEFAULT_MANUAL_REL)
  const planned = refreshFieldManualIfStale({ homeDir: home, maxAgeSeconds: 60, dryRun: true })
  assert.equal(planned.refreshed, false)
  assert.equal(planned.result?.dryRun, true)
  const first = refreshFieldManualIfStale({ homeDir: home, maxAgeSeconds: 60 })
  assert.deepEqual([first.refreshed, first.ageSeconds, first.outPath, first.result?.written], [true, null, target, true])

  put(target, 'old')
  const past = new Date(Date.now() - 500_000)
  utimesSync(target, past, past)
  const fresh = refreshFieldManualIfStale({ homeDir: home, maxAgeSeconds: 1_000_000 })
  assert.deepEqual([fresh.refreshed, fresh.outPath, fresh.result], [false, target, null])
  assert.ok(must(fresh.ageSeconds, 'fresh.ageSeconds') >= 500 && must(fresh.ageSeconds, 'fresh.ageSeconds') < 500_000, String(fresh.ageSeconds))
  assert.equal(fresh.ageSeconds, Math.round(must(fresh.ageSeconds, 'fresh.ageSeconds') * 10) / 10)
  assert.equal(readFileSync(target, 'utf8'), 'old')
  const stale = refreshFieldManualIfStale({ homeDir: home, maxAgeSeconds: 100 })
  assert.equal(stale.refreshed, true)
  assert.notEqual(readFileSync(target, 'utf8'), 'old')

  const future = new Date(Date.now() + 9_000_000)
  utimesSync(target, future, future)
  assert.equal(refreshFieldManualIfStale({ homeDir: home, maxAgeSeconds: 1 }).ageSeconds, 0)
  assert.equal(refreshFieldManualIfStale({ homeDir: home, maxAgeSeconds: 0 }).refreshed, true)
})

test('discovery falls back to the test script when warm CI has no executable launcher', () => {
  const home = mkDir()
  const repo = join(home, 'Projects/app')
  json(join(repo, 'package.json'), { scripts: { test: 'node --test' } })
  put(join(repo, 'ops/warm-ci/disabled'))
  exe(join(repo, 'ops/warm-ci/notes.sh'))
  assert.deepEqual(discoverEcosystem(home).localCiRepos, [{ name: 'app', path: '~/Projects/app', commands: ['npm test'] }])
})

test('a truncated manual cannot replace the last good copy even if it clears the byte minimum', async () => {
  const homeDir = mkDir()
  const outPath = join(homeDir, DEFAULT_MANUAL_REL)
  put(outPath, 'previous')
  // Inject the render result only. The writer and its atomic validation still run on disk.
  const writer = new URL('../src/field-manual.ts', import.meta.url)
  writer.search = 'short-render'
  const moduleText = 'export const renderFieldManual = () => ({ markdown: ("x".repeat(40) + "\\n").repeat(19) })'
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (context.parentURL === writer.href && specifier === './field-manual-render.ts') {
        return { shortCircuit: true, url: `data:text/javascript,${encodeURIComponent(moduleText)}` }
      }
      return next(specifier, context)
    },
  })
  try {
    const manual: { writeFieldManual: typeof writeFieldManual } = await import(writer.href)
    const result = manual.writeFieldManual({ homeDir })
    assert.equal(result.ok, false)
    assert.equal(result.written, false)
    assert.equal(readFileSync(outPath, 'utf8'), 'previous')
  } finally { hooks.deregister() }
})
