// A mistake that starts processes without end is ended within seconds, with all it started, and is caught only because the clean code stays
// below. The one in here is a shell script that starts itself twice; it stops by itself at 300, so that without a ceiling it can be watched.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { git, makeTmp, put } from '../../test-support/harness.ts'
import { afterOver, formatReport, runGroup, secondTry, type Report, type RunResult } from './diff-mutants.ts'
import {
  ceilingOver, CEILING, endAll, everyProcess, fromPs, fromStat, macLimit, ofRun, outOfMemory, refused, type Ceiling, type Seen
} from './mutant-ceiling.ts'
import { behind, walled } from './mutant-wall.ts'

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
  const small: Ceiling = { ...CEILING, processes: 40 }, over = await run(script, 'over', small)
  assert.deepEqual([over.over, over.code, over.timedOut], ['crowded', null, false]); assert.ok(over.ran < STOP, `${over.ran} ran`)
  assert.equal(left(script), '', 'nothing of it is left')
  const free = await run(script, 'free', null), same = await run(clean, 'same', small)
  assert.ok(free.ran >= STOP && (free.most?.processes ?? 0) > 150, `without a ceiling ${free.ran} ran, ${free.most?.processes} at once`)
  assert.deepEqual([same.code, same.over, same.ran], [0, null, 7])
})

