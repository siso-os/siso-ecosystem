// The passive trace tap and the pretool nudge.
import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { sha256 } from '../src/forge/registry.ts'
import { appendTraceTap, pretoolNudge, readTraceTap } from '../src/forge/trace-tap.ts'
import { mkTmp } from './helpers.ts'

test('the trace tap redacts secrets and keeps only well-formed rows', () => {
  const path = join(mkTmp('siso-tap-'), 'a', 't.jsonl')
  assert.deepEqual(readTraceTap(path), [])
  const base = { runId: 'r', spell: 's', seq: 1, kind: 'bash' as const, exitCode: 0, passed: true, ts: 'T' }
  assert.deepEqual(appendTraceTap(path, base), { schema: 'siso.trace-tap/1', ts: 'T', runId: 'r', spell: 's', seq: 1, kind: 'bash', exitCode: 0, passed: true })
  const key = ['sk', '-ant-', 'x'.repeat(20)].join(''), gh = ['gh', 'p_', 'A'.repeat(24)].join(''), aws = ['AK', 'IA', 'Q'.repeat(16)].join('')
  const full = appendTraceTap(path, { ...base, command: `cat   .env ${key}`, argv: ['cat', gh, aws, 'ok', '../x'], wallMs: 0, tokens: 0 })
  assert.deepEqual(full, { schema: 'siso.trace-tap/1', ts: 'T', runId: 'r', spell: 's', seq: 1, kind: 'bash',
    command: 'cat <REDACTED_SECRET> <REDACTED_TOKEN>', argv: ['cat', '<REDACTED_TOKEN>', '<REDACTED_TOKEN>', 'ok', '../x'], exitCode: 0, passed: true,
    wallMs: 0, tokens: 0, scrubbed: true })
  assert.equal(appendTraceTap(path, { ...base, command: 'ls   -la', argv: null }).command, 'ls   -la')
  assert.equal(appendTraceTap(path, { ...base, argv: ['.env'] }).scrubbed, true)
  assert.equal(appendTraceTap(path, { ...base, command: '.env' }).scrubbed, true)
  assert.equal('scrubbed' in appendTraceTap(path, { ...base, argv: ['a'] }), false)
  assert.notEqual(appendTraceTap(path, { runId: 'r', spell: 's', seq: 1, kind: 'bash', exitCode: 0, passed: true }).ts, 'T')
  writeFileSync(path, `${readFileSync(path, 'utf8')}\n  \n{torn\n{"runId":"r"}\n{"spell":"s"}\n[1]\n`)
  assert.equal(readTraceTap(path).length, 7)
})

test('the pretool nudge picks a built-in rule or a registered button', () => {
  const nudge = (cmd: string, registryDir?: string) => pretoolNudge({ cmd, registryDir })
  const builtins: [string, string][] = [
    ['git status; git log', 'repo-xray'], ['git rev-parse x; git status', 'repo-xray'], ['cat package.json; git status', 'repo-xray'],
    ['git status --short && ls', 'repo-xray'], ['git diff --name-only', 'pr-preflight'], ['git diff x --numstat', 'pr-preflight'],
    ['git rev-list --left-right a...b', 'pr-preflight'], ['git diff | rg x', 'pr-preflight'], ['git diff | grep x', 'pr-preflight'],
    ['sqlite3 lounge.sqlite', 'lounge-pulse'], ['cat moonshot-questions.jsonl', 'lounge-pulse'], ['python3 ideas-lounge/x.py', 'lounge-pulse'],
    ['x | head -n 20', 'stdout-diet'], ['x | tail -n 100', 'stdout-diet'], ['npm test | tail', 'stdout-diet'], ['pytest | grep x', 'stdout-diet'],
    ['cargo test 2>&1 | head', 'stdout-diet'], ['ls -la ~/.local/bin', 'bin-sync'], ['ls ~/.local/bin', 'bin-sync'], ['find ~/Projects/*/bin', 'bin-sync'],
    ['readlink x/.local/bin/y', 'bin-sync'], ['rg revolutionary docs', 'bullshit-detector'], ['grep 100x a.md', 'bullshit-detector'],
  ]
  for (const [cmd, id] of builtins) assert.equal(nudge(cmd).suggestion?.id, id, cmd)
  const rep = nudge('  git diff --name-only  ')
  const { wallMs: _w, ...rest } = rep
  const reason = 'ad-hoc PR diff / leak / slop preflight check', command = 'siso-cast pr-preflight --repo . --base origin/main --json'
  assert.deepEqual(rest, { schema: 'siso.pretool-nudge/1', ok: true, matched: true, cmd: 'git diff --name-only',
    nudge: `TIP ($0 T0-cantrip): replace ad-hoc bash with \`${command}\` (~2400 tok saved; ${reason})`,
    suggestion: { id: 'pr-preflight', command, tier: 'T0-cantrip', savedTokensEst: 2400, score: 9, reason }, tokens: 0, costUsd: 0 })
  assert.equal(sha256(JSON.stringify(builtins.map(([cmd]) => { const s = nudge(cmd).suggestion; return [s?.command, s?.savedTokensEst, s?.reason] }))),
    'e06d953e57a8ae919316f3790f753dac06265153a508d91162a178f54c0b7c8e')
  for (const own of ['siso-cast x git diff --name-only', ' siso-forge | head -n 20', 'siso-stdout-diet | head -n 20', 'siso-bin-sync | head -n 20',
    'siso-bullshit-detector | head -n 20']) {
    const { wallMs: _x, ...o } = nudge(own)
    assert.deepEqual(o, { schema: 'siso.pretool-nudge/1', ok: true, matched: false, cmd: own.trim(), nudge: null, suggestion: null, tokens: 0, costUsd: 0 })
  }
  assert.deepEqual([nudge('echo hi').matched, nudge('echo hi').nudge], [false, null])

  const reg = mkTmp('siso-nudge-')
  const entry = (id: string, triggers: string[] = []) => ({ id, triggers, savedTokensEst: 7 })
  const write = (scripts: unknown[]) => writeFileSync(join(reg, 'index.json'), JSON.stringify({ schema: 'siso.cast.index/1', scripts }))
  const got = (cmd: string) => { const s = nudge(cmd, reg).suggestion; return s && [s.id, s.score, s.reason] }
  write([entry('lint-docs')])
  assert.deepEqual(got('run LINT-DOCS now'), ['lint-docs', 16, 'registered button match (id:lint-docs, tokens:lint+docs)'])
  assert.deepEqual(got('docs then lint'), ['lint-docs', 6, 'registered button match (tokens:lint+docs)'])
  assert.equal(got('lint only'), null)
  assert.equal(nudge('lint-docs', reg).suggestion?.command, `siso-cast lint-docs --registry ${reg} --json`)
  assert.equal(nudge('lint-docs', reg).suggestion?.savedTokensEst, 7)
  write([entry('a-b', ['Check It', 'abc'])])
  assert.deepEqual(got('please check it'), ['a-b', 8, 'registered button match (trigger:Check It)'])
  assert.equal(got('abc'), null)
  assert.equal(got('a b'), null)
  write([entry('zz-top'), entry('git-diff', ['name-only']), entry('late-one', ['name-only'])])
  assert.equal(got('git diff --name-only')?.[0], 'git-diff')
  write([entry('qq', ['name-only'])])
  assert.equal(got('git diff --name-only')?.[0], 'pr-preflight')
  write([entry('name-only')])
  assert.equal(got('git diff --name-only')?.[0], 'name-only')
  assert.equal(nudge('lint-docs', join(reg, 'none')).matched, false)
  assert.equal(existsSync(join(reg, 'none')), false)
})
