// pgfence and squawk on a machine that has neither: installed from the pinned lock, or red with the reason.
//   TZ=UTC node --test packages/db/sql-tools.test.ts
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { field, isRecord, parseJson } from '../contract/contract.api.ts'
import { makeTmp, must, put } from '../../test-support/support.ts'
import { checkSqlSafety } from './sql-safety-gate.ts'
import { findSqlTool, installSqlTools, sqlToolsDir, type SqlToolInstaller } from './sql-tools.ts'

const SAYS = {
  pgfence: `{"results":[{"filePath":"migrations/0001_a.sql","checks":[]}],"coverage":{"dynamicStatements":0}}`,
  squawk: '[]',
}
const program = (at: string, says: string): void => {
  mkdirSync(dirname(at), { recursive: true })
  writeFileSync(at, `#!/bin/sh\nprintf '%s' '${says}'\n`)
  chmodSync(at, 0o755)
}
/** Stands in for `npm ci`: the same two programs at the same places, with no network. */
const puts = (names: readonly (keyof typeof SAYS)[] = ['pgfence', 'squawk']): SqlToolInstaller => (dir) => {
  for (const n of names) program(join(dir, 'node_modules/.bin', n), SAYS[n])
  return null
}
const forbidden: SqlToolInstaller = () => { throw new Error('this must not install anything') }
const bare = (t: TestContext): NodeJS.ProcessEnv => ({ HOME: makeTmp(t, 'sql-home'), PATH: '/usr/bin-none' })
function repoOf(t: TestContext): string {
  const repo = makeTmp(t, 'sql-repo')
  put(repo, { 'migrations/0001_a.sql': "SET lock_timeout = '5s';\nCREATE TABLE a (id bigint PRIMARY KEY);\n" })
  return repo
}

test('a machine with neither tool installs the pinned pair once, and the gate then runs', (t) => {
  const env = bare(t), repo = repoOf(t)
  const first = checkSqlSafety({ repo, env, install: puts(), engine: 'js' })
  assert.deepEqual([first.exit, first.filesChecked, first.problems], [0, 1, []])
  const again = findSqlTool('pgfence', env, forbidden)
  assert.equal(again.from, 'cache')
  assert.deepEqual(readdirSync(dirname(must(sqlToolsDir(env)))).length, 1, 'no half-made folder is left')
})

test('planted: an install that fails, is cut short or is forbidden leaves the gate red, with the reason and the command', (t) => {
  const repo = repoOf(t)
  for (const [install, why] of [
    [() => 'npm ci exited 1: getaddrinfo ENOTFOUND', /getaddrinfo ENOTFOUND/],
    [puts(['squawk']), /finished without pgfence/],
    [() => { throw new Error('disk full') }, /disk full/],
  ] as const satisfies readonly (readonly [SqlToolInstaller, RegExp])[]) {
    const env = bare(t), r = checkSqlSafety({ repo, env, install, engine: 'js' })
    assert.deepEqual([r.exit, r.ok, r.filesChecked], [2, false, 0])
    assert.match(r.problems[0] ?? '', why)
    assert.match(r.problems[0] ?? '', /^pgfence is MISSING: .*tools install/)
    assert.equal(existsSync(must(sqlToolsDir(env))), false)
  }
  const off = checkSqlSafety({ repo, env: { ...bare(t), SISO_SQL_TOOLS: 'off' }, install: forbidden, engine: 'js' })
  assert.match(off.problems.join(), /SISO_SQL_TOOLS=off/)
  assert.match(installSqlTools({ PATH: '' }, forbidden) ?? '', /no cache/)
  assert.match(findSqlTool('squawk', bare(t)).why, /npm is not on PATH/)
})

test('a tool that is there is used as it is; a variable that names a missing file is a mistake, not a reason to install', (t) => {
  const env = bare(t), dir = makeTmp(t, 'sql-path')
  program(join(dir, 'pgfence'), SAYS.pgfence)
  assert.deepEqual(findSqlTool('pgfence', { ...env, PATH: dir }, forbidden), { path: join(dir, 'pgfence'), from: 'path', why: '' })
  assert.equal(findSqlTool('pgfence', { ...env, PGFENCE: join(dir, 'pgfence') }, forbidden).from, 'variable')
  const wrong = findSqlTool('pgfence', { ...env, PATH: dir, PGFENCE: '/nonexistent/pgfence' }, forbidden)
  assert.deepEqual([wrong.path, wrong.from], [null, 'none'])
  assert.match(wrong.why, /PGFENCE names \/nonexistent\/pgfence/)
})

test('a cache folder that lost a tool is filled again, and two installs at once end with one whole folder', (t) => {
  const env = bare(t), dir = must(sqlToolsDir(env))
  program(join(dir, 'node_modules/.bin/squawk'), SAYS.squawk)
  assert.equal(findSqlTool('pgfence', env, puts()).from, 'installed')
  const other = { ...env, HOME: makeTmp(t, 'sql-home') }
  const race: SqlToolInstaller = (stage, e) => { assert.equal(installSqlTools(e, puts()), null); return puts()(stage, e) }
  assert.equal(installSqlTools(other, race), null)
  assert.equal(readdirSync(dirname(must(sqlToolsDir(other)))).length, 1)
})

test('the lock pins both tools at one version, every archive by its sha512, and runs no install script', () => {
  const at = (f: string): unknown => parseJson(readFileSync(fileURLToPath(new URL(`./sql-tools/${f}`, import.meta.url)), 'utf8'))
  assert.deepEqual(field(at('package.json'), 'dependencies'), { '@flvmnt/pgfence': '0.9.0', 'squawk-cli': '2.75.0' })
  const all = field(at('package-lock.json'), 'packages')
  assert.ok(isRecord(all))
  const rows = Object.entries(all).filter(([k]) => k !== '')
  assert.ok(rows.length > 10)
  for (const [name, row] of rows) {
    assert.match(String(field(row, 'integrity')), /^sha512-/, name)
    assert.match(String(field(row, 'resolved')), /^https:\/\/registry\.npmjs\.org\//, name)
    assert.equal(field(row, 'hasInstallScript'), undefined, name)
  }
})
