// Probes: every candidate field is asserted, with fake command runners instead of real tools.
import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { effortTenths, probeControlObjectives, probeGithubIssues, probeVerifyFailures, type ProbeExec } from '../src/familiar-probes.ts'
import { defaultFamiliarPolicy } from '../src/familiar-policy.ts'
import { capture } from './rest-capture.ts'
import { mkTmp } from './helpers.ts'
import { must } from '../src/must.ts'

const put = (root: string, rel: string, text: string) => { mkdirSync(dirname(join(root, rel)), { recursive: true }); writeFileSync(join(root, rel), text) }
const tree = (files: Record<string, string> = {}) => {
  const root = mkTmp('siso-radar-')
  for (const [rel, text] of Object.entries(files)) put(root, rel, text)
  return root
}

const policy = (o: Parameters<typeof defaultFamiliarPolicy>[0] = {}) => defaultFamiliarPolicy({ verifyCmds: ['make check'], ...o })
const reply = (stdout: string, status = 0, stderr = ''): ProbeExec => () => ({ status, stdout, stderr })
function withPath<T>(dir: string, fn: () => T): T {
  const path = process.env['PATH']
  process.env['PATH'] = `${dir}:/usr/bin:/bin`
  try { return fn() } finally { process.env['PATH'] = path }
}

const fakeBin = (tools: Record<string, string>) => {
  const dir = tree()
  for (const [name, body] of Object.entries(tools)) { put(dir, name, `#!/bin/sh\n${body}\n`); chmodSync(join(dir, name), 0o755) }
  return dir
}


test('a failing verify command becomes one exact candidate', () => {
  const calls: unknown[] = []
  const long = 'z'.repeat(80)
  const exec: ProbeExec = (...args) => {
    calls.push(args)
    return args[1][1] === 'ok' ? { status: 0, stdout: 'Error', stderr: '' }
      : { status: 2, stdout: '  src/a/one.ts(3) TS2345 bad  \nnoise\n at (src/a/one.ts) `lib/two.js` test/../x.ts',
        stderr: 'FAIL "bin/three.sh"\n✖ four\nERR_X five' }
  }
  const root = tree()
  const out = probeVerifyFailures(root, policy({ verifyCmds: ['ok', '', 'bad\tcmd', long] }), { exec })
  assert.deepEqual(calls, [['sh', ['-c', 'ok'], root, 90_000], ['sh', ['-c', long], root, 90_000]])
  assert.deepEqual(out, [{
    id: 'verify-fail-4', category: 'verify-failure', title: `Fix failing verify check (${'z'.repeat(48)})`, dir: 'src/a',
    files: ['src/a/one.ts', 'lib/two.js', 'bin/three.sh'], redCmd: long, impact: 10, estCost: effortTenths(25), reviewPenalty: 1.1,
    evidence: 'exit 2: src/a/one.ts(3) TS2345 bad | FAIL "bin/three.sh" | ✖ four',
  }])
  assert.equal(effortTenths(15), 1.5)
})

test('verify evidence falls back to the first lines, then to a fixed sentence; files and length are capped', () => {
  const one = (stdout: string) => must(probeVerifyFailures(tree(), policy(), { exec: reply(stdout, 1), timeoutMs: 7 })[0])
  assert.deepEqual([one(' a \n\n b\nc\nd').evidence, one(' a ').dir, one(' a ').files], ['exit 1: a | b | c', '.', []])
  assert.equal(one('').evidence, 'exit 1: verify command exited non-zero')
  assert.equal(one(`Error ${'q'.repeat(300)}`).evidence, `exit 1: Error ${'q'.repeat(254)}`)
  const many = one(Array.from({ length: 8 }, (_, i) => `app/f${i}.ts`).join(' '))
  assert.deepEqual(many.files, ['app/f0.ts', 'app/f1.ts', 'app/f2.ts', 'app/f3.ts', 'app/f4.ts', 'app/f5.ts'])
  for (const word of ['fail', 'error', 'AssertionError', 'syntax error', 'TS1005', 'ERR_Y']) {
    assert.equal(one(`first\n${word} here`).evidence, `exit 1: ${word} here`)
  }
})

