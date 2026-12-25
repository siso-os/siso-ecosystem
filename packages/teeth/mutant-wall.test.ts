// A planted mistake that deletes far above its own folder: what is outside is still there, its copy is made new, the next mistake is judged fairly.
// macOS puts no second wall inside the first, so there these tests are red when the tool measures its own wall; on Linux they are not.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { git, makeTmp, put } from '../../test-support/harness.ts'
import { behind, findWall, formatReport, NO_WALL, walled, wallFailed, type Report } from './mutants.api.ts'

const CLI = resolve(import.meta.dirname, '../../bin/siso-diff-mutants.ts')

/** A repo whose newest commit adds `files`. */
const change = (t: Parameters<typeof makeTmp>[0], files: Readonly<Record<string, string>>): string => {
  const repo = makeTmp(t, 'wall-repo')
  git(repo, 'init', '-q', '.'); put(repo, { 'package.json': { name: 'wall', type: 'module', private: true } })
  git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'one'); put(repo, files); git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'two')
  return repo
}

test('a mistake that deletes two folders above its own reaches nothing outside, and the next one gets a new copy', (t) => {
  const top = makeTmp(t, 'wall'), tmp = join(top, 'tmp'), work = join(tmp, 'scratch', 'work') // the mistake deletes `tmp`, where the copies are too
  mkdirSync(join(tmp, 'kept'), { recursive: true }); writeFileSync(join(tmp, 'kept', 'file'), 'x')
  const repo = change(t, {
    'src/clear.ts': ["import { rmSync } from 'node:fs'", "import { resolve } from 'node:path'", 'export const clear = (work: string, one: number): void => {',
      '  const up = one - one', "  rmSync(resolve(work, '../'.repeat(up)), { recursive: true, force: true })", '}',
      'export const empty = (one: number): void => {', '  const up = one - one', // its mistake deletes the copy it is planted in
      "  rmSync(resolve('.out/made', '../'.repeat(up)), { recursive: true, force: true })", '}',
      'export const seen = (n: number): number => n + 1', ''].join('\n'),
    'src/clear.test.ts': ["import assert from 'node:assert/strict'", "import { existsSync } from 'node:fs'", "import { test } from 'node:test'",
      "import { clear, empty, seen } from './clear.ts'",
      `test('clear', () => { clear(${JSON.stringify(work)}, 1); assert.ok(existsSync('src/clear.test.ts')) })`,
      "test('empty', () => { empty(1); assert.ok(existsSync('src/clear.test.ts')) })",
      "test('seen', () => { seen(1) })", ''].join('\n'),
  })
  const r = spawnSync(process.execPath, [CLI, '--repo', repo, '--base', 'HEAD~1', '--jobs', '1', '--json'],
    { encoding: 'utf8', env: { ...process.env, TMPDIR: tmp } })
  // Its stderr stays out of the message: a tool that writes into a copy that is gone says ENOENT, which reads as a broken machine.
  assert.equal(r.status, 1, 'the tool ends with a report, one survivor in it')
  const report: Report = JSON.parse(r.stdout), said = new Map(report.mutants.map((m) => [m.line, m.status]))
  assert.deepEqual([said.get(4), said.get(8), said.get(11)], ['killed', 'killed', 'survived'], r.stdout)
  assert.ok(existsSync(join(tmp, 'kept', 'file')), 'the file outside is still there')
  assert.match(formatReport(report).join('\n'), /\nbaseline: 1 test file\(s\) green in \d+ ms; wall: (?:bubblewrap|sandbox-exec)\n/)
})

test('behind the wall: its copy and its temp folder can be written, a folder beside them and a process outside are out of reach', async (t) => {
  const top = makeTmp(t, 'wall-reach'), own = join(top, 'own'), beside = join(top, 'beside'), other = spawn('sleep', ['60'])
  t.after(() => { other.kill() })
  const cache = { dir: join(top, 'cache'), filled: false }
  mkdirSync(own); mkdirSync(beside); mkdirSync(cache.dir); writeFileSync(join(beside, 'kept'), '')
  const kind = findWall({})
  assert.ok(kind !== null)
  const tries = `const { mkdtempSync, readFileSync, writeFileSync } = require('node:fs'), can = (f) => { try { f(); return 1 } catch { return 0 } }
    console.log([() => writeFileSync('in', ''), () => mkdtempSync(process.env.TMPDIR + '/x'), () => writeFileSync(${JSON.stringify(join(beside, 'out'))}, ''),
      () => process.kill(${other.pid}), () => readFileSync(${JSON.stringify(join(beside, 'kept'))})].map(can).join(''))`
  const out = await walled(kind, [process.execPath, '-e', tries], own, process.env, [own], [top], cache, (w) => {
    const [cmd = '', ...args] = w.argv
    return Promise.resolve(spawnSync(cmd, args, { cwd: own, env: w.env, encoding: 'utf8' }))
  })
  assert.equal(out.stdout, '11001\n', out.stderr)
  // The tool started in there finds no second wall, and may go on for it is behind this one: only when it was told so, and the home folder says so too.
  const again = `import { findWall } from ${JSON.stringify(join(import.meta.dirname, 'mutant-wall.ts'))}
    delete process.env.RUNNER_ENVIRONMENT
    const none = () => false, { SISO_MUTANT_WALL: _told, ...untold } = process.env, said = [findWall(process.env, none), findWall(untold, none)]
    process.env.HOME = process.cwd()
    console.log(JSON.stringify([...said, findWall(process.env, none)]))`
  const nested = await walled(kind, [process.execPath, '--input-type=module', '-e', again], own, process.env, [own], [top], cache, (w) => {
    const [cmd = '', ...args] = w.argv
    return Promise.resolve(spawnSync(cmd, args, { cwd: own, env: w.env, encoding: 'utf8' }))
  })
  assert.equal(nested.stdout, '["outer",null,null]\n', nested.stderr)
  assert.deepEqual([existsSync(join(own, 'in')), existsSync(join(beside, 'out')), other.exitCode, other.signalCode], [true, false, null, null])
})

