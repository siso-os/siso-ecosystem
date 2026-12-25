// The CI-stall hook installer and command line, output by output.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { REFRESH_HOOK_CMD, STALL_BASH_IF, STALL_HOOK_CMD, STALL_HOOK_MATCHER, STALL_WATCH_MATCHER, syncStallHooks } from '../src/ci-stall-hooks.ts'
import { main, META } from '../bin/siso-ci-stall-guard.ts'
import { capture, timeless, tmp } from './rest-capture.ts'

const advisory = (reason: string, hint: string) =>
  `[SISO CI-STALL GUARD] ${reason}. Don't sit idle. Never merge on red; if main is red, fix main first. Green means GitHub's required checks passed on ` +
  `the exact head. Verify locally meanwhile (${hint}); see ~/.siso/SUPERCHARGED.md.`

const stall = { type: 'command', command: STALL_HOOK_CMD, timeout: 5 }
const refresh = { hooks: [{ type: 'command', command: REFRESH_HOOK_CMD, timeout: 5 }] }
const claudeWant = [
  { matcher: STALL_WATCH_MATCHER, hooks: [stall] },
  { matcher: '^Bash$', hooks: [{ ...stall, if: STALL_BASH_IF }] },
]
const config = (home: string, rel: string, doc: unknown = {}) => {
  mkdirSync(join(home, rel, '..'), { recursive: true })
  writeFileSync(join(home, rel), JSON.stringify(doc))
  return join(home, rel)
}

test('the installer finds every seat config and writes exactly the wanted hooks', () => {
  const home = tmp()
  const all = [
    '.claude-siso/settings.json', '.claude/settings.json', '.codex/hooks.json', '.config/claude-a/settings.json', '.config/codex-b/hooks.json',
  ].map((rel) => config(home, rel))
  config(home, '.config/other/settings.json')
  mkdirSync(join(home, '.config/claude-empty'))
  mkdirSync(join(home, '.config/codex-empty'))
  const dry = syncStallHooks({ homeDir: home, mode: 'dry-run' })
  assert.deepEqual(timeless(dry), {
    schema: 'siso.cast-abi/1', ok: true, exitCode: 0, scriptId: 'siso-ci-stall-guard', mode: 'dry-run',
    counts: { total: 5, changed: 5, unchanged: 0, refused: 0, skipped: 0 },
    actions: all.map((path) => ({ path, kind: 'update', applied: false })), tokens: 0, costUsd: 0,
  })
  assert.equal(readFileSync(all[1] ?? '', 'utf8'), '{}')
  const check = syncStallHooks({ homeDir: home, targets: [], mode: 'check' })
  assert.deepEqual([check.ok, check.exitCode, check.counts.changed, check.actions[0]?.applied], [false, 1, 5, false])
  assert.equal(readFileSync(all[1] ?? '', 'utf8'), '{}')
  const applied = syncStallHooks({ homeDir: home, mode: 'apply' })
  assert.deepEqual([applied.ok, applied.actions[0]], [true, { path: all[0], kind: 'update', applied: true }])
  const text = (v: unknown) => `${JSON.stringify(v, null, 2)}\n`
  assert.equal(readFileSync(all[1] ?? '', 'utf8'), text({ hooks: { SessionStart: [refresh], PreToolUse: claudeWant } }))
  const codexDoc = text({ hooks: { SessionStart: [refresh], PreToolUse: [{ matcher: STALL_HOOK_MATCHER, hooks: [stall] }] } })
  assert.equal(readFileSync(all[2] ?? '', 'utf8'), codexDoc)
  assert.equal(readFileSync(all[4] ?? '', 'utf8'), codexDoc)
  const again = syncStallHooks({ homeDir: home, mode: 'check' })
  assert.deepEqual([again.ok, again.counts.unchanged, again.actions[0]], [true, 5, { path: all[0], kind: 'unchanged', applied: false }])
  const gone = syncStallHooks({ homeDir: home, mode: 'remove' })
  assert.deepEqual(gone.actions[0], { path: all[0], kind: 'remove', applied: true })
  assert.equal(readFileSync(all[1] ?? '', 'utf8'), text({ hooks: { SessionStart: [], PreToolUse: [] } }))
  assert.equal(syncStallHooks({ homeDir: home, mode: 'remove' }).counts.unchanged, 5)
})

