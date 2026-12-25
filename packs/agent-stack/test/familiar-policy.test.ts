import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  assertCrossVendor,
  defaultFamiliarPolicy,
  isFrozenPath,
  loadFamiliarPolicy,
  renderFamiliarWorkflow,
  validateFamiliarPolicy,
  vendorFamily,
} from '../src/familiar.ts'
import { mkTmp } from './helpers.ts'

export function initTempGitRepo(): string {
  const dir = mkTmp('siso-familiar-repo-')
  const git = (args: string[]) => {
    const r = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8' })
    assert.equal(r.status, 0, `git ${args.join(' ')} failed: ${r.stderr}`)
  }
  git(['init', '-b', 'main'])
  git(['config', 'user.email', 'test@example.invalid'])
  git(['config', 'user.name', 'Test User'])
  mkdirSync(join(dir, 'src'), { recursive: true })
  mkdirSync(join(dir, 'test'), { recursive: true })
  mkdirSync(join(dir, '.agents/hooks'), { recursive: true })
  writeFileSync(join(dir, 'src/app.ts'), 'export const add = (a: number, b: number) => a + b\n')
  writeFileSync(join(dir, 'test/app.test.ts'), 'export const ok = true\n')
  writeFileSync(join(dir, '.agents/hooks/command-guard.ts'), 'export const guard = true\n')
  writeFileSync(join(dir, 'README.md'), '# Demo repo\n\nClean technical summary.\n')
  writeFileSync(join(dir, 'AGENTS.md'), `# Agents\n\n${'Rule line.\n'.repeat(20)}`)
  git(['add', '.'])
  git(['commit', '-m', 'chore: init'])
  return dir
}

test('vendorFamily folds router prefixes and aliases (antigravity->google, openrouter/anthropic->anthropic)', () => {
  assert.equal(vendorFamily('antigravity'), 'google')
  assert.equal(vendorFamily('vertex/gemini-4-neon'), 'google')
  assert.equal(vendorFamily('openrouter/anthropic'), 'anthropic')
  assert.equal(vendorFamily('bedrock/claude-opus-5-5'), 'anthropic')
  assert.equal(vendorFamily('azure/openai-gpt-6'), 'openai')
  assert.equal(assertCrossVendor('antigravity', 'gemini').ok, false)
  assert.equal(assertCrossVendor('openrouter/anthropic', 'claude').ok, false)
  assert.equal(assertCrossVendor('codex', 'gpt-6.3-astra').ok, false)
  assert.equal(assertCrossVendor('openai', 'anthropic').ok, true)
  assert.equal(assertCrossVendor('antigravity', 'claude').ok, true)
})

test('policy validator refuses same-vendor, model-vendor spoofing, same instanceId, tithe >10%, low reserve, and symlink policy', () => {
  const base = defaultFamiliarPolicy()
  assert.equal(validateFamiliarPolicy(base).ok, true)

  const sameVendor = { ...base, lanes: { ...base.lanes, judge: { instanceId: 'codex2', model: 'gpt-6.3-astra', vendor: 'chatgpt' } } }
  assert.match(validateFamiliarPolicy(sameVendor).errors.join('\n'), /SAME_VENDOR_JUDGE/)

  const spoofedModel = { ...base, lanes: { ...base.lanes, judge: { instanceId: 'j1', model: 'gpt-6.3-astra', vendor: 'anthropic' } } }
  assert.match(validateFamiliarPolicy(spoofedModel).errors.join('\n'), /VENDOR_MISMATCH/)

  const sameInstance = { ...base, lanes: { ...base.lanes, judge: { instanceId: 'codex', model: 'claude-sonnet-5-5', vendor: 'anthropic' } } }
  assert.match(validateFamiliarPolicy(sameInstance).errors.join('\n'), /SAME_INSTANCE_JUDGE/)

  const overTithe = { ...base, tithe: { ...base.tithe, maxSharePct: 11 } }
  assert.match(validateFamiliarPolicy(overTithe).errors.join('\n'), /maxSharePct/)

  const lowReserve = { ...base, lanes: { ...base.lanes, author: { ...base.lanes.author, reservePercent: 2 } } }
  assert.match(validateFamiliarPolicy(lowReserve).errors.join('\n'), /reservePercent/)

  const tooMuchWip = { ...base, maxOpenPrs: 9 }
  assert.match(validateFamiliarPolicy(tooMuchWip).errors.join('\n'), /maxOpenPrs/)

  const repo = initTempGitRepo()
  mkdirSync(join(repo, '.familiar'), { recursive: true })
  symlinkSync(join(repo, 'src/app.ts'), join(repo, '.familiar/policy.json'))
  assert.equal(loadFamiliarPolicy(repo).ok, false)
  assert.match(loadFamiliarPolicy(repo).errors.join('\n'), /SYMLINK_POLICY_REFUSED/)
})

test('isFrozenPath blocks monorepo tests, package.json, familiar files, APFS casing, trailing slashes, and traversal', () => {
  for (const p of [
    '.familiar/policy.json', '.familiar/policy.json/', '.FAMILIAR/Policy.json',
    '.siso/spell-observations.jsonl', '.agents/hooks/command-guard.ts',
    'packages/foo/bar.test.ts', 'apps/web/src/x.spec.tsx', 'TEST/app.test.ts',
    'package.json', 'src/familiar-policy.ts', 'src/guard/index.ts',
    '.github/workflows/verify.yml', '../escape.ts', '/etc/passwd',
  ]) {
    assert.equal(isFrozenPath(p), true, `expected frozen: ${p}`)
  }
  assert.equal(isFrozenPath('src/app.ts'), false)
  assert.equal(isFrozenPath('vaccines/drafts/scar-12345678.json'), false)
})

test('renderFamiliarWorkflow produces valid erasable TS with async execFile, ELECTRON_RUN_AS_NODE, existing_worktree, and lock outside ask()', () => {
  const src = renderFamiliarWorkflow({
    familiarBin: '/abs/bin/siso-familiar.ts',
    spellBin: '/abs/bin/siso-spell.ts',
    defaultRepo: '/abs/repo',
    scratchBase: '/abs/scratch',
  })
  assert.doesNotMatch(src, /from\s+["']effect["']/)
  assert.doesNotMatch(src, /spawnSync/)
  assert.match(src, /ELECTRON_RUN_AS_NODE/)
  assert.match(src, /existing_worktree/)
  assert.match(src, /--idempotent-scratch/)
  assert.match(src, /--record-wake/)
  assert.ok(src.indexOf('ask("land-pr"') > src.indexOf('return { kind: "ready" as const'))

  const out = join(mkTmp('siso-wf-check-'), 'familiar.ts')
  writeFileSync(out, src)
  const check = spawnSync(process.execPath, ['--check', out], { encoding: 'utf8' })
  assert.equal(check.status, 0, check.stderr)
})
