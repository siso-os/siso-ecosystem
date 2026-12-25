// Tests for siso-ci-stall-guard (CI-stall PreToolUse hook + hook installer) and field-manual local-verify / stale-refresh.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { detectLocalVerifiers, evaluateCiStall, isPassiveCiWait, runPreToolHook, type RunnerFetcher } from '../src/ci-stall-guard.ts'
import { REFRESH_HOOK_CMD, STALL_BASH_IF, STALL_HOOK_CMD, STALL_HOOK_MATCHER, STALL_WATCH_MATCHER, syncStallHooks } from '../src/ci-stall-hooks.ts'
import { DEFAULT_MANUAL_REL, refreshFieldManualIfStale, renderFieldManual } from '../src/field-manual.ts'
import { must } from '../src/must.ts'

const mkDir = () => mkdtempSync(join(tmpdir(), 'siso-ci-stall-test-'))

test('isPassiveCiWait matches gh watch, sleep-poll, and watch_pull_request while ignoring ordinary commands', () => {
  assert.deepEqual(isPassiveCiWait('Bash', { command: 'gh pr checks 42 --repo acme/app --watch' }), {
    matched: true, repoHint: 'acme/app', reason: 'gh-watch',
  })
  assert.deepEqual(isPassiveCiWait('Bash', { command: 'sleep 30 && gh run view 99 -R acme/app' }), {
    matched: true, repoHint: 'acme/app', reason: 'sleep-poll',
  })
  assert.deepEqual(isPassiveCiWait('mcp__t3-code__watch_pull_request', { url: 'https://github.com/acme/app/pull/7' }), {
    matched: true, repoHint: 'acme/app', reason: 'watch_pull_request',
  })
  assert.equal(isPassiveCiWait('Bash', { command: 'git status && npm test' }).matched, false)
  assert.equal(isPassiveCiWait('Read', { path: '/tmp/a.ts' }).matched, false)
})