test('shared and odd hook groups keep what is not ours', () => {
  const home = tmp()
  const other = { type: 'command', command: 'keep' }
  const file = config(home, 'x/settings.json', {
    model: 'm', hooks: { Stop: [1], PreToolUse: [{ matcher: 'odd' }, { matcher: 'Bash', hooks: [other, stall, null] }] },
  })
  chmodSync(file, 0o640)
  syncStallHooks({ targets: [file], mode: 'apply' })
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), {
    model: 'm', hooks: { Stop: [1], SessionStart: [refresh], PreToolUse: [{ matcher: 'odd' }, { matcher: 'Bash', hooks: [other, null] }, ...claudeWant] },
  })
  assert.equal(statSync(file).mode & 0o777, 0o640)
  const array = config(home, 'y/settings.json', { hooks: ['not an object'] })
  syncStallHooks({ targets: [array], mode: 'apply' })
  assert.deepEqual(JSON.parse(readFileSync(array, 'utf8')), { hooks: { SessionStart: [refresh], PreToolUse: claudeWant } })
  const onlyRefresh = config(home, 'z/settings.json', { hooks: { SessionStart: [refresh] } })
  assert.equal(syncStallHooks({ targets: [onlyRefresh], mode: 'remove' }).counts.changed, 1)
  const onlyStall = config(home, 'w/settings.json', { hooks: { PreToolUse: claudeWant } })
  assert.equal(syncStallHooks({ targets: [onlyStall], mode: 'remove' }).counts.changed, 1)
  assert.deepEqual(JSON.parse(readFileSync(onlyStall, 'utf8')), { hooks: { PreToolUse: [] } })
})

test('each refusal says why and writes nothing', () => {
  const home = tmp()
  const other = config(home, 'a/other.json')
  const absent = join(home, 'b/settings.json')
  const real = config(home, 'c/real.json')
  const link = join(home, 'c/settings.json')
  symlinkSync(real, link)
  const folder = join(home, 'd/hooks.json')
  mkdirSync(folder, { recursive: true })
  const broken = config(home, 'e/settings.json')
  writeFileSync(broken, '{')
  const array = config(home, 'f/settings.json', [])
  const nul = config(home, 'g/settings.json', null)
  const num = config(home, 'h/settings.json', 3)
  const rep = syncStallHooks({ targets: [other, absent, link, folder, broken, array, nul, num], mode: 'apply' })
  assert.deepEqual(rep.counts, { total: 8, changed: 0, unchanged: 0, refused: 7, skipped: 1 })
  assert.deepEqual([rep.ok, rep.exitCode], [false, 1])
  const refused = (path: string, reason: string) => ({ path, kind: 'refused', applied: false, reason })
  const parse = rep.actions[4]?.reason ?? ''
  assert.match(parse, /^invalid JSON: ./)
  assert.deepEqual(rep.actions, [
    refused(other, 'only settings.json or hooks.json allowed'),
    { path: absent, kind: 'skip-missing', applied: false, reason: 'file does not exist' },
    refused(link, 'refusing symlink or non-regular file'), refused(folder, 'refusing symlink or non-regular file'), refused(broken, parse),
    refused(array, 'root must be JSON object'), refused(nul, 'root must be JSON object'), refused(num, 'root must be JSON object'),
  ])
  assert.equal(readFileSync(other, 'utf8'), '{}')
  const relative = syncStallHooks({ targets: ['nowhere/settings.json'], mode: 'apply' })
  assert.equal(relative.actions[0]?.path, join(process.cwd(), 'nowhere/settings.json'))
})

const cli = (argv: string[]) => capture(() => main(argv))

test('CLI help, schema and argument errors', () => {
  for (const argv of [['--help'], ['-h'], ['--schema']]) assert.deepEqual([cli(argv).value, cli(argv).out], [0, `${JSON.stringify(META)}\n`])
  assert.deepEqual(JSON.parse(JSON.stringify(META)), {
    schema: 'siso.cast-abi/1', abi: 'siso.cast-abi/1', id: 'siso-ci-stall-guard', title: 'SISO Zero-Token CI-Stall Guard & Hook Installer',
    description: 'Detects offline/missing GitHub Actions runners during passive CI waits and redirects agents to local verification on the current device.',
    tier: 'T0-cantrip', tokens: 0, costUsd: 0, exitCodes: { 0: 'healthy-or-hook-ok', 1: 'stalled-or-drift', 2: 'usage-error' },
    inputs: {
      repo: { type: 'string', description: 'owner/repo to check (defaults to git origin)' },
      label: { type: 'string', description: 'Optional required runner label' },
      cwd: { type: 'path', allowAbsolute: true, description: 'Repository directory to inspect for local verifiers' },
      hook: { type: 'boolean', default: false, description: 'PreToolUse hook mode (reads JSON from stdin, always exits 0)' },
      'install-hooks': { type: 'boolean', default: false, description: 'Install SessionStart refresh + PreToolUse stall-guard hooks' },
      'check-hooks': { type: 'boolean', default: false, description: 'Verify hooks are installed (exit 1 on drift)' },
      'remove-hooks': { type: 'boolean', default: false, description: 'Remove managed stall-guard hooks cleanly' },
      apply: { type: 'boolean', default: false, description: 'Write hook changes (default dry-run)' },
      json: { type: 'boolean', default: false, description: 'Emit structured JSON report' },
    },
  })
  const bad = cli(['--bogus'])
  assert.deepEqual([bad.value, bad.err], [2, 'siso-ci-stall-guard: unknown arg --bogus\n'])
  const lost = cli(['--cwd', tmp()])
  assert.deepEqual([lost.value, lost.err, lost.out], [2, 'siso-ci-stall-guard: specify --repo owner/name or run inside a GitHub git checkout\n', ''])
})

