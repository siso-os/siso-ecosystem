import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { CLIENTS, ROOT } from '../src/brand.ts'
import { FICTIONAL_CREATOR, SAMPLES, creatorListFile, mkTmp } from './helpers.ts'

const BIN = join(import.meta.dirname, '../bin/cyto-showcase.ts')
const EXAMPLE = join(ROOT, 'showcase/examples/acme-v3-stack.json')
const run = (...args: string[]) => spawnSync(process.execPath, [BIN, ...args],
  { encoding: 'utf8', env: { ...process.env, SISO_CREATOR_HASHES: '', CYTO_CREATOR_HASHES: '' } })
const tmp = () => mkTmp('cyto-out-')

for (const brand of CLIENTS) {
  test(`CLI renders the example brief for --brand ${brand}: valid page, fragment, every component`, () => {
    const out = tmp()
    const r = run(EXAMPLE, '--brand', brand, '--out', out, '--creator-hashes', creatorListFile())
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.stdout, /leak scan: clean, 1 creator list/)
    assert.match(r.stdout, new RegExp(`publish: show-page .+ ${brand}-v3-stack`))
    const page = readFileSync(join(out, 'index.html'), 'utf8')
    const fragment = readFileSync(join(out, 'fragment.html'), 'utf8')
    assert.match(page, /^<!doctype html>/)
    assert.equal(count(page, '<html'), 2) // the page, plus the phone srcdoc (escaped attribute, so no raw nested tag)
    assert.equal(count(page, '<body>'), 1)
    for (const tag of ['section', 'article', 'figure', 'svg', 'dl', 'ol']) {
      assert.equal(count(page, `<${tag}`), count(page, `</${tag}>`), `${brand}: unbalanced <${tag}>`)
    }
    for (const c of ['KpiStrip', 'EditorialCard', 'BeforeAfterBar', 'RankedBars', 'Sparkline', 'PhoneFrame']) {
      assert.ok(fragment.includes(`data-component="${c}"`), `${brand}: ${c}`)
    }
  })
}

function count(s: string, needle: string) {
  if (needle === '<html') return (s.match(/<html/g) ?? []).length + (s.match(/&lt;html/g) ?? []).length
  return s.split(needle).length - 1
}

test('CLI refuses a leaking brief with exit 2, writes nothing, prints no secret', () => {
  const brief = JSON.parse(readFileSync(EXAMPLE, 'utf8'))
  brief.cards[0].partner += ` token: ${SAMPLES.github}`
  const dir = tmp(), path = join(dir, 'brief.json'), out = join(dir, 'out')
  writeFileSync(path, JSON.stringify(brief))
  const r = run(path, '--brand', 'acme', '--out', out)
  assert.equal(r.status, 2)
  assert.match(r.stderr, /refused: deck "v3-stack"/)
  assert.ok(!r.stderr.includes(SAMPLES.github) && !r.stdout.includes(SAMPLES.github))
  assert.ok(!existsSync(out), 'output was written despite the refusal')
})

test('CLI refuses a real creator name from --creator-hashes with exit 2', () => {
  const brief = JSON.parse(readFileSync(EXAMPLE, 'utf8'))
  brief.title = `A night with ${FICTIONAL_CREATOR}`
  const dir = tmp(), path = join(dir, 'brief.json')
  writeFileSync(path, JSON.stringify(brief))
  const r = run(path, '--brand', 'siso', '--out', join(dir, 'out'), '--creator-hashes', creatorListFile())
  assert.equal(r.status, 2)
  assert.match(r.stderr, /creator\/creator-hash \[a real creator token\]/)
  assert.ok(!/quillmoss|vantrell/i.test(r.stderr))
})

test('CLI exits 1 on usage errors, unknown brands and missing baselines', () => {
  assert.equal(run().status, 1)
  assert.equal(run(EXAMPLE).status, 1)
  const bad = run(EXAMPLE, '--brand', 'nosuchbrand', '--out', tmp())
  assert.equal(bad.status, 1)
  assert.match(bad.stderr, /unknown brand "nosuchbrand"/)
  const brief = JSON.parse(readFileSync(EXAMPLE, 'utf8'))
  delete brief.cards[3].stat.before
  const dir = tmp(), path = join(dir, 'brief.json')
  writeFileSync(path, JSON.stringify(brief))
  const r = run(path, '--brand', 'acme', '--out', join(dir, 'out'))
  assert.equal(r.status, 1)
  assert.match(r.stderr, /refused, no baseline/)
  assert.equal(run('--help').status, 0)
})
