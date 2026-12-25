// Exact reports and on-disk effects of bin-sync and its command.
import test from 'node:test'
import assert from 'node:assert/strict'
import { syncBuiltinESMExports } from 'node:module'
import fs, { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { MANAGED_MARKER, runBinSync } from '../src/bin-sync.ts'
import { main as syncMain, META } from '../bin/siso-bin-sync.ts'
import { capture, timeless, tmp } from './rest-capture.ts'

function repo() {
  const root = tmp()
  mkdirSync(join(root, 'bin/sub'), { recursive: true })
  const files = ['a.ts', 'b.mjs', 'c.js', 'd.py', 'e.sh', 'f', 'g-plain', '.hidden', 'x.c', 'x.h', 'x.md', 'x.json', 'y.test.ts']
  for (const f of files) writeFileSync(join(root, 'bin', f), 'x')
  chmodSync(join(root, 'bin/f'), 0o700)
  chmodSync(join(root, 'bin/g-plain'), 0o644)
  return root
}
const shim = (source: string, exec: string) => `#!/usr/bin/env bash\n${MANAGED_MARKER}\n# source: ${source}\n${exec} "$@"\n`
const kinds = (rep: ReturnType<typeof runBinSync>) => rep.actions.map((a) => `${a.kind} ${a.name}`)

test('bin-sync plans without touching disk, then writes exact shims', () => {
  const root = repo()
  const targetDir = join(tmp(), 'bin')
  const names = ['a', 'b', 'c', 'd', 'e', 'f']
  const dry = runBinSync({ targetDir, sourceRepo: root })
  assert.equal(existsSync(targetDir), false)
  const counts = { total: 6, created: 6, updated: 0, unchanged: 0, repairedDangling: 0, skippedUnmanaged: 0, prunedBak: 0, prunedDangling: 0 }
  const sources = ['a.ts', 'b.mjs', 'c.js', 'd.py', 'e.sh', 'f'].map((f) => join(root, 'bin', f))
  const actions = names.map((name, i) => ({ name, targetPath: join(targetDir, name), sourcePath: sources[i], kind: 'create', applied: false }))
  assert.deepEqual(timeless(dry), {
    schema: 'siso.cast-abi/1', ok: true, exitCode: 0, scriptId: 'siso-bin-sync', mode: 'dry-run', targetDir,
    counts: { ...counts, pendingChanges: 6 }, actions, tokens: 0, costUsd: 0,
  })
  const applied = runBinSync({ targetDir, sourceRepo: root, apply: true })
  assert.deepEqual([applied.mode, applied.counts], ['apply', { ...counts, pendingChanges: 0 }])
  assert.equal(applied.actions[0]?.applied, true)
  const node = (i: number) => shim(sources[i] ?? '', `exec node --no-warnings=ExperimentalWarning "${sources[i]}"`)
  const read = (n: string) => readFileSync(join(targetDir, n), 'utf8')
  assert.deepEqual(names.map(read), [node(0), node(1), node(2), shim(sources[3] ?? '', `exec python3 "${sources[3]}"`),
    shim(sources[4] ?? '', `exec "${sources[4]}"`), shim(sources[5] ?? '', `exec "${sources[5]}"`)])
  assert.equal(statSync(join(targetDir, 'a')).mode & 0o777, 0o755)
  const again = runBinSync({ targetDir, sourceRepo: root, apply: true })
  assert.deepEqual([again.counts.unchanged, again.actions[0]?.kind, again.actions[0]?.applied], [6, 'unchanged', false])
})

test('bin-sync updates its own shims, repairs broken links and leaves everything else alone', () => {
  const root = repo()
  const targetDir = tmp()
  writeFileSync(join(targetDir, 'a'), `${MANAGED_MARKER}\nold`, { mode: 0o600 })
  symlinkSync(join(targetDir, 'nowhere'), join(targetDir, 'b'))
  writeFileSync(join(targetDir, 'c'), 'mine')
  mkdirSync(join(targetDir, 'd'))
  writeFileSync(join(targetDir, 'real'), 'mine too')
  symlinkSync(join(targetDir, 'real'), join(targetDir, 'e'))
  const want = ['update a', 'repair-dangling b', 'skip-unmanaged c', 'skip-unmanaged d', 'skip-unmanaged e', 'create f']
  const dry = runBinSync({ targetDir, sourceRepo: root })
  assert.deepEqual([kinds(dry), dry.counts.pendingChanges], [want, 3])
  assert.equal(readFileSync(join(targetDir, 'a'), 'utf8'), `${MANAGED_MARKER}\nold`)
  assert.equal(lstatSync(join(targetDir, 'b')).isSymbolicLink(), true)
  const rep = runBinSync({ targetDir, sourceRepo: root, apply: true })
  assert.deepEqual(kinds(rep), want)
  assert.equal(rep.actions[1]?.reason, 'replaced dangling symlink')
  assert.deepEqual([rep.actions[2]?.reason, rep.actions[2]?.applied], ['existing unmanaged binary preserved', false])
  assert.deepEqual([rep.counts.updated, rep.counts.repairedDangling, rep.counts.skippedUnmanaged, rep.counts.created], [1, 1, 3, 1])
  assert.equal(statSync(join(targetDir, 'a')).mode & 0o777, 0o755)
  assert.equal(statSync(join(targetDir, 'b')).mode & 0o777, 0o755)
  assert.equal(lstatSync(join(targetDir, 'b')).isFile(), true)
  assert.equal(readFileSync(join(targetDir, 'c'), 'utf8'), 'mine')
  assert.equal(readFileSync(join(targetDir, 'real'), 'utf8'), 'mine too')
})

test('bin-sync merges repos first-wins, escapes quotes and accepts a bin folder or a relative path', () => {
  const first = tmp()
  writeFileSync(join(first, 'say"it.ts'), 'x')
  writeFileSync(join(first, 'dup.ts'), 'x')
  const second = tmp()
  writeFileSync(join(second, 'dup.py'), 'x')
  writeFileSync(join(second, 'more.py'), 'x')
  writeFileSync(join(second, 'bin'), 'not a folder') // a file called bin is just another candidate
  const targetDir = tmp()
  const rep = runBinSync({ targetDir, sourceRepo: relative(process.cwd(), first), extraRepos: [second, join(first, 'absent')], apply: true })
  assert.deepEqual(rep.actions.map((a) => a.sourcePath), [join(first, 'dup.ts'), join(first, 'say"it.ts'), join(second, 'more.py')])
  const source = join(first, 'say"it.ts')
  assert.equal(readFileSync(join(targetDir, 'say"it'), 'utf8'),
    shim(source, `exec node --no-warnings=ExperimentalWarning "${source.replace('"', '\\"')}"`))
})

test('pruning removes retired shims always, and backups and dead links only on request', () => {
  const targetDir = tmp()
  const gone = join(targetDir, 'gone.ts')
  writeFileSync(join(targetDir, 'retired'), shim(gone, 'exec'))
  writeFileSync(join(targetDir, 'live'), shim(join(targetDir, 'here'), 'exec'))
  writeFileSync(join(targetDir, 'here'), `text\n# source: ${gone}\n`)
  writeFileSync(join(targetDir, 'quoted'), `echo\n${shim(gone, 'exec').replace('#!/usr/bin/env bash\n', ' ')}`)
  const baks = ['o.BAK', 'p.bak-1', 'q.bak.2', 'r.bak_3']
  for (const f of [...baks, 's.bakery', 't.bak9']) writeFileSync(join(targetDir, f), 'old')
  mkdirSync(join(targetDir, 'folder.bak'))
  symlinkSync(join(targetDir, 'nowhere'), join(targetDir, 'u-dead'))
  symlinkSync(join(targetDir, 'here'), join(targetDir, 'v-alive'))
  const empty = tmp()
  const row = (name: string, kind: string, reason: string, applied: boolean) => ({ name, targetPath: join(targetDir, name), kind, applied, reason })
  const retired = (applied: boolean) => row('retired', 'prune-dangling', 'managed shim whose source is gone', applied)
  assert.deepEqual(runBinSync({ targetDir, sourceRepo: empty }).actions, [retired(false)])
  const all = (applied: boolean) => [
    ...baks.map((n) => row(n, 'prune-bak', 'stale .bak litter file', applied)), retired(applied),
    row('u-dead', 'prune-dangling', 'dangling symlink', applied),
  ]
  const dry = runBinSync({ targetDir, sourceRepo: empty, pruneBak: true })
  assert.deepEqual(dry.actions, all(false))
  assert.deepEqual([dry.counts.prunedBak, dry.counts.prunedDangling, dry.counts.pendingChanges], [4, 2, 6])
  for (const n of [...baks, 'retired']) assert.equal(existsSync(join(targetDir, n)), true, n)
  assert.equal(lstatSync(join(targetDir, 'u-dead')).isSymbolicLink(), true)
  assert.deepEqual(runBinSync({ targetDir, sourceRepo: empty, apply: true }).actions, [retired(true)])
  assert.equal(existsSync(join(targetDir, 'retired')), false)
  writeFileSync(join(targetDir, 'retired'), shim(gone, 'exec'))
  assert.deepEqual(runBinSync({ targetDir, sourceRepo: empty, pruneBak: true, apply: true }).actions, all(true))
  for (const n of [...baks, 'retired']) assert.equal(existsSync(join(targetDir, n)), false, n)
  assert.equal(lstatSync(join(targetDir, 'u-dead'), { throwIfNoEntry: false }), undefined)
  for (const n of ['s.bakery', 't.bak9', 'folder.bak', 'v-alive', 'live', 'quoted']) assert.equal(existsSync(join(targetDir, n)), true, n)
})

test('bin-sync CLI: meta, flags, text and self-test', () => {
  const run = (argv: string[]) => capture(() => syncMain(argv))
  for (const argv of [['--help'], ['-h'], ['--schema']]) assert.deepEqual([run(argv).value, run(argv).out], [0, `${JSON.stringify(META)}\n`])
  assert.deepEqual(JSON.parse(JSON.stringify(META)), {
    schema: 'siso.cast-abi/1', abi: 'siso.cast-abi/1', id: 'siso-bin-sync', title: 'Idempotent SISO Bin Shim Sync',
    description: 'Idempotently creates executable shims in ~/.local/bin without clobbering unrelated user binaries.',
    tier: 'T0-cantrip', tokens: 0, costUsd: 0, exitCodes: { 0: 'pass', 1: 'domain-fail', 2: 'usage-error' },
    inputs: {
      'target-dir': { type: 'path', default: '~/.local/bin', allowAbsolute: true, description: 'Destination bin directory' },
      'source-repo': { type: 'path', allowAbsolute: true, description: 'Primary repo containing bin/' },
      'extra-repo': { type: 'path', allowAbsolute: true, description: 'Optional extra repo containing bin/' },
      apply: { type: 'boolean', default: false, description: 'Write shims (default is dry-run)' },
      'dry-run': { type: 'boolean', default: true, description: 'Plan changes without mutating disk' },
      'prune-bak': { type: 'boolean', default: false, description: 'Prune *.bak* files and dangling symlinks' },
    },
  })
  const bad = run(['--x'])
  assert.deepEqual([bad.value, bad.out, bad.err], [2, '', 'siso-bin-sync: unknown arg --x\n'])
  const src = tmp()
  writeFileSync(join(src, 'one.sh'), 'x')
  const extra = tmp()
  writeFileSync(join(extra, 'two.sh'), 'x')
  const targetDir = tmp()
  writeFileSync(join(targetDir, 'two'), 'mine')
  writeFileSync(join(targetDir, 'z.bak'), 'old')
  const row = (kind: string, name: string, why = '') => `${kind.padEnd(16)} ${name}${why}\n`
  const skipped = row('skip-unmanaged', 'two', ' (existing unmanaged binary preserved)')
  const summary = (mode: string, created: number, pruned: number) =>
    `siso-bin-sync (${mode}): created=${created} updated=0 unchanged=0 skipped=1 pruned=${pruned}\n`
  const flags = ['--target-dir', targetDir, '--source-repo', src, '--extra-repo', extra, '--extra-repo', '']
  const dry = run([...flags, '--apply', '--dry-run'])
  assert.deepEqual([dry.value, dry.out], [0, row('create', 'one') + skipped + summary('dry-run', 1, 0)])
  assert.equal(existsSync(join(targetDir, 'one')), false)
  const joined = [`--target-dir=${targetDir}`, `--source-repo=${src}`, `--extra-repo=${extra}`]
  const json = JSON.parse(run([...joined, '--json', '--prune-bak']).out)
  assert.deepEqual([json.mode, json.targetDir, json.counts.created, json.counts.prunedBak], ['dry-run', targetDir, 1, 1])
  const applied = run([...joined, '--apply', '--prune-bak'])
  assert.equal(applied.out, row('create', 'one') + skipped + row('prune-bak', 'z.bak', ' (stale .bak litter file)') + summary('apply', 1, 1))
  const self = run(['--self-test'])
  const rep = JSON.parse(self.out)
  assert.ok(rep.created > 5)
  assert.deepEqual([self.value, timeless(rep)], [0, {
    schema: 'siso.cast-abi/1', ok: true, exitCode: 0, dryDidNotMutate: true, userPreserved: true, cleaned: true, idempotent: true,
    created: rep.created, skippedUnmanaged: 1, tokens: 0, costUsd: 0,
  }])
})

test('an unreadable existing binary is preserved, and the self-test detects a lost override', (t) => {
  const targetDir = tmp()
  const existing = join(targetDir, 'a')
  writeFileSync(existing, 'unmanaged')
  const read = fs.readFileSync
  const fault = t.mock.method(fs, 'readFileSync', (path: fs.PathOrFileDescriptor, options?: Parameters<typeof read>[1]) => {
    if (path === existing) throw new Error('read denied')
    if (String(path).endsWith('/siso-cast')) return 'overwritten'
    return read(path, options)
  })
  syncBuiltinESMExports()
  try {
    const report = runBinSync({ sourceRepo: repo(), targetDir, apply: true })
    assert.ok(kinds(report).includes('skip-unmanaged a'))
    assert.equal(read(existing, 'utf8'), 'unmanaged')
    const self = capture(() => syncMain(['--self-test']))
    assert.equal(self.value, 1)
    assert.equal(JSON.parse(self.out).userPreserved, false)
  } finally { fault.mock.restore(); syncBuiltinESMExports() }
})
