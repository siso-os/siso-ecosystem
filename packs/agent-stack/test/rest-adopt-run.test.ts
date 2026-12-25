// The siso-kit bridge and runAdopt, result by result.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { PROJECT_NAME_RE, type KitLockState, type KitStep } from '../src/adopt-agents.ts'
import { applyKit, inspectKit } from '../src/adopt-kit.ts'
import { runAdopt } from '../src/adopt.ts'
import { tmp } from './rest-capture.ts'
import { copyStack } from './helpers.ts'

const put = (dir: string, name: string, text: string) => { writeFileSync(join(dir, name), text); return dir }

/** A stand-in siso-kit whose doctor, init and sync answer from a JSON file the test rewrites. */
function kit() {
  const dir = tmp()
  mkdirSync(join(dir, 'bin'))
  writeFileSync(join(dir, 'bin/siso-kit.ts'), `import { appendFileSync, readFileSync } from 'node:fs'
const [cmd] = process.argv.slice(2)
appendFileSync(${JSON.stringify(join(dir, 'calls'))}, JSON.stringify([...process.argv.slice(2), process.env.TZ]) + '\\n')
const reply = JSON.parse(readFileSync(${JSON.stringify(join(dir, 'reply.json'))}, 'utf8'))[cmd] ?? {}
process.stdout.write(reply.out ?? '')
process.stderr.write(reply.err ?? '')
process.exitCode = reply.exit ?? 0
`)
  const answer = (reply: Record<string, { out?: string; err?: string; exit?: number }>) => put(dir, 'reply.json', JSON.stringify(reply))
  const calls = () => readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as string[])
  return { dir, answer, calls }
}
const clean = { out: '{"ok":true,"findings":[]}' }
const base: KitStep = { status: 'ok', kitLockPresent: true, detail: '' }
const who = { name: 'demo', role: 'client' } as const
const issue = (kind: string, message: string, path = 'kit.lock') => ({ step: 'kit', kind, path, message })

test('inspectKit in check mode reports missing, clean, drift and error', () => {
  const k = kit()
  const lock: KitLockState = { present: true, guide: 'kit' }
  const check = (l: KitLockState = lock) => inspectKit(k.dir, '/t', 'check', l, base, who)
  const missing = 'kit.lock is missing (Agent Kit not initialized)'
  assert.deepEqual(check({ present: false }), { step: { ...base, status: 'missing', detail: missing }, issues: [issue('missing', missing)] })
  k.answer({ doctor: clean })
  assert.deepEqual(check(), { step: { ...base, status: 'ok', detail: 'siso-kit doctor clean' }, issues: [] })
  assert.deepEqual(k.calls()[0], ['doctor', '/t', '--json', 'UTC'])
  k.answer({ doctor: { out: JSON.stringify({ ok: false, findings: [{ rule: 'r', file: 'f', line: 3, message: 'm' }, 'odd'] }), exit: 1 } })
  const findings = [{ rule: 'r', file: 'f', line: 3, message: 'm' }, { rule: 'unknown', file: '', line: 0, message: 'odd' }]
  assert.deepEqual(check(), {
    step: { ...base, status: 'drift', detail: 'siso-kit doctor reported 2 finding(s)', findings },
    issues: [issue('drift', 'r: m', 'f'), issue('drift', 'unknown: odd')],
  })
  for (const reply of [{ out: clean.out, exit: 4 }, { out: '{"ok":false,"findings":[]}', exit: 4 }]) {
    k.answer({ doctor: reply })
    assert.deepEqual(check().issues, [issue('drift', 'siso-kit doctor exited 4')])
  }
  const error = (reply: { out?: string; err?: string; exit?: number }, message: string) => {
    k.answer({ doctor: reply })
    assert.deepEqual(check(), { step: { ...base, status: 'error', detail: message }, issues: [issue('error', message)] })
  }
  error({ err: ' bad \n', out: 'out', exit: 1 }, 'bad')
  error({ out: ' said \n' }, 'said')
  error({ out: '{"ok":"yes","findings":[]}', exit: 0 }, '{"ok":"yes","findings":[]}')
  error({ out: '{"ok":true}' }, '{"ok":true}')
  error({ exit: 6 }, 'siso-kit doctor exited 6')
})