test('the real runner skips package managers without a package.json, reads large output, and maps a missing binary', () => {
  const root = tree()
  const marker = 'npm run x'
  assert.deepEqual(probeVerifyFailures(root, policy({ verifyCmds: [marker, ' pnpm t', 'yarn t', 'bun t'] })), [])
  put(root, 'package.json', '{}')
  const bin = fakeBin({ npm: 'echo from-npm; exit 4' })
  assert.equal(must(withPath(bin, () => probeVerifyFailures(root, policy({ verifyCmds: [marker] })))[0]).evidence, 'exit 4: from-npm')
  const big = 'head -c 200000 /dev/zero | tr "\\0" a; echo; echo Error tail; exit 5'
  assert.equal(must(probeVerifyFailures(root, policy({ verifyCmds: [big] }))[0]).evidence, 'exit 5: Error tail')
  const nowhere = join(root, 'missing')
  assert.match(must(probeVerifyFailures(nowhere, policy({ verifyCmds: ['true'] }))[0]).evidence, /^exit 127: /)
  // With an injected runner the package.json guard does not apply.
  assert.equal(probeVerifyFailures(tree(), policy({ verifyCmds: ['npm test'] }), { exec: reply('', 1) }).length, 1)
})

test('GitHub issues become exact candidates and junk rows are dropped', () => {
  const calls: unknown[] = []
  const rows = [
    null, 'x', { number: 1.5, title: 't' }, { number: 0, title: 't' }, { number: '3', title: 't' }, { number: 4, title: '  ' }, { number: 5, title: 9 },
    { number: 7, title: `  ${'T'.repeat(120)}  `, body: `see src/a/b.ts and \`skills/s.md\` 'spells/x.md' src/../no.ts\n\n${'w '.repeat(200)}` },
    { number: 8, title: 'plain' },
    { number: 9, title: 'many', body: Array.from({ length: 8 }, (_, i) => `lib/f${i}.ts`).concat('lib/f0.ts').join(' ') },
  ]
  const root = tree()
  const exec: ProbeExec = (...args) => { calls.push(args); return { status: 0, stdout: JSON.stringify(rows), stderr: '' } }
  const [first, second, third, ...more] = probeGithubIssues(root, policy(), { exec })
  assert.deepEqual(more, [])
  assert.deepEqual(calls, [['gh', ['issue', 'list', '--label', 'familiar', '--state', 'open', '--limit', '20', '--json', 'number,title,body,labels'], root,
    15_000]])
  const snippet = rows[7] as { body: string }
  assert.deepEqual(first, {
    id: 'gh-issue-7', category: 'github-issue', title: `Resolve #7: ${'T'.repeat(96)}`, dir: 'src/a', files: ['src/a/b.ts', 'skills/s.md', 'spells/x.md'],
    redCmd: 'make check', impact: 9, estCost: 3, reviewPenalty: 1.15,
    evidence: `GitHub issue #7 (label:familiar): ${snippet.body.replace(/\s+/g, ' ').trim().slice(0, 180)}`,
  })
  assert.deepEqual([must(second, 'second').files, must(second, 'second').dir, must(second, 'second').evidence], [[], '.', 'GitHub issue #8 (label:familiar)'])
  assert.deepEqual(must(third, 'third').files, ['lib/f0.ts', 'lib/f1.ts', 'lib/f2.ts', 'lib/f3.ts', 'lib/f4.ts', 'lib/f5.ts'])
  calls.length = 0
  const own = probeGithubIssues(root, policy({ verifyCmds: [] }), { exec, label: 'bug', limit: 2 })
  assert.deepEqual((calls[0] as [string, string[]])[1].slice(2, 8), ['--label', 'bug', '--state', 'open', '--limit', '2'])
  assert.equal(must(own[1], 'own[1]').redCmd, 'npm test')
  assert.equal(must(own[1], 'own[1]').evidence, 'GitHub issue #8 (label:bug)')
  for (const exec of [reply('[{"number":1,"title":"t"}]', 1), reply('  '), reply('nope'), reply('{}')]) {
    assert.deepEqual(probeGithubIssues(root, policy(), { exec }), [])
  }
})

test('without an injected runner, issues are only asked for on a github origin', () => {
  const issue = `echo '[{"number":1,"title":"t"}]'`
  const ids = (remote: string) => withPath(fakeBin({ git: remote, gh: issue }), () => probeGithubIssues(tree(), policy()).map((c) => c.id))
  assert.deepEqual(ids('echo git@github.com:a/b.git'), ['gh-issue-1'])
  assert.deepEqual(ids('echo https://GitHub.com/a/b'), ['gh-issue-1'])
  assert.deepEqual(ids('echo https://gitlab.com/a/b'), [])
  assert.deepEqual(ids('echo https://github.com/a/b; exit 1'), [])
})