test('evaluateCiStall flags offline runners or missing labels, caches probes, and prioritizes ops/ci/local-verify.ts', () => {
  const dir = mkDir()
  try {
    mkdirSync(join(dir, 'ops/ci'), { recursive: true })
    writeFileSync(join(dir, 'ops/ci/local-verify.ts'), '// verifier\n')
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: { verify: 'node verify.ts' } }))
    const verifiers = detectLocalVerifiers(dir)
    assert.equal(verifiers[0], 'node ops/ci/local-verify.ts --verify-only')

    let calls = 0
    const offline: RunnerFetcher = () => {
      calls++
      return { ok: true, runners: [{ name: 'r1', status: 'offline', busy: false, labels: ['self-hosted', 'ci'] }] }
    }
    const cacheDir = join(dir, 'cache')
    const first = evaluateCiStall({ repo: 'acme/app', cwd: dir, cacheDir, fetcher: offline })
    assert.equal(first.stalled, true)
    assert.equal(first.exitCode, 1)
    assert.match(first.advisory ?? '', /node ops\/ci\/local-verify\.ts --verify-only/)

    const second = evaluateCiStall({ repo: 'acme/app', cwd: dir, cacheDir, fetcher: offline })
    assert.equal(second.runnerProbe.cached, true)
    assert.equal(calls, 1)

    const partial: RunnerFetcher = () => ({
      ok: true,
      runners: [{ name: 'r2', status: 'online', busy: false, labels: ['self-hosted', 'fast'] }],
    })
    const missingLabel = evaluateCiStall({ repo: 'acme/app', label: 'trunk-heavy', cwd: dir, ttlSec: 0, fetcher: partial })
    assert.equal(missingLabel.stalled, true)
    assert.match(missingLabel.reason, /trunk-heavy/)

    const healthy = evaluateCiStall({ repo: 'acme/app', label: 'fast', cwd: dir, ttlSec: 0, fetcher: partial })
    assert.equal(healthy.stalled, false)
    assert.equal(healthy.exitCode, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('runPreToolHook emits additionalContext JSON only on stalled passive wait and stays silent on ordinary tools', () => {
  const dir = mkDir()
  try {
    mkdirSync(join(dir, 'ops/ci'), { recursive: true })
    writeFileSync(join(dir, 'ops/ci/local-verify.ts'), '// verifier\n')
    const offline: RunnerFetcher = () => ({ ok: true, runners: [{ name: 'r1', status: 'offline', busy: false, labels: ['ci'] }] })
    const out = runPreToolHook(
      JSON.stringify({ tool_name: 'mcp__t3-code__watch_pull_request', tool_input: { url: 'https://github.com/acme/app/pull/5' }, cwd: dir }),
      { cacheDir: join(dir, 'c'), fetcher: offline },
    )
    assert.ok(out)
    const parsed = JSON.parse(out)
    assert.equal(parsed.hookSpecificOutput.hookEventName, 'PreToolUse')
    assert.match(parsed.hookSpecificOutput.additionalContext,
      new RegExp(
        String.raw`Never merge on red; if main is red, fix main first\. Green means GitHub's required checks passed on the exact head\. Verify locall` +
        String.raw`y meanwhile \(.*local-verify\.ts`))

    assert.equal(runPreToolHook('not-json', { fetcher: offline }), null)
    assert.equal(runPreToolHook(JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'npm test' } }), { fetcher: offline }), null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('syncStallHooks preserves existing hooks/settings, is idempotent, removes cleanly, and refuses symlinks', () => {
  const home = mkDir()
  try {
    mkdirSync(join(home, '.claude'), { recursive: true })
    mkdirSync(join(home, '.codex'), { recursive: true })
    const claude = join(home, '.claude/settings.json')
    const codex = join(home, '.codex/hooks.json')
    const initialClaude = { permissions: { deny: ['x'] }, hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'keep-me' }] }] } }
    writeFileSync(claude, JSON.stringify(initialClaude, null, 2) + '\n', { mode: 0o600 })
    writeFileSync(codex, JSON.stringify({ hooks: {} }, null, 2) + '\n', { mode: 0o644 })

    const dry = syncStallHooks({ homeDir: home, mode: 'dry-run' })
    assert.equal(dry.ok, true)
    assert.equal(dry.counts.changed, 2)
    assert.equal(JSON.parse(readFileSync(claude, 'utf8')).hooks.SessionStart, undefined)

    const applied = syncStallHooks({ homeDir: home, mode: 'apply' })
    assert.equal(applied.ok, true)
    assert.equal(applied.counts.changed, 2)
    assert.equal(statSync(claude).mode & 0o777, 0o600)
    const after = JSON.parse(readFileSync(claude, 'utf8'))
    assert.deepEqual(after.permissions, { deny: ['x'] })
    assert.equal(after.hooks.PreToolUse[0].hooks[0].command, 'keep-me')
    assert.ok(JSON.stringify(after.hooks).includes(REFRESH_HOOK_CMD))
    assert.ok(JSON.stringify(after.hooks).includes(STALL_HOOK_CMD))

    assert.equal(syncStallHooks({ homeDir: home, mode: 'check' }).ok, true)
    assert.equal(syncStallHooks({ homeDir: home, mode: 'apply' }).counts.changed, 0)

    const removed = syncStallHooks({ homeDir: home, mode: 'remove' })
    assert.equal(removed.ok, true)
    assert.equal(removed.counts.changed, 2)
    const finalDoc = JSON.parse(readFileSync(claude, 'utf8'))
    assert.equal(finalDoc.hooks.PreToolUse[0].hooks[0].command, 'keep-me')
    assert.equal(JSON.stringify(finalDoc.hooks).includes(STALL_HOOK_CMD), false)

    // Symlink negative control
    const real = join(home, 'real.json')
    const link = join(home, 'settings.json')
    writeFileSync(real, '{}')
    symlinkSync(real, link)
    const ref = syncStallHooks({ targets: [link], mode: 'apply' })
    assert.equal(ref.ok, false)
    assert.equal(ref.counts.refused, 1)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('stall hook: Claude runs it for watch tools and gh-in-Bash only; Codex keeps one matcher; old installs migrate once', () => {
  const home = mkDir()
  try {
    mkdirSync(join(home, '.claude'), { recursive: true })
    mkdirSync(join(home, '.codex'), { recursive: true })
    const claude = join(home, '.claude/settings.json')
    const codex = join(home, '.codex/hooks.json')
    const old = { hooks: { PreToolUse: [{ matcher: STALL_HOOK_MATCHER, hooks: [{ type: 'command', command: STALL_HOOK_CMD, timeout: 5 }] }] } }
    writeFileSync(claude, JSON.stringify(old))
    writeFileSync(codex, JSON.stringify(old))
    assert.equal(syncStallHooks({ homeDir: home, mode: 'apply' }).ok, true)
    const stall = (f: string) => (JSON.parse(readFileSync(f, 'utf8')).hooks.PreToolUse as Array<{ matcher: string;
      hooks: Array<{ command: string; if?: string }> }>)
      .filter((g) => g.hooks.some((h) => h.command === STALL_HOOK_CMD))
    const c = stall(claude)
    assert.deepEqual(c.map((g) => g.matcher), [STALL_WATCH_MATCHER, '^Bash$'])
    assert.equal(must(must(c[0]).hooks[0]).if, undefined)
    assert.equal(must(must(c[1]).hooks[0]).if, STALL_BASH_IF)
    assert.ok(!must(c[0]).matcher.includes('Bash'))
    assert.deepEqual(stall(codex).map((g) => g.matcher), [STALL_HOOK_MATCHER])
    assert.equal(must(must(stall(codex)[0]).hooks[0]).if, undefined)
    assert.equal(syncStallHooks({ homeDir: home, mode: 'apply' }).counts.changed, 0) // stable after migration
    assert.equal(syncStallHooks({ homeDir: home, mode: 'remove' }).ok, true)
    assert.equal(stall(claude).length, 0)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('field-manual discovers ops/ci/local-verify.ts and --refresh-if-stale skips fresh files and regenerates stale ones', () => {
  const home = mkDir()
  try {
    const repo = join(home, 'Projects/demo-app')
    mkdirSync(join(repo, 'ops/ci'), { recursive: true })
    writeFileSync(join(repo, 'ops/ci/local-verify.ts'), '// verifier\n')
    const rendered = renderFieldManual({ homeDir: home, projectsDir: join(home, 'Projects'), includeTimestamp: false })
    assert.match(rendered.markdown, /node ops\/ci\/local-verify\.ts --verify-only/)

    const outPath = join(home, DEFAULT_MANUAL_REL)
    const first = refreshFieldManualIfStale({ homeDir: home, outPath, maxAgeSeconds: 3600, includeTimestamp: false })
    assert.equal(first.refreshed, true)
    assert.equal(existsSync(outPath), true)

    const fresh = refreshFieldManualIfStale({ homeDir: home, outPath, maxAgeSeconds: 3600, includeTimestamp: false })
    assert.equal(fresh.refreshed, false)

    const oldTime = new Date(Date.now() - 7200 * 1000)
    utimesSync(outPath, oldTime, oldTime)
    const stale = refreshFieldManualIfStale({ homeDir: home, outPath, maxAgeSeconds: 3600, includeTimestamp: false })
    assert.equal(stale.refreshed, true)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('siso-ci-stall-guard CLI passes --schema and --self-test', () => {
  const env = { ...process.env, NODE_TEST_CONTEXT: undefined }
  const sch = spawnSync(process.execPath, [join(import.meta.dirname, '../bin/siso-ci-stall-guard.ts'), '--schema'], { encoding: 'utf8', env })
  assert.equal(sch.status, 0, sch.stderr)
  assert.equal(JSON.parse(sch.stdout).id, 'siso-ci-stall-guard')
  const st = spawnSync(process.execPath, [join(import.meta.dirname, '../bin/siso-ci-stall-guard.ts'), '--self-test'], { encoding: 'utf8', env })
  assert.equal(st.status, 0, st.stderr)
  assert.equal(JSON.parse(st.stdout).ok, true)
})

test('hook command: every kind of CI wait gets past the early exit, and other commands leave without a word', () => {
  const home = mkdtempSync(join(tmpdir(), 'siso-ci-stall-hook-'))
  try {
    const cache = join(home, '.cache/siso-ci-stall-guard')
    mkdirSync(cache, { recursive: true })
    writeFileSync(join(cache, 'acme__app.json'), JSON.stringify({ runners: [{ name: 'r1', status: 'offline', busy: false, labels: [] }] }))
    const hook = (tool_name: string, tool_input: Record<string, unknown>) => {
      const r = spawnSync(process.execPath, [join(import.meta.dirname, '../bin/siso-ci-stall-guard.ts'), '--hook'], {
        encoding: 'utf8', input: JSON.stringify({ tool_name, tool_input, cwd: home }), env: { ...process.env, HOME: home, NODE_TEST_CONTEXT: undefined },
      })
      assert.equal(r.status, 0, r.stderr)
      return r.stdout
    }
    const waits: Array<[string, Record<string, unknown>]> = [
      ['Bash', { command: 'gh pr checks 1 --repo acme/app --watch' }],
      ['Bash', { command: 'cd x\ngh run watch 5 -R acme/app' }], // a line break is \n in the JSON, right before gh
      ['Bash', { command: 'sleep 60; gh\tpr checks 1 -R acme/app' }],
      ['mcp__t3-code__watch_pull_request', { url: 'https://github.com/acme/app/pull/1' }],
    ]
    for (const [tool, input] of waits) assert.match(hook(tool, input), /CI-STALL GUARD/, JSON.stringify(input))
    for (const command of ['x=$(date); echo "$x"', 'gh pr view 1 -R acme/app']) assert.equal(hook('Bash', { command }), '')
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
