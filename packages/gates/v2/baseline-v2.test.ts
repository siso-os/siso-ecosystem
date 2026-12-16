// The v2 rules on a brownfield repo, through the real CLI: --init-baseline holds today's v2 error counts (gate
// `v2/<family>`, per file and rule) beside v1's; a later run with --baseline passes while no count grows and fails the
// moment a file gains one, and the held debt still caps the tier. Without --baseline every v2 error stays hard.
//   TZ=UTC node --test packages/gates/v2/baseline-v2.test.ts
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

const cli = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'packages/gates/bin/siso-gates.ts')
const TODAY = '2026-12-11'

function repo(): string {
  const root = mkdtempSync(join(tmpdir(), 'gates-v2-baseline-'))
  const git = (...args: string[]) => spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' })
  git('init', '-q')
  writeFileSync(join(root, 'legacy.ts'), 'export function parse(v: any): number { return Number(v); }\n')
  git('add', '-A')
  git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'legacy')
  return root
}
const run = (root: string, ...args: string[]) =>
  spawnSync(process.execPath, [cli, 'check', '--repo', root, '--today', TODAY, ...args], { encoding: 'utf8', env: { ...process.env, TZ: 'UTC' } })

test('v2 debt is baselined: held counts pass, a grown count fails, and the tier still names the debt', (t) => {
  const root = repo()
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const base = join(root, 'gates-baseline.json')

  const noBase = run(root)
  assert.equal(noBase.status, 1, 'without a baseline the legacy any is a hard v2 error\n' + noBase.stdout)

  const init = run(root, '--baseline', base, '--init-baseline')
  assert.equal(init.status, 0, init.stdout + init.stderr)
  const held = JSON.parse(readFileSync(base, 'utf8')) as { gates: Record<string, Record<string, Record<string, number>>> }
  assert.equal(held.gates['v2/types']?.['legacy.ts']?.['types/explicit-any'], 1, JSON.stringify(held.gates))

  const same = run(root, '--baseline', base)
  assert.equal(same.status, 0, 'no count grew\n' + same.stdout + same.stderr)
  assert.match(same.stdout, /PASS v2: 0 error\(s\), 1 baselined/)
  assert.match(noBase.stdout, /^legacy\.ts:1 +error +types\/explicit-any/m)
  assert.doesNotMatch(same.stdout, /legacy\.ts:1/, 'held debt is counted, not listed')
  assert.doesNotMatch(same.stdout, /Trust Tier T3/, 'baselined debt never reads as every gate clean')

  writeFileSync(join(root, 'legacy.ts'),
    'export function parse(v: any): number { return Number(v); }\nexport function twice(w: any): number { return 2 * Number(w); }\n')
  const grown = run(root, '--baseline', base)
  assert.equal(grown.status, 1, 'a second any in the same file grows the count\n' + grown.stdout)
  // As in v1, a grown (gate, file, rule) group reports every finding in it: the ratchet cannot know which one is new.
  assert.match(grown.stdout, /FAIL v2: 2 error\(s\), 0 warning\(s\)/)

  const shrinkRefused = run(root, '--baseline', base, '--write-baseline')
  assert.equal(shrinkRefused.status, 1, 'a shrink-only write refuses a grown count')
  assert.match(shrinkRefused.stderr, /baseline would grow: v2\/types legacy\.ts types\/explicit-any: 1 -> 2/)

  // --init-baseline (never --write-baseline) is how a repo takes on new debt on purpose: it holds today's counts again.
  const reinit = run(root, '--baseline', base, '--init-baseline')
  assert.equal(reinit.status, 0, reinit.stdout + reinit.stderr)
  const regrown = JSON.parse(readFileSync(base, 'utf8')) as { gates: Record<string, Record<string, Record<string, number>>> }
  assert.equal(regrown.gates['v2/types']?.['legacy.ts']?.['types/explicit-any'], 2, JSON.stringify(regrown.gates))
  assert.match(run(root, '--baseline', base).stdout, /PASS v2: 0 error\(s\), 2 baselined/)
})