test('the cache: the baseline fills it, each run after it reads a copy, and what one run leaves in its copy no other sees', async (t) => {
  const top = makeTmp(t, 'wall-cache'), own = join(top, 'own'), cache = { dir: join(top, 'cache'), filled: false }, kind = findWall({})
  mkdirSync(own); mkdirSync(cache.dir)
  const add = (word: string): Promise<string> => {
    const sh = `printf ${word} >> "$XDG_CACHE_HOME/f"; cat "$XDG_CACHE_HOME"/*`
    return walled(kind ?? 'none', ['/bin/sh', '-c', sh], own, process.env, [own], [top], cache, (w) => {
      const [cmd = '', ...args] = w.argv
      return Promise.resolve(spawnSync(cmd, args, { cwd: own, env: w.env, encoding: 'utf8' }).stdout)
    })
  }
  const first = await add('clean')
  cache.filled = true
  assert.deepEqual([first, await add('+one'), await add('+two'), readFileSync(join(cache.dir, 'f'), 'utf8')], ['clean', 'clean+one', 'clean+two', 'clean'])
})

test('the command on macOS: every write is refused but to the temp folder, the copy and the devices', (t) => {
  const own = realpathSync(makeTmp(t, 'wall-own')), tmp = realpathSync(makeTmp(t, 'wall-tmp'))
  assert.deepEqual(behind('sandbox-exec', ['node', 'x'], own, { A: 'b' }, tmp, [own], []), {
    argv: ['sandbox-exec', '-D', `OWN0=${tmp}`, '-D', `OWN1=${own}`, '-p', '(version 1)(allow default)(deny file-write*)(deny signal)'
      + '(allow signal (target same-sandbox))(allow file-write* (subpath "/dev")(subpath (param "OWN0"))(subpath (param "OWN1")))', 'node', 'x'],
    env: { A: 'b', TMPDIR: tmp, SISO_MUTANT_WALL: 'sandbox-exec' },
  })
  assert.deepEqual(behind('none', ['node'], own, { A: 'b' }, tmp, [own], []), { argv: ['node'], env: { A: 'b', TMPDIR: tmp } })
  assert.match(NO_WALL, /can delete whatever its code can delete\. Nothing was run: .*install bubblewrap$/)
})

test('without a wall nothing runs, except on a hosted runner; a wall that fails is no verdict', (t) => {
  const none = (): boolean => false, hosted = { RUNNER_ENVIRONMENT: 'github-hosted' }
  assert.deepEqual([findWall({}, none), findWall({ CI: 'true', RUNNER_ENVIRONMENT: 'self-hosted' }, none), findWall(hosted, none)], [null, null, 'none'])
  assert.deepEqual([findWall({}, () => true, 'linux'), findWall({}, () => true, 'darwin')], ['bubblewrap', 'sandbox-exec'])
  assert.deepEqual([wallFailed({ code: 1, tail: "bwrap: Can't mount" }), wallFailed({ code: 1, tail: 'TAP version 13\nbwrap: x' }),
    wallFailed({ code: 0, tail: 'bwrap: x' })], [true, false, false])

  const repo = change(t, { 'src/a.ts': 'export const a = (n: number): number => n + 1\n',
    'src/a.test.ts': "import { writeFileSync } from 'node:fs'\nimport { a } from './a.ts'\nwriteFileSync(process.env.RAN ?? '', String(a(1)))\n" })
  const bin = makeTmp(t, 'wall-bin'), ran = join(mkdtempSync(join(bin, 'ran-')), 'ran')
  const at = spawnSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' })
  symlinkSync(at.stdout.trim(), join(bin, 'git'))
  const { SISO_MUTANT_WALL: _behind, RUNNER_ENVIRONMENT: _runner, ...env } = process.env
  const r = spawnSync(process.execPath, [CLI, '--repo', repo, '--base', 'HEAD~1'],
    { encoding: 'utf8', env: { ...env, RAN: ran, PATH: [bin, dirname(process.execPath)].join(':') } })
  assert.deepEqual([r.status, r.stderr, existsSync(ran)], [2, `diff-mutants: ${NO_WALL}\n`, false])
})
