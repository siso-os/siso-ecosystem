// The boot file is a budget, not a promise: these fail the day it grows past 2048 bytes or drops a core skill.
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { ROOT } from '../src/brand.ts'
import { must } from '../src/must.ts'

const boot = readFileSync(join(ROOT, 'AGENTS.stack.md'), 'utf8')
const CORE = ['first-principles', '100x-roi', 'poteto-engineering', 'correct', 'showing-cool-demos', 'ui-design-bar', 'code-search', 'siso-client-birth',
  'bedrock-hub', 'siso-deep-shard-audit', 'siso-audit-worker', 'attack-premise', 'blinded-eval', 'full-send', 'unslop', 'siso-speed-audit', 'handover',
    'explain', 'output', 'siso-ui-hub', 'siso-software-hub']

test('AGENTS.stack.md is under 2048 bytes', () => {
  const bytes = statSync(join(ROOT, 'AGENTS.stack.md')).size
  assert.ok(bytes < 2048, `boot file is ${bytes} B; budget is < 2048 B. Delete, do not compress.`)
})

test('boot file lists every core skill, in order, once each', () => {
  const listed = [...boot.matchAll(/^\d+\. `([a-z0-9-]+)`/gm)].map((m) => m[1])
  assert.deepEqual(listed, CORE)
})

test('boot file states the bedrock vs agent-stack seam rule', () => {
  assert.match(boot, /bedrock = the search for perfect software/)
  assert.match(boot, /agent-stack = judgment/)
  assert.match(boot, /prose here only until it can be a check/)
})

test('boot file links a vault that exists', () => {
  const link = boot.match(/\[vault\/README\.md\]\(([^)]+)\)/)
  assert.ok(link, 'vault link missing')
  assert.ok(existsSync(join(ROOT, must(link[1]))), `vault link ${link[1]} does not resolve`)
})

test('design-bar.md stays at or under 50 lines', () => {
  const lines = readFileSync(join(ROOT, 'showcase/design-bar.md'), 'utf8').trimEnd().split('\n').length
  assert.ok(lines <= 50, `design-bar.md is ${lines} lines`)
})

test('the example brief claims only what the repo measures', () => {
  const brief = JSON.parse(readFileSync(join(ROOT, 'showcase/examples/acme-v3-stack.json'), 'utf8'))
  const card = (badge: string) => brief.cards.find((c: { badge: string }) => c.badge === badge)
  assert.equal(card('Boot file').stat.after, statSync(join(ROOT, 'AGENTS.stack.md')).size, 'boot card "after" is stale')
  const bar = readFileSync(join(ROOT, 'showcase/design-bar.md'), 'utf8')
  assert.equal(card('Design bar').stat.after, bar.trimEnd().split('\n').length, 'design-bar card "after" is stale')
  // A rule is a "- " bullet; it is machine-checked when it, or its "## ... [check]" heading, carries the tag.
  let headingChecked = false, checked = 0
  for (const line of bar.split('\n')) {
    if (line.startsWith('## ')) headingChecked = line.includes('[check')
    else if (line.startsWith('- ') && (headingChecked || line.includes('[check'))) checked++
  }
  const words = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen',
    'sixteen']
  assert.match(card('Design bar').agents.toLowerCase(), new RegExp(`^${words[checked]} of its rule lines`))
})