test('inspectKit dry run says what init or sync would do', () => {
  const k = kit()
  const dry = (lock: KitLockState, skills?: string[]) => inspectKit(k.dir, '/t', 'dry-run', lock, base, { ...who, skills })
  const step = (status: string, detail: string, extra = {}) => ({ step: { ...base, status, detail, ...extra }, issues: [] })
  assert.deepEqual(dry({ present: false }), step('init', 'would run siso-kit init --name demo --role client'))
  assert.deepEqual(dry({ present: false }, []), step('init', 'would run siso-kit init --name demo --role client'))
  assert.deepEqual(dry({ present: false }, ['a', 'b']), step('init', 'would run siso-kit init --name demo --role client --skills a,b'))
  const same = step('unchanged', 'siso-kit already in sync and doctor clean')
  const lock: Extract<KitLockState, { present: true }> = { present: true, guide: 'kit', skills: ['a'], bedrockRef: 'x' }
  k.answer({ doctor: clean })
  assert.deepEqual(dry(lock, ['a']), same) // not a git checkout, so no engine commit to compare
  assert.deepEqual(dry(lock), same)
  assert.deepEqual(dry({ present: true, guide: 'kit' }, []), same)
  const sync = (why: string, extra = {}) => step('sync', `would run siso-kit sync (${why})`, extra)
  for (const skills of [['b'], ['a', 'b'], []]) assert.deepEqual(dry(lock, skills), sync('requested skills differ from kit.lock'))
  const git = (...args: string[]) => spawnSync('git', ['-C', k.dir, '-c', 'user.name=t', '-c', 'user.email=t', ...args], { encoding: 'utf8' }).stdout.trim()
  git('init', '-q')
  git('commit', '-q', '--allow-empty', '-m', 'i')
  const head = git('rev-parse', 'HEAD')
  assert.deepEqual(dry({ ...lock, bedrockRef: head }), same)
  assert.deepEqual(dry({ present: true, guide: 'kit' }), same)
  assert.deepEqual(dry(lock), sync('engine commit differs from kit.lock'))
  k.answer({ doctor: { out: '{"ok":false,"findings":[{}]}', exit: 1 } })
  const found = { rule: 'unknown', file: '', line: 0, message: '[object Object]' }
  assert.deepEqual(dry(lock, ['z']), sync('engine commit differs from kit.lock; requested skills differ from kit.lock; doctor reported 1 finding(s)',
    { findings: [found] }))
  k.answer({ doctor: { out: 'junk' } })
  assert.deepEqual(dry({ ...lock, bedrockRef: head }), sync('doctor reported unparsed finding(s)'))
  k.answer({ doctor: { out: clean.out, exit: 1 } })
  assert.deepEqual(dry({ ...lock, bedrockRef: head }), sync('doctor reported 0 finding(s)'))
})

test('applyKit passes the right flags and reports each outcome', () => {
  const k = kit()
  const absent: KitLockState = { present: false }, present: KitLockState = { present: true, guide: 'own' }
  const apply = (lock: KitLockState, extra = {}) => applyKit(k.dir, '/t', lock, base, { ...who, ...extra })
  k.answer({ doctor: clean })
  assert.deepEqual(apply(absent), { step: { ...base, status: 'initialized', kitLockPresent: true, detail: 'siso-kit init completed and doctor clean' },
    issues: [] })
  apply(absent, { skills: ['a', 'b'], noGit: true, force: true })
  apply(present, { skills: ['a'], force: true, noGit: true })
  apply(present, { skills: [] })
  assert.deepEqual(k.calls().filter((c) => c[0] !== 'doctor').map((c) => c.slice(0, -1)), [
    ['init', '/t', '--name', 'demo', '--role', 'client'],
    ['init', '/t', '--name', 'demo', '--role', 'client', '--skills', 'a,b', '--no-git'],
    ['sync', '/t', '--skills', 'a', '--force'],
    ['sync', '/t'],
  ])
  const synced = (out: string) => { k.answer({ doctor: clean, sync: { out } }); const r = apply(present); return [r.step.status, r.step.detail,
    r.step.kitLockPresent] }
  const same = ['unchanged', 'siso-kit already in sync and doctor clean', true]
  assert.deepEqual(synced('0 updated, 4 unchanged, 0 kept'), same)
  assert.deepEqual(synced('2 updated, 4 unchanged, 0 kept\nmore'), ['synced', '2 updated, 4 unchanged, 0 kept', true])
  assert.deepEqual(synced(''), ['synced', 'siso-kit synced and doctor clean', true])
  assert.deepEqual(synced('removed x\n0 updated, 4 unchanged, 0 kept'), ['synced', 'removed x', true])
  assert.deepEqual(synced('repinned y\n0 updated, 4 unchanged, 0 kept'), ['synced', 'repinned y', true])
  const failed = (lock: KitLockState, reply: { out?: string; err?: string; exit?: number }, status: 'error' | 'conflict', message: string) => {
    k.answer({ doctor: clean, init: reply, sync: reply })
    assert.deepEqual(apply(lock), { step: { ...base, status, detail: message }, issues: [issue(status, message)] })
  }
  failed(present, { err: ' no \n', out: 'x', exit: 1 }, 'error', 'no')
  failed(present, { out: ' only out ', exit: 1 }, 'error', 'only out')
  failed(present, { exit: 9 }, 'error', 'siso-kit exited 9')
  failed(present, { out: '2 kept local edits', exit: 1 }, 'conflict', '2 kept local edits')
  failed(present, { out: '0 kept; kept local edits', exit: 1 }, 'error', '0 kept; kept local edits')
  failed(absent, { out: '2 kept local edits', exit: 1 }, 'error', '2 kept local edits')
  k.answer({ doctor: { out: '{"ok":false,"findings":[]}', exit: 1 } })
  const unverified = apply(absent)
  assert.deepEqual([unverified.step.status, unverified.issues], ['drift', [issue('drift', 'siso-kit doctor exited 1')]])
})

