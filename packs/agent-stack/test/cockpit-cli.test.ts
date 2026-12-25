// cyto-cockpit CLI behaviour and repo hygiene for the cockpit slice.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { ROOT } from '../src/brand.ts'
import { BOOT_BUDGET } from '../src/check.ts'
import { RENDERED_NAMES } from '../src/cockpit.ts'
import { mkTmp } from './helpers.ts'

const ROLES_TEXT = readFileSync(join(ROOT, 'examples/acme-roles.json'), 'utf8')
const BIN = join(import.meta.dirname, '../bin/cyto-cockpit.ts')
const run = (...args: string[]) => spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8' })

// ---- CLI ----
test('cli render writes the four files; exit-drill passes on them and exits 2 on a tampered file', () => {
  const out = mkTmp('cyto-cockpit-'), roles = join(ROOT, 'examples/acme-roles.json')
  const r = run('render', '--roles', roles, '--out', out)
  assert.equal(r.status, 0, r.stderr)
  assert.deepEqual(readdirSync(out).toSorted(), [...RENDERED_NAMES].toSorted())
  assert.equal(run('exit-drill', '--roles', roles, '--dir', out).status, 0)
  assert.equal(run('exit-drill', '--roles', roles).status, 0)
  writeFileSync(join(out, 't3-policy.json'), `${readFileSync(join(out, 't3-policy.json'), 'utf8')}/home/user\n`)
  const bad = run('exit-drill', '--roles', roles, '--dir', out)
  assert.equal(bad.status, 2)
  assert.match(bad.stdout, /FAIL no-agency-references/)
})
test('cli exits 1 on invalid roles and usage errors, and writes nothing', () => {
  const dir = mkTmp('cyto-cockpit-bad-'), file = join(dir, 'roles.json')
  writeFileSync(file, ROLES_TEXT.replace('"seat-o1"', '"jane@acme-trading.example"'))
  const r = run('render', '--roles', file, '--out', join(dir, 'out'))
  assert.equal(r.status, 1)
  assert.match(r.stderr, /seatId: must be an opaque id/)
  assert.throws(() => statSync(join(dir, 'out')))
  assert.equal(run().status, 1)
  assert.equal(run('render').status, 1)
  assert.equal(run('render', '--roles', file, '--nope').status, 1)
  assert.equal(run('--help').status, 0)
})

// ---- repo hygiene for this slice ----
const COCKPIT_SOURCES = ['src/cockpit.ts', 'src/exit-drill.ts', 'bin/siso-cockpit.ts', 'bin/cyto-cockpit.ts']
test('cockpit sources: strict TS, no any, no non-null assertions, zero runtime imports beyond node:', () => {
  for (const f of COCKPIT_SOURCES) {
    const text = readFileSync(join(ROOT, f), 'utf8').replace(/^\s*\/\/.*$/gm, '')
    assert.doesNotMatch(text, /:\s*any\b|\bas any\b|<any>|any\[\]/, `${f}: any`)
    assert.doesNotMatch(text, /[\w)\]]!(?:[.[(;,)\]]|$)/m, `${f}: non-null assertion`)
    assert.doesNotMatch(text, /@ts-(?:ignore|nocheck|expect-error)/, f)
    for (const m of text.matchAll(/^import .* from '([^']+)'/gm)) assert.match(m[1] ?? '', /^(?:node:|\.\.?\/)/, `${f}: ${m[1]}`)
  }
})
test('no real client name appears in any tracked file', () => {
  const found: string[] = []
  const deny = process.env['SISO_OSS_DENY_FILE'] && existsSync(process.env['SISO_OSS_DENY_FILE'])
    ? readFileSync(process.env['SISO_OSS_DENY_FILE'], 'utf8').split(/\r?\n/).map((l) => l.trim()).filter(Boolean) : [];
      const names = deny.length ? new RegExp(deny.map((d) => d.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'i') : /$^/
  const walk = (dir: string) => {
    for (const n of readdirSync(dir)) {
      if (['.git', 'out', 'node_modules'].includes(n)) continue
      const p = join(dir, n)
      if (statSync(p).isDirectory()) walk(p)
      else if (names.test(n) || names.test(readFileSync(p, 'utf8'))) found.push(p.slice(ROOT.length + 1))
    }
  }
  walk(ROOT)
  assert.deepEqual(found, [])
  assert.deepEqual(readdirSync(join(ROOT, 'clients')).toSorted(), ['acme', 'siso'])
})
test('LICENSE is MIT, boot file stays under budget, REPO-MAP lists the cockpit CLI', () => {
  const lic = readFileSync(join(ROOT, 'LICENSE'), 'utf8')
  assert.match(lic, /^MIT License\n/)
  assert.match(lic, /Permission is hereby granted, free of charge/)
  assert.ok(statSync(join(ROOT, 'AGENTS.stack.md')).size <= BOOT_BUDGET, 'AGENTS.stack.md must stay <= 2048 B')
  assert.match(readFileSync(join(ROOT, 'REPO-MAP.md'), 'utf8'), /bin\/cyto-cockpit\.ts/)
})
