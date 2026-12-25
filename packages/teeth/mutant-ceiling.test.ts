// A mistake that starts processes without end is ended within seconds, with all it started, and is caught only because the clean code stays
// below. The one in here is a shell script that starts itself twice; it stops by itself at 300, so that without a ceiling it can be watched.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { git, makeTmp, put } from '../../test-support/harness.ts'
import { afterCrowd, formatReport, runGroup, type Report, type RunResult } from './diff-mutants.ts'
import { ceilingOver, CEILING, everyProcess, fromPs, fromStat, ofRun, refused, type Seen } from './mutant-ceiling.ts'

const CLI = resolve(import.meta.dirname, '../../bin/siso-diff-mutants.ts'), STOP = 300
/** `$1` generations below it, `$2` a folder with a file for each that ran. */
const FAMILY = [`[ "$(ls "$2" | wc -l)" -ge ${STOP} ] && exec sleep 3`, ': > "$2/$$"', '[ "$1" -le 0 ] && exit 0', 'sleep 0.2',
  'sh "$0" $(($1 - 1)) "$2" &', 'sh "$0" $(($1 - 1)) "$2" &', 'wait']
const left = (name: string): string => spawnSync('pgrep', ['-f', name], { encoding: 'utf8' }).stdout

test('the clock alone: a family without its check runs away; with a ceiling all of it is gone within seconds', async (t) => {
  const dir = makeTmp(t, 'crowd'), script = join(dir, 'family.sh'), clean = join(dir, 'clean.sh')
  writeFileSync(script, FAMILY.toSpliced(2, 1).join('\n')); writeFileSync(clean, FAMILY.join('\n'))
  const run = async (file: string, name: string, ceiling: typeof CEILING | null): Promise<RunResult & { ran: number }> => {
    const seen = join(dir, name); mkdirSync(seen)
    const r = await runGroup(['sh', file, '2', seen], dir, process.env, 60_000, false, undefined, ceiling)
    return { ...r, ran: readdirSync(seen).length }
  }
  const small = { processes: 40, tasks: 1000 }, over = await run(script, 'over', small)
  assert.deepEqual([over.crowded, over.code, over.timedOut], [true, null, false]); assert.ok(over.ran < STOP, `${over.ran} ran`)
  assert.equal(left(script), '', 'nothing of it is left')
  const free = await run(script, 'free', null), same = await run(clean, 'same', small)
  assert.ok(free.ran >= STOP && (free.most?.processes ?? 0) > 150, `without a ceiling ${free.ran} ran, ${free.most?.processes} at once`)
  assert.deepEqual([same.code, same.crowded, same.ran], [0, false, 7])
})

test('the tool: the mistake that takes the check away is caught as crowded, and a test that rightly starts many stays green', (t) => {
  const repo = makeTmp(t, 'crowd-repo')
  git(repo, 'init', '-q', '.'); put(repo, { 'package.json': { name: 'crowd', type: 'module', private: true } })
  git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'one')
  put(repo, {
    'src/family.ts': ['export const family = (lines: string[]): string => {', `  const script = ${JSON.stringify(FAMILY.slice(0, 2))}`,
      `  script.push(${JSON.stringify(FAMILY[2])})`, "  return [...script, ...lines].join('\\n')", '}',
      'export const seen = (n: number): number => n + 1', ''].join('\n'),
    'src/family.test.ts': ["import assert from 'node:assert/strict'", "import { spawn, spawnSync } from 'node:child_process'",
      "import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs'", "import { tmpdir } from 'node:os'", "import { join } from 'node:path'",
      "import { test } from 'node:test'", "import { family, seen } from './family.ts'", "test('family', () => {",
      "  const dir = mkdtempSync(join(tmpdir(), 'family-')), ran = join(dir, 'ran'); mkdirSync(ran)",
      `  writeFileSync(join(dir, 'f.sh'), family(${JSON.stringify(FAMILY.slice(3))}))`,
      "  assert.equal(spawnSync('sh', [join(dir, 'f.sh'), '1', ran]).status, 0); assert.equal(readdirSync(ran).length, 3)", '})',
      "test('many at once, and rightly', async () => {", '  seen(1)',
      "  const all = Array.from({ length: 60 }, () => new Promise((done) => { spawn('sleep', ['1']).on('exit', done) }))",
      '  assert.deepEqual([...new Set(await Promise.all(all))], [0])', '})', ''].join('\n'),
  })
  git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'two')
  const r = spawnSync(process.execPath, [CLI, '--repo', repo, '--base', 'HEAD~1', '--jobs', '1', '--json'], { encoding: 'utf8' })
  const report: Report = JSON.parse(r.stdout), text = formatReport(report).join('\n')
  assert.match(text, /CROWDED +src\/family\.ts:3 .*started processes without end, and the same tests finished without it/)
  assert.match(text, /SURVIVED +src\/family\.ts:6 /)
  const { crowded, killed } = report.counts
  assert.equal(crowded, 1); assert.equal(report.score, Math.round(((crowded + killed) / report.mutants.length) * 1000) / 10, text)
})

test('over the ceiling is no verdict when the clean code goes over too, or is red', async () => {
  const ran = (r: Partial<RunResult>) => (): Promise<RunResult> => Promise.resolve({ code: 0, timedOut: false, ms: 1, tail: '', ...r })
  const said = await Promise.all([ran({}), ran({ code: null, crowded: true }), ran({ code: 1 })].map(async (r) => (await afterCrowd(r)).status))
  assert.deepEqual(said, ['crowded', 'infra', 'infra'])
  assert.deepEqual(ceilingOver({ processes: 3, tasks: 30 }), CEILING)
  assert.deepEqual(ceilingOver({ processes: 100, tasks: 1000 }), { processes: 400, tasks: 4000 })
  assert.deepEqual([refused({ code: 1, tail: 'Error: spawn sh EAGAIN' }), refused({ code: 1, tail: 'sh: fork: retry: Resource temporarily unavailable' }),
    refused({ code: 0, tail: 'EAGAIN' }), refused({ code: 1, tail: 'AssertionError' })], [true, true, false, false])
})

test('what belongs to a run: its children, their groups, one that left the group and lost its parent, never a later process with that number', async () => {
  const p = (pid: number, parent: number, group: number, born = 'a'): Seen => ({ pid, parent, group, tasks: 1, born })
  const all = [p(1, 0, 1), p(10, 1, 10), p(11, 10, 10), p(12, 11, 12), p(13, 1, 12), p(20, 1, 20), p(21, 20, 20), p(30, 1, 30, 'late')]
  assert.deepEqual([...ofRun(all, 10, new Map()).keys()].toSorted((a, b) => a - b), [10, 11, 12, 13])
  assert.deepEqual([...ofRun(all, 10, new Map([[20, 'a'], [30, 'early']])).keys()].toSorted((a, b) => a - b), [10, 11, 12, 13, 20, 21])
  assert.deepEqual(fromStat(7, '7 (a) b (c)) S 1 5 5 0 -1 0 0 0 0 0 0 0 0 0 20 0 11 0 777 1'), { pid: 7, parent: 1, group: 5, tasks: 11, born: '777' })
  assert.deepEqual(fromPs('  7     1     5 Fri Dec 25 01:00:00 2026    \n\n'), [{ pid: 7, parent: 1, group: 5, tasks: 1, born: 'Fri Dec 25 01:00:00 2026' }])
  const me = (await everyProcess())?.find((q) => q.pid === process.pid)
  assert.equal(me?.parent, process.ppid); assert.ok((me?.tasks ?? 0) >= 1 && me?.born !== '')
})