const counts = { create: 0, update: 0, overwrite: 0, remove: 0, unchanged: 0, conflict: 0, blocked: 0 }

test('runAdopt refuses bad options', () => {
  const target = tmp()
  assert.throws(() => runAdopt({ target, role: 'boss' as never }), { message: 'invalid --role "boss": expected client|pack|data|source|core' })
  assert.throws(() => runAdopt({ target, dryRun: true, check: true }), { message: '--check and --dry-run cannot be combined' })
  assert.throws(() => runAdopt({ target, check: true, force: true }), { message: '--check takes no --force' })
  assert.throws(() => runAdopt({ target, name: 'Bad' }), { message: `invalid --name "Bad": must match ${PROJECT_NAME_RE}` })
})

test('runAdopt stops before writing when the source or the target path is bad', () => {
  const target = tmp()
  put(target, '.siso', 'a file')
  put(target, 'kit.lock', '{}')
  const blocked = runAdopt({ target })
  const why = '.siso/portable: path component ".siso" exists and is not a directory'
  const pointer = '.siso/portable/AGENTS.stack.md'
  assert.deepEqual(blocked, {
    schema: 'siso.adopt/1', ok: false, exitCode: 1, mode: 'apply', target, installDir: '.siso/portable', installMode: 'copy',
    stack: { status: 'blocked', installDir: '.siso/portable', installMode: 'copy', receipt: null, counts, changes: [] },
    agentsMd: { status: 'blocked', path: 'AGENTS.md', pointer, note: 'target path blocked' },
    kit: { status: 'skipped', kitLockPresent: true, detail: 'skipped due to blocked target path' },
    issues: [{ step: 'stack', kind: 'blocked', path: '.siso/portable', message: why }],
  })
  assert.equal(existsSync(join(target, 'AGENTS.md')), false)
  const root = copyStack()
  writeFileSync(join(root, 'AGENTS.stack.md'), `${readFileSync(join(root, 'AGENTS.stack.md'), 'utf8')}\nmail ${['a', 'example.com'].join('@')}\n`)
  const leaked = runAdopt({ target: tmp(), root, dryRun: true })
  assert.deepEqual([leaked.ok, leaked.exitCode, leaked.mode], [false, 2, 'dry-run'])
  assert.deepEqual(leaked.stack, { status: 'blocked', installDir: '.siso/portable', installMode: 'copy', receipt: null, counts, changes: [] })
  assert.deepEqual(leaked.agentsMd, { status: 'blocked', path: 'AGENTS.md', pointer, note: 'stack source check failed' })
  assert.deepEqual(leaked.kit, { status: 'skipped', kitLockPresent: false, detail: 'skipped due to source check failure' })
  assert.deepEqual([...new Set(leaked.issues.map((i) => `${i.step}/${i.kind}`))], ['source/leak'])
})