test('the tool: the mistake that takes the check away is caught as crowded, and a test that rightly starts many stays green', (t) => {
  const repo = makeTmp(t, 'crowd-repo')
  git(repo, 'init', '-q', '.'); put(repo, { 'package.json': { name: 'crowd', type: 'module', private: true } })
  git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'one')
  put(repo, {
    'src/family.ts': ['export const family = (lines: string[]): string => {', `  const script = ${JSON.stringify(FAMILY.slice(0, 2))}`,
      `  script.push(${JSON.stringify(FAMILY[2])})`, "  return [...script, ...lines].join('\\n')", '}',
      'export const seen = (n: number): number => n + 1', ''].join('\n'),
    'src/grow.ts': ['export const grow = (all: unknown[] = []): number => {', '  let left = 3', '  while (left > 0) {', '    left--',
      '    all.push(new Array(100_000).fill(left))', '  }', '  return all.length', '}', ''].join('\n'),
    'src/refused.ts': ['export const refused = (n: number): number => {',
      "  if (n < 1) throw new Error('spawn sh EAGAIN')", '  return n', '}',
      ''].join('\n'),
    'src/refused.test.ts': ["import { test } from 'node:test'", "import { refused } from './refused.ts'",
      "test('refused', () => { refused(1) })", ''].join('\n'),
    'src/grow.test.ts': ["import assert from 'node:assert/strict'", "import { spawnSync } from 'node:child_process'", "import { test } from 'node:test'",
      "import { grow } from './grow.ts'", "test('grow', () => {",
      "  const r = spawnSync(process.execPath, ['--max-old-space-size=60', '-e', `(${grow})()`], { encoding: 'utf8' })",
      '  assert.equal(r.status, 0, r.stderr)', '})', ''].join('\n'),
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
  // Said first and in short: a log keeps only the first lines of a red test, and there the whole report hides this verdict.
  assert.equal(report.mutants.find((m) => m.file === 'src/grow.ts' && m.line === 4)?.status, 'bloated')
  assert.match(text, /BLOATED +src\/grow\.ts:4 .*took memory without end, and the same tests finished without it/)
  assert.match(text, /INFRA +src\/refused\.ts:2 /, 'the machine gave it no process: no verdict')
  const { crowded, bloated, killed } = report.counts
  assert.equal(crowded, 1); assert.ok(bloated >= 1)
  assert.equal(report.score, Math.round(((crowded + bloated + killed) / report.mutants.length) * 1000) / 10, text)
})

test('over the ceiling is no verdict when the clean code goes over too, or is red', async () => {
  const ran = (r: Partial<RunResult>) => (): Promise<RunResult> => Promise.resolve({ code: 0, timedOut: false, ms: 1, tail: '', ...r })
  const said = await Promise.all([ran({}), ran({ code: null, over: 'crowded' }), ran({ code: 1 })].map(async (r) => (await afterOver('crowded', r)).status))
  assert.deepEqual(said, ['crowded', 'infra', 'infra'])
  const slow = ran({ code: null, timedOut: true }), full = ran({ code: null, over: 'bloated' })
  const second = await Promise.all([[slow, ran({})], [slow, slow], [full, ran({})], [full, ran({ code: 1 })], [ran({ code: 1 }), ran({})]]
    .map(async ([mutated = slow, clean = slow]) => (await secondTry(mutated, clean, 1)).status))
  assert.deepEqual(second, ['hung', 'timeout', 'bloated', 'infra', 'killed'])
  assert.deepEqual(ceilingOver({ processes: 3, tasks: 30, bytes: 2e8 }), CEILING)
  assert.deepEqual(ceilingOver({ processes: 100, tasks: 1000, bytes: 1e9 }), { processes: 400, tasks: 4000, bytes: 4e9 })
  assert.deepEqual([refused({ code: 1, tail: 'Error: spawn sh EAGAIN' }), refused({ code: 1, tail: 'sh: fork: retry: Resource temporarily unavailable' }),
    refused({ code: 0, tail: 'EAGAIN' }), refused({ code: 1, tail: 'AssertionError' })], [true, true, false, false])
  const memory = ['RangeError: Failed to allocate memory', 'RangeError: Array buffer allocation failed',
     'FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory',
    'spawn ENOMEM', 'OSError: Cannot allocate memory', 'MemoryError', 'AssertionError: out of stock']
  assert.deepEqual(memory.map(outOfMemory), [true, true, true, true, true, true, false])
})

test('the end of a run: all of it is stopped until a look finds nobody new, and only then killed; what is no part of it is left alone', async () => {
  const p = (pid: number, parent: number, group: number): Seen => ({ pid, parent, group, tasks: 1, bytes: 0, born: 'a' })
  const looks = [[p(10, 1, 10), p(11, 10, 11), p(99, 1, 99)], [p(10, 1, 10), p(11, 10, 11), p(12, 11, 12), p(99, 1, 99)],
    [p(10, 1, 10), p(12, 1, 12), p(99, 1, 99)]], sent: string[] = [] // 12 loses its parent: only that it was known ties it to the run
  let at = 0
  await endAll(10, new Map(), () => Promise.resolve(looks[Math.min(at++, 2)] ?? []), (pid, name) => sent.push(`${name} ${pid}`) > 0)
  assert.deepEqual(sent, ['SIGSTOP 10', 'SIGSTOP 11', 'SIGSTOP 12', 'SIGKILL 10', 'SIGKILL 12'])
  assert.equal(at, 4)
})

test('memory without end: ended by the clock as `bloated`, and what V8 or the kernel refuses is that too, never an ordinary kill', async (t) => {
  const dir = makeTmp(t, 'bloat'), file = join(dir, 'grow.mjs'), end = join(dir, 'end')
  // It stops by itself at 800 MB, so that without a ceiling it can be watched.
  writeFileSync(file, `import { writeFileSync } from 'node:fs'\nconst all = []\nconst t = setInterval(() => {
    all.push(Buffer.alloc(20e6, 1)); if (all.length >= 40) { clearInterval(t); writeFileSync(${JSON.stringify(end)}, '') } }, 40)\n`)
  const run = (ceiling: Ceiling | null) => runGroup([process.execPath, file], dir, process.env, 60_000, false, undefined, ceiling)
  const over = await run({ ...CEILING, bytes: 4e8 })
  assert.deepEqual([over.over, over.code, existsSync(end)], ['bloated', null, false])
  const free = await run(null)
  assert.deepEqual([free.over, free.code, existsSync(end)], [null, 0, true]); assert.ok((free.most?.bytes ?? 0) > 6e8, `${free.most?.bytes}`)
  // The sentence comes after the first red line, and a trace longer than what is kept comes after the sentence.
  const said = (code: number): Promise<RunResult> => runGroup(['sh', '-c', `echo 'not ok 1 - x'; sleep 0.02; echo '  error: heap out of memory'
    i=0; while [ $i -lt 200 ]; do i=$((i+1)); echo '    at a line of the trace, and another one of them'; done; exit ${code}`], dir, process.env, 60_000, true)
  const [red, green] = [await said(1), await said(0)]
  assert.deepEqual([red.over, red.byWords, green.over, over.byWords], ['bloated', true, null, false])
  // A full machine lets it say so late. That is still no ordinary kill.
  const late = await runGroup(['sh', '-c',
    "echo 'not ok 1 - x'; sleep 0.4; echo '  error: heap out of memory'; echo '  ...'; exit 1"], dir, process.env, 60_000, true)
  assert.deepEqual([late.over, late.byWords], ['bloated', true])
  const slow = await runGroup(['sh', '-c', "echo 'not ok 1 - x'; exec sleep 30"], dir, process.env, 60_000, true)
  assert.deepEqual([slow.code, slow.over], [1, null]); assert.ok(slow.ms < 10_000, `${slow.ms}`)
  // Its block has ended, so nobody waits for more: what comes 60 ms later is not heard.
  const ended = await runGroup(['sh', '-c', "printf 'not ok 1 - x\\n  ---\\n  ...\\n'; sleep 0.06; echo late; exec sleep 30"], dir, process.env, 60_000, true)
  assert.deepEqual([ended.code, ended.tail.includes('late')], [1, false])
  const argv = behind('bubblewrap', ['node'], dir, {}, dir, [dir], [], 9).argv.join(' ')
  assert.match(argv, / -- prlimit --data=10000000000 --nproc=9 node$/)
  assert.match(behind('bubblewrap', ['node'], dir, {}, dir, [dir], []).argv.join(' '), / -- prlimit --data=10000000000 node$/, 'the unchanged code too')
  const passed = await walled('bubblewrap', ['node'], dir, {}, [dir], [], { dir, filled: false }, (w) => Promise.resolve(w.argv.join(' ')), 9)
  assert.match(passed, / --nproc=9 node$/, 'the wall passes on what a run may start')
  assert.ok(Number(macLimit(['node'])[3]) > 1000)
})

test('what belongs to a run: its children, their groups, one that left the group and lost its parent, never a later process with that number', async () => {
  const p = (pid: number, parent: number, group: number, born = 'a'): Seen => ({ pid, parent, group, tasks: 1, bytes: 1, born })
  const all = [p(1, 0, 1), p(10, 1, 10), p(11, 10, 10), p(12, 11, 12), p(13, 1, 12), p(20, 1, 20), p(21, 20, 20), p(30, 1, 30, 'late')]
  assert.deepEqual([...ofRun(all, 10, new Map()).keys()].toSorted((a, b) => a - b), [10, 11, 12, 13])
  assert.deepEqual([...ofRun(all, 10, new Map([[20, 'a'], [30, 'early']])).keys()].toSorted((a, b) => a - b), [10, 11, 12, 13, 20, 21])
  // Its root has ended, and so has what 13 came from: the group of 12 is all that is left to tell.
  assert.deepEqual([...ofRun(all.filter((q) => q.pid > 11), 10, new Map([[12, 'a']])).keys()], [12, 13])
  assert.deepEqual(fromStat(7, '7 (a) b (c)) S 1 5 5 0 -1 0 0 0 0 0 0 0 0 0 20 0 11 0 777 1 2'),
    { pid: 7, parent: 1, group: 5, tasks: 11, bytes: 8192, born: '777' })
  assert.deepEqual(fromPs('  7     1     5   3 Fri Dec 25 01:00:00 2026    \n\n'),
    [{ pid: 7, parent: 1, group: 5, tasks: 1, bytes: 3072, born: 'Fri Dec 25 01:00:00 2026' }])
  const me = (await everyProcess())?.find((q) => q.pid === process.pid)
  assert.equal(me?.parent, process.ppid); assert.ok((me?.tasks ?? 0) >= 1 && me?.born !== '' && (me?.bytes ?? 0) > 1e7)
})