test('CLI checks a repo and prints text or JSON', () => {
  const home = tmp()
  const cwd = tmp()
  const saved = { HOME: process.env['HOME'], PATH: process.env['PATH'] }
  const bin = tmp()
  writeFileSync(join(bin, 'gh'), `#!/bin/sh\nprintf '%s' '{"runners":[{"name":"r","status":"online","labels":[{"name":"ci"}]}]}'\n`)
  chmodSync(join(bin, 'gh'), 0o755)
  try {
    process.env['HOME'] = home
    process.env['PATH'] = `${bin}:${saved.PATH}`
    for (const argv of [['--repo', 'a/b', '--cwd', cwd], ['-R', 'a/b', `--cwd=${cwd}`], [`--repo=a/b`, '--label', 'ci']]) {
      const r = cli(argv)
      assert.deepEqual([r.value, r.out], [0, 'siso-ci-stall-guard: ok (a/b: 1/1 runners online)\n'], argv.join(' '))
    }
    for (const argv of [['--repo=a/b', '--label', 'gpu', '--cwd', cwd], ['--repo=a/b', '--label=gpu', `--cwd=${cwd}`]]) {
      const r = cli(argv)
      const reason = '0 online runners match label "gpu" for a/b'
      assert.deepEqual([r.value, r.out], [1, `${advisory(reason, 'TZ=UTC npm run verify')}\n`])
      const json = JSON.parse(cli([...argv, '--json']).out)
      assert.deepEqual([json.repo, json.label, json.reason, json.localVerifiers], ['a/b', 'gpu', reason, []])
    }
    spawnSync('git', ['init', '-q', cwd])
    spawnSync('git', ['-C', cwd, 'remote', 'add', 'origin', 'https://github.com/c/d'])
    assert.equal(cli(['--cwd', cwd]).out, 'siso-ci-stall-guard: ok (c/d: 1/1 runners online)\n')
  } finally { Object.assign(process.env, saved) }
})

test('CLI installs, checks and removes hooks', () => {
  const home = tmp()
  const file = config(home, '.claude/settings.json')
  const rows = (kind: string, mode: string, counts: string) => `${kind.padEnd(13)} ${file}\nhooks (${mode}): ${counts}\n`
  const changed = 'changed=1 unchanged=0 refused=0 skipped=0'
  for (const argv of [['--install-hooks', '--home', home], ['--install-hooks', `--home=${home}`, '--apply', '--dry-run']]) {
    const r = cli(argv)
    assert.deepEqual([r.value, r.out], [0, rows('update', 'dry-run', changed)])
  }
  assert.equal(readFileSync(file, 'utf8'), '{}')
  assert.deepEqual([cli(['--check-hooks', '--apply', '--home', home]).value, readFileSync(file, 'utf8')], [1, '{}'])
  assert.equal(cli(['--check-hooks', '--home', home]).out, rows('update', 'check', changed))
  assert.equal(cli(['--install-hooks', '--apply', '--home', home]).out, rows('update', 'apply', changed))
  assert.equal(cli(['--check-hooks', '--home', home]).out, rows('unchanged', 'check', 'changed=0 unchanged=1 refused=0 skipped=0'))
  const json = JSON.parse(cli(['--remove-hooks', '--check-hooks', '--json', '--home', home]).out)
  assert.deepEqual([json.mode, json.counts.changed], ['remove', 1])
  const missing = join(home, 'no/settings.json')
  const other = join(home, 'other.json')
  const r = cli(['--check-hooks', '--target', missing, `--target=${other}`, '--target', ''])
  assert.deepEqual([r.value, r.out], [1, `${'skip-missing'.padEnd(13)} ${missing} (file does not exist)\n` +
    `${'refused'.padEnd(13)} ${other} (only settings.json or hooks.json allowed)\nhooks (check): changed=0 unchanged=0 refused=1 skipped=1\n`])
})

test('CLI self-test and hook mode', () => {
  const r = cli(['--self-test'])
  assert.equal(r.value, 0)
  assert.deepEqual(timeless(JSON.parse(r.out)), {
    schema: 'siso.cast-abi/1', ok: true, exitCode: 0, stalled: true, redirected: true, noopQuiet: true, hooksVerified: true, tokens: 0, costUsd: 0,
  })
  const hook = cli(['--hook']) // imported, so no stdin was read: an empty payload says nothing
  assert.deepEqual([hook.value, hook.out], [0, ''])
})