test('control objectives: list or wrapper, closed ones dropped, numbers clamped, defaults filled', () => {
  const rows = [
    null, 5, { id: 'd', title: 't', status: 'done' }, { id: 'c', title: 't', status: 'closed' }, { id: 'p', title: 't', status: 'parked' },
    { id: ' ', title: 't' }, { id: 1, title: 't' }, { id: 'x', title: ' ' }, { id: 'y', title: 2 },
    { id: ' full ', title: ` ${'L'.repeat(130)} `, dir: ' src ', files: ['a', 1], redCmd: ' go ', impact: 500, estCost: 0, evidence: ` ${'e'.repeat(230)} ` },
    { id: 'bare', title: 'Bare', dir: ' ', files: 'x', redCmd: 'a\nb', impact: '3', estCost: Number.NaN, evidence: ' ' },
    { id: 'low', title: 'Low', redCmd: ' ', impact: 0, estCost: 500 },
    { id: 'mid', title: 'Mid', impact: 7, estCost: 4, evidence: 5 },
  ]
  const from = 'from .siso/control-objectives.json'
  const base = { category: 'control-objective', dir: '.', files: [], redCmd: 'make check', impact: 8.5, estCost: 3, reviewPenalty: 1.15, evidence: from }
  const want = [
    { ...base, id: 'ctrl-full', title: 'L'.repeat(120), dir: 'src', files: ['a'], redCmd: 'go', impact: 100, estCost: effortTenths(1),
      evidence: 'e'.repeat(220) },
    { ...base, id: 'ctrl-bare', title: 'Bare' },
    { ...base, id: 'ctrl-low', title: 'Low', impact: 0.1, estCost: 100 },
    { ...base, id: 'ctrl-mid', title: 'Mid', impact: 7, estCost: 4 },
  ]
  for (const doc of [rows, { objectives: rows }]) {
    assert.deepEqual(probeControlObjectives(tree({ '.siso/control-objectives.json': JSON.stringify(doc) }), policy()), want)
  }
  const broken = capture(() => probeControlObjectives(tree({ '.siso/control-objectives.json': '{' }), policy()))
  assert.deepEqual(broken.value, [])
  assert.match(broken.err, /^siso: \.siso\/control-objectives\.json ignored: .+/)
  const linked = tree({ 'real.json': JSON.stringify(rows), '.siso/keep': '' })
  symlinkSync(join(linked, 'real.json'), join(linked, '.siso/control-objectives.json'))
  assert.deepEqual(probeControlObjectives(linked, policy()), [])
  const folder = tree()
  mkdirSync(join(folder, '.siso/control-objectives.json'), { recursive: true })
  mkdirSync(join(folder, '.beads/issues.jsonl'), { recursive: true })
  assert.deepEqual(probeControlObjectives(folder, policy()), [])
})

test('beads: open P0/P1 or familiar-labelled issues only', () => {
  const rows = [
    { id: 5, title: 't' }, { id: 'n', title: 5 }, { id: 'a', title: 't', status: 'closed', priority: 0 },
    { id: 'b', title: 't', status: 'done', priority: 0 }, { id: 'c', title: 't', status: 'archived', priority: 0 },
    { id: 'noprio', title: 't' }, { id: 'p2', title: 't', priority: 2 }, { id: 'text', title: 't', priority: '0' },
    { id: ' p0 ', title: ` ${'B'.repeat(100)} `, priority: 0, description: `two\n\n words ${'d'.repeat(200)}` },
    { id: 'p1', title: 'One', priority: 1, description: '' },
    { id: 'f', title: 'Fam', labels: ['familiar', 3, 'ui'], description: 4 },
  ]
  const root = tree({ '.beads/issues.jsonl': `\nnot json\n${rows.map((r) => JSON.stringify(r)).join('\n')}\n` })
  const base = { category: 'control-objective', dir: '.', files: [], redCmd: 'make check', impact: 8.5, estCost: 3, reviewPenalty: 1.15 }
  assert.deepEqual(probeControlObjectives(root, policy()), [
    { ...base, id: 'bead-p0', title: `Bead p0: ${'B'.repeat(96)}`, impact: 9.5, evidence: `beads issue  p0  (P0): two words ${'d'.repeat(130)}` },
    { ...base, id: 'bead-p1', title: 'Bead p1: One', evidence: 'beads issue p1 (P1)' },
    { ...base, id: 'bead-f', title: 'Bead f: Fam', evidence: 'beads issue f (P2, labels=familiar,ui)' },
  ])
  assert.equal(must(probeControlObjectives(root, policy({ verifyCmds: [] }))[0]).redCmd, 'npm test')
  const linked = tree({ 'real': JSON.stringify(rows[8]), '.beads/keep': '' })
  symlinkSync(join(linked, 'real'), join(linked, '.beads/issues.jsonl'))
  assert.deepEqual(probeControlObjectives(linked, policy()), [])
})
