import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  UIHUB_FINDING_CODES, isUiComponentFile, listComponentFiles, main, scanUiHubProvenance, scanUiHubSource, type UiHubFinding,
} from './ui-hub-provenance.ts'

const codes = (fs: readonly UiHubFinding[]): string[] => fs.map((f) => f.code)
const BODY = 'export function Thing() { return null }\n'

test('the gate emits exactly the three finding codes the licence fence names', () => {
  assert.deepEqual([...UIHUB_FINDING_CODES], ['UIHUB_LICENCE_BLOCKED', 'UIHUB_PROVENANCE_MISSING', 'UIHUB_UNKNOWN_ID'])
})

test('a curated, free-tier MIT id passes clean; so does a registered siso-own id', () => {
  assert.deepEqual(scanUiHubSource('Button.tsx', `// uihub: arc:button\nimport { motion } from 'motion/react'\n${BODY}`), [])
  assert.deepEqual(scanUiHubSource('Card.tsx', `'use client'\n// uihub: siso:person-card\nimport * as React from 'react'\n${BODY}`), [])
  assert.deepEqual(scanUiHubSource('Prompt.tsx', `// uihub: uselayouts:prompt-box\n// uihub: arc:tooltip\n${BODY}`), [])
})

test('UIHUB_PROVENANCE_MISSING: no header while required; not raised under --no-require', () => {
  const f = scanUiHubSource('Bare.tsx', BODY)
  assert.deepEqual(codes(f), ['UIHUB_PROVENANCE_MISSING'])
  assert.equal(f[0]?.line, 1)
  assert.deepEqual(scanUiHubSource('Bare.tsx', BODY, { requireProvenance: false }), [])
  assert.deepEqual(codes(scanUiHubSource('Bare.tsx', `/* uihub: arc:button */\n${BODY}`)), ['UIHUB_PROVENANCE_MISSING'], 'only a // line counts')
})

test('UIHUB_UNKNOWN_ID: an id outside the catalogue, a pending-library id and an empty id', () => {
  for (const id of ['arc:does-not-exist', 'easyui:ai-response', 'siso:never-registered', '']) {
    const f = scanUiHubSource('X.tsx', `// uihub: ${id}\n${BODY}`)
    assert.deepEqual(codes(f), ['UIHUB_UNKNOWN_ID'], id)
    assert.equal(f[0]?.line, 1)
  }
})

test('UIHUB_LICENCE_BLOCKED: a blocked library id, a Pro-tier id, and blocked imports', () => {
  for (const id of ['react-bits:blur-text', 'animate-ui:tabs', 'gsap:tween', 'tldraw:canvas', 'ag-grid:grid', 'kobra:hero', 'kinetics:x', 'bencho:y']) {
    assert.deepEqual(codes(scanUiHubSource('X.tsx', `// uihub: ${id}\n${BODY}`)), ['UIHUB_LICENCE_BLOCKED'], id)
  }
  assert.deepEqual(codes(scanUiHubSource('X.tsx', `// uihub: arc:pro-dashboard\n${BODY}`)), ['UIHUB_LICENCE_BLOCKED'])
  const imports = [
    "import gsap from 'gsap'", "import { Tldraw } from 'tldraw'", "import { AgGridReact } from 'ag-grid-react'", "import { FaBeer } from 'react-icons/fa'",
    "const g = await import('gsap/ScrollTrigger')", "const h = require('highcharts')", "import '@blocknote/core/style.css'",
    "import { DataGridPro } from '@mui/x-data-grid-pro'",
  ]
  for (const line of imports) {
    const f = scanUiHubSource('X.tsx', `// uihub: arc:button\n${line}\n${BODY}`)
    assert.deepEqual(codes(f), ['UIHUB_LICENCE_BLOCKED'], line)
    assert.equal(f[0]?.line, 2, line)
  }
  assert.deepEqual(scanUiHubSource('X.tsx', `// uihub: arc:button\nimport { GitHubLogoIcon } from '@radix-ui/react-icons'\n${BODY}`), [])
})

test('which files count as components', () => {
  for (const p of ['Button.tsx', 'a/b/Card.jsx', 'Nav.vue', 'Menu.svelte']) assert.equal(isUiComponentFile(p), true, p)
  for (const p of ['Button.test.tsx', 'Button.stories.tsx', 'Button.spec.jsx', 'util.ts', 'types.d.ts', 'style.css']) {
    assert.equal(isUiComponentFile(p), false, p)
  }
})

test('a tree scan: sorted findings, skipped dirs ignored, and the CLI exits 1 on findings and 0 when clean', () => {
  const d = mkdtempSync(join(tmpdir(), 'uihub-'))
  try {
    mkdirSync(join(d, 'components'), { recursive: true })
    mkdirSync(join(d, 'node_modules/pkg'), { recursive: true })
    writeFileSync(join(d, 'components/Good.tsx'), `// uihub: arc:button\n${BODY}`)
    writeFileSync(join(d, 'components/Bare.tsx'), BODY)
    writeFileSync(join(d, 'components/Bits.tsx'), `// uihub: react-bits:blur-text\n${BODY}`)
    writeFileSync(join(d, 'components/Ghost.vue'), `<script setup lang="ts">\n// uihub: arc:ghost\n</script>\n`)
    writeFileSync(join(d, 'components/Good.test.tsx'), BODY)
    writeFileSync(join(d, 'node_modules/pkg/Vendor.tsx'), BODY)
    assert.deepEqual(listComponentFiles(d), ['components/Bare.tsx', 'components/Bits.tsx', 'components/Ghost.vue', 'components/Good.tsx'])
    const f = scanUiHubProvenance(d)
    assert.deepEqual(f.map((x) => `${x.code} ${x.file}:${x.line}`), [
      'UIHUB_PROVENANCE_MISSING components/Bare.tsx:1', 'UIHUB_LICENCE_BLOCKED components/Bits.tsx:1', 'UIHUB_UNKNOWN_ID components/Ghost.vue:2',
    ])
    assert.deepEqual(scanUiHubProvenance(d), f, 'deterministic')
    const out: string[] = [], err: string[] = []
    const io = { out: (s: string) => void out.push(s), err: (s: string) => void err.push(s) }
    assert.equal(main([d], io), 1)
    assert.equal(out.length, 3)
    assert.equal(main([d, '--json'], io), 1)
    assert.match(out.at(-1) ?? '', /"schema":"siso.ui-hub-provenance\/v1","ok":false/)
    assert.equal(main(['--bogus', d], io), 2)
    assert.equal(main([], io), 2)
    rmSync(join(d, 'components/Bare.tsx')); rmSync(join(d, 'components/Bits.tsx')); rmSync(join(d, 'components/Ghost.vue'))
    assert.equal(main([d], io), 0)
    writeFileSync(join(d, 'components/Bare.tsx'), BODY)
    assert.equal(main([d, '--no-require'], io), 0)
    assert.equal(main([join(d, 'missing-dir')], io), 2)
  } finally { rmSync(d, { recursive: true, force: true }) }
})