test('runAdopt plans, applies, checks and names every state', () => {
  const target = join(tmp(), 'My Project')
  const noKit = 'no --kit provided; pass --kit <path-to-siso-ecosystem> to also stamp and verify Agent Kit (siso-kit)'
  const dry = runAdopt({ target, dryRun: true })
  assert.deepEqual([dry.ok, dry.stack.status, dry.stack.receipt, dry.agentsMd.status, dry.kit], [true, 'create', null, 'create',
    { status: 'skipped', kitLockPresent: false, detail: noKit }])
  assert.ok(dry.stack.counts.create > 3 && dry.stack.changes.length === dry.stack.counts.create)
  assert.deepEqual(Object.keys(dry.stack.changes[0] ?? {}), ['kind', 'path'])
  const checked = runAdopt({ target, check: true })
  assert.deepEqual([checked.exitCode, checked.stack.status], [1, 'missing'])
  assert.deepEqual(checked.issues[0], { step: 'stack', kind: 'missing', path: '.siso/portable', message: 'missing install receipt in .siso/portable' })
  assert.deepEqual(checked.issues[1], { step: 'stack', kind: 'missing', path: `.siso/portable/${dry.stack.changes[0]?.path}`, message: 'create' })
  assert.equal(existsSync(target), false)
  const made = runAdopt({ target })
  assert.deepEqual([made.stack.status, made.agentsMd.status], ['created', 'created'])
  assert.equal(typeof made.stack.receipt, 'string')
  const again = runAdopt({ target })
  assert.deepEqual([again.stack.status, again.agentsMd.status, again.stack.counts.create], ['unchanged', 'unchanged', 0])
  assert.equal(runAdopt({ target, check: true }).stack.status, 'unchanged')
  assert.equal(runAdopt({ target, dryRun: true }).stack.status, 'unchanged')
  const receipt = join(target, '.siso/portable', made.stack.receipt ?? '')
  writeFileSync(receipt, readFileSync(receipt, 'utf8') + '\n')
  const drift = runAdopt({ target, check: true })
  assert.deepEqual([drift.stack.status, drift.issues], ['drift', [{ step: 'stack', kind: 'drift', path: `.siso/portable/${made.stack.receipt}`,
    message: 'install receipt does not match current stack inventory' }]])
  assert.equal(runAdopt({ target }).stack.status, 'updated')
  writeFileSync(join(target, '.siso/portable/AGENTS.stack.md'), 'edited by hand')
  const edited = runAdopt({ target, dryRun: true })
  assert.equal(edited.stack.status, 'conflict')
  assert.deepEqual(edited.issues.map((i) => [i.step, i.kind, i.path]), [['stack', 'conflict', '.siso/portable/AGENTS.stack.md']])
  put(join(target, '.siso/portable'), made.stack.receipt ?? '', 'junk')
  const broken = runAdopt({ target, dryRun: true })
  assert.deepEqual([broken.stack.status, broken.stack.counts, broken.issues[0]?.path], ['conflict', counts, '.siso/portable'])
})

test('runAdopt reports the kit step', () => {
  const target = put(tmp(), 'kit.lock', '{"params":{"guide":"own"}}')
  assert.equal(runAdopt({ target, dryRun: true }).kit.detail, 'kit.lock found; pass --kit <path-to-siso-ecosystem> to sync and doctor it')
  const empty = tmp()
  const gone = runAdopt({ target: tmp(), kit: empty })
  const cli = join(empty, 'bin', 'siso-kit.ts')
  assert.deepEqual([gone.kit, gone.issues], [{ status: 'error', kitPath: empty, kitLockPresent: false, name: gone.kit.name, role: 'client',
    detail: `missing siso-kit CLI at ${cli}` }, [{ step: 'kit', kind: 'error', path: cli, message: `missing siso-kit CLI at ${cli}` }]])
  const k = kit()
  k.answer({ doctor: clean })
  const dry = runAdopt({ target: tmp(), kit: k.dir, dryRun: true, name: 'demo', role: 'pack', skills: ['s'] })
  assert.deepEqual(dry.kit, { status: 'init', kitPath: k.dir, kitLockPresent: false, name: 'demo', role: 'pack', skills: ['s'],
    detail: 'would run siso-kit init --name demo --role pack --skills s' })
  const made = runAdopt({ target: tmp(), kit: k.dir, name: 'demo', noGit: true })
  assert.deepEqual([made.ok, made.kit.status, made.kit.kitLockPresent], [true, 'initialized', true])
})
