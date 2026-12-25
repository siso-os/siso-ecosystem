// Which test files does the wall break? A test that writes to the home folder is green for its author and red behind the wall, and then the
// next change that is measured with it is thrown out. `--behind-wall --base REF` runs the test files a change touches behind the wall, in the
// author's own pull request; `--behind-wall --all [--shard I/N]` runs every one. The code is unchanged: this judges tests, no mistake.
import { cpSync, existsSync, mkdtempSync, readdirSync, statSync, symlinkSync } from 'node:fs'
import { availableParallelism, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { inShard, mapBounded, parseShard } from '../contract/contract.api.ts'
import { DEFAULT_GLOBS, discover } from '../testloop/index.ts'
import { removeCopy } from '../truth/index.ts'
import { copyOfHead, runGroup, type CliIo, type RunResult } from './diff-mutants.ts'
import { findWall, judge, NO_WALL, WALL_RULE, walled } from './mutant-wall.ts'
import { gitRead } from '../host/index.ts'

const sizeOf = (dir: string): number => readdirSync(dir, { recursive: true, withFileTypes: true })
  .reduce((n, f) => n + (f.isFile() ? statSync(join(f.parentPath, f.name)).size : 0), 0)

/** 0 when the wall breaks none of them, 1 when it does, 2 on a usage error or without a wall. A file red without it is another check's. */
export async function wallTestsMain(argv: readonly string[], io: CliIo, env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const no = (why: string): number => { io.err(`behind-wall: ${why}`); return 2 }
  let v
  try {
    v = parseArgs({ args: argv.filter((a) => a !== '--behind-wall'), options: {
      base: { type: 'string' }, all: { type: 'boolean' }, repo: { type: 'string' }, shard: { type: 'string' } } }).values
  } catch (e) { return no(e instanceof Error ? e.message : String(e)) }
  const repo = resolve(v.repo ?? '.'), shard = parseShard(v.shard ?? '1/1')
  const wall = findWall({ ...env, RUNNER_ENVIRONMENT: '' })
  if ((v.base === undefined) === (v.all !== true) || shard === null) return no('give --base REF or --all, and --shard as I/N')
  if (wall === null) return no(NO_WALL)
  const diff = v.base === undefined ? null : gitRead(repo, ['diff', '--name-only', '-z', '--diff-filter=d', `${v.base}...HEAD`])
  if (diff !== null && diff.status !== 0) return no(`no diff from ${v.base ?? ''}`)
  const changed = diff === null ? null : new Set(diff.out.toString('utf8').split('\0'))
  if (changed !== null && ![...changed].some((f) => f.endsWith('.test.ts'))) { io.out('behind-wall: the change touches no test file'); return 0 }
  const made: string[] = [], folder = (): string => { const d = mkdtempSync(join(tmpdir(), 'siso-diff-mutants-')); made.push(d); return d }
  try {
    const dir = folder(), cache = { dir: folder(), filled: false }, started = performance.now()
    copyOfHead(repo, dir)
    if (existsSync(join(repo, 'node_modules'))) symlinkSync(join(repo, 'node_modules'), join(dir, 'node_modules'), 'dir')
    const files = inShard(discover(dir, DEFAULT_GLOBS).filter((f) => changed === null || changed.has(f)), shard)
    const { NODE_TEST_CONTEXT: _parent, ...clean } = env, read = [repo, join(repo, 'node_modules')], limit = 300_000
    const said = await mapBounded(files, Math.max(2, availableParallelism() - 1), (file) => {
      const cmd = [process.execPath, '--test', '--test-reporter=tap', file]
      const on = (): Promise<RunResult> => walled(wall, cmd, dir, clean, [dir], read, cache, (w) => runGroup(w.argv, dir, w.env, limit))
      return judge(file, on, () => runGroup(cmd, dir, clean, limit))
    })
    const secs = Math.round((performance.now() - started) / 1000), at = performance.now()
    cpSync(cache.dir, folder(), { recursive: true })
    const copy = Math.round(performance.now() - at), broken = said.filter((s) => s.said === 'the wall breaks it')
    io.out(`behind-wall: ${files.length} test file(s), ${wall}, ${secs} s; the wall breaks ${broken.length}; `
      + `their cache holds ${(sizeOf(cache.dir) / 1e6).toFixed(1)} MB, a copy of it takes ${copy} ms`)
    for (const s of said) if (s.said !== 'green') io.out(`  ${s.said}: ${s.file}  ${s.why.trim().replaceAll('\n', '\n      ')}`)
    if (broken.length > 0) io.out(WALL_RULE)
    return broken.length === 0 ? 0 : 1
  } finally { for (const d of made) removeCopy(d) }
}
