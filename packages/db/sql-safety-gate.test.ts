// sql-safety-gate: real pgfence + real squawk + the built-in guard, on a planted sign-everyone-out migration (red) and
// its clean additive twin (green). Needs pgfence and squawk on PATH (or PGFENCE / SQUAWK): without them these tests
// fail, they never skip. Each kind of answer comes from the real two once; where the gate's own rules are tried, `TOLD` answers.
//   TZ=UTC node --test packages/db/sql-safety-gate.test.ts
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { after, describe, test } from 'node:test'
import type { TestContext } from 'node:test'
import { applyAllowMarkers, checkSqlSafety, guardMigration, main, splitSql, squawkFindings } from './sql-safety-gate.ts'
import type { SqlSafetyOptions, SqlSafetyReport } from './sql-safety-gate.ts'

const CLI = fileURLToPath(new URL('./sql-safety-gate.ts', import.meta.url))
const PLANTED = `SET lock_timeout = '3s';
SET statement_timeout = '60s';
DELETE FROM sessions;
TRUNCATE auth_tokens;
UPDATE users SET capability_epoch = capability_epoch + 1;
`
const CLEAN = `SET lock_timeout = '3s';
SET statement_timeout = '60s';
SET idle_in_transaction_session_timeout = '30s';
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS epoch bigint;
`

function repoWith(t: TestContext, files: Readonly<Record<string, string>>): string {
  const dir = mkdtempSync(join(tmpdir(), 'sql-safety-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  for (const [rel, body] of Object.entries(files)) { mkdirSync(dirname(join(dir, rel)), { recursive: true }); writeFileSync(join(dir, rel), body) }
  return dir
}
/** What the CLI prints and its exit code. */
function cli(args: readonly string[], env: NodeJS.ProcessEnv = TOLD): { status: number; out: string } {
  const lines: string[] = [], keep = (l: string): void => { lines.push(l) }
  return { status: main(args, { out: keep, err: keep }, env), out: lines.join('\n') }
}
/** Two scripts that answer as pgfence and squawk do, in no time: an index that blocks writes, and a function body that cannot be read. */
const TOLD = ((): NodeJS.ProcessEnv => {
  const dir = mkdtempSync(join(tmpdir(), 'sql-told-'))
  after(() => { rmSync(dir, { recursive: true, force: true }) })
  const eachFile = (body: string): string => `#!/bin/sh\nall=\nfor f in "$@"; do case $f in *.sql) ${body};; esac; done\n`
  const finding = (rule: string): string => `,{"file":"$f","line":$((n - 1)),"message":"told","rule_name":"${rule}"}`.replaceAll('"', '\\"')
  const scripts = {
    pgfence: `${eachFile(`w=; grep -q 'LANGUAGE plpgsql' "$f" && w='{"message":"told"}'
  all="$all,{\\"filePath\\":\\"$f\\",\\"checks\\":[],\\"extractionWarnings\\":[$w]}"`)}echo "{\\"results\\":[\${all#,}]}"\n`,
    squawk: `${eachFile(`for n in $(grep -n '^CREATE INDEX' "$f" | cut -d: -f1); do
  all="$all${finding('require-concurrent-index-creation')}"
  grep -q lock_timeout "$f" || all="$all${finding('require-timeout-settings')}"; done`)}echo "[\${all#,}]"\n[ -z "$all" ]\n`,
  }
  for (const [name, text] of Object.entries(scripts)) writeFileSync(join(dir, name), text, { mode: 0o755 })
  return { ...process.env, PGFENCE: join(dir, 'pgfence'), SQUAWK: join(dir, 'squawk') }
})()
const checked = (o: Omit<SqlSafetyOptions, 'env'>): SqlSafetyReport => checkSqlSafety({ ...o, env: TOLD })
describe('sql-safety-gate', () => {
  test('planted 0237-class migration (session wipe, token truncate, epoch bump) is RED, exit 1, through the real binaries', (t) => {
    const repo = repoWith(t, { 'db/migrations/0237_sign_everyone_out.sql': PLANTED })
    const r = checkSqlSafety({ repo })
    assert.deepEqual(r.problems, [], 'pgfence and squawk both ran')
    assert.equal(r.exit, 1)
    assert.equal(r.filesChecked, 1)
    assert.equal(r.statements, 5)
    const by = (tool: string): string[] => r.findings.filter((f) => f.tool === tool).map((f) => `${f.rule}:${f.line}`).toSorted()
    assert.deepEqual(by('guard'), ['epoch-bump:5', 'protected-delete:3', 'truncate:4'])
    assert.deepEqual(by('pgfence'), ['delete-without-where:3', 'truncate:4'])
    // the epoch bump is the one only the guard fails: squawk is silent on the whole file, pgfence only warns on the UPDATE
    assert.deepEqual(by('squawk'), [])
    const c = spawnSync(process.execPath, [CLI, '--repo', repo], { encoding: 'utf8', env: TOLD })
    assert.equal(c.status, 1, c.stdout + c.stderr)
    assert.match(c.stdout, /FAIL guard\/epoch-bump db\/migrations\/0237_sign_everyone_out\.sql:5/)
  })

  test('clean additive twin is GREEN, exit 0, with every tool run over 1 file', (t) => {
    const repo = repoWith(t, { 'db/migrations/0238_add_epoch.sql': CLEAN })
    const r = checkSqlSafety({ repo })
    assert.deepEqual([r.exit, r.filesChecked, r.statements, r.findings, r.problems], [0, 1, 4, [], []])
    const c = cli(['--repo', repo, '--migrations', 'db/migrations'])
    assert.equal(c.status, 0, c.out)
    assert.match(c.out, /PASS sql-safety-gate: 1 migration file\(s\), 4 statement\(s\), pgfence \+ squawk \+ guard clean/)
  })

  test('PLANTED: what the real two said is kept, and falls with an edited, a new and a renamed migration, and with their settings', (t) => {
    const home = repoWith(t, {}), repo = repoWith(t, { 'db/migrations/0238_add_epoch.sql': CLEAN })
    const env = { ...process.env, SISO_LIVE: '1', XDG_CACHE_HOME: home }, ask = (): SqlSafetyReport => checkSqlSafety({ repo, env })
    const kept = (): number => readdirSync(join(home, 'siso/kept-runs')).length
    const first = ask()
    assert.deepEqual([first.exit, kept()], [0, 2])
    writeFileSync(join(repo, 'notes.md'), 'none of their business\n')
    assert.deepEqual([ask(), kept()], [first, 2])
    writeFileSync(join(repo, 'db/migrations/0239_index.sql'), 'CREATE INDEX made ON sessions (epoch);\n')
    const index = ask()
    assert.deepEqual([index.exit, [...new Set(index.findings.map((f) => f.file))]], [1, ['db/migrations/0239_index.sql']])
    assert.deepEqual([ask(), kept()], [index, 4])
    renameSync(join(repo, 'db/migrations/0239_index.sql'), join(repo, 'db/migrations/0240_index.sql'))
    assert.deepEqual([...new Set(ask().findings.map((f) => f.file))], ['db/migrations/0240_index.sql'])
    writeFileSync(join(repo, '.squawk.toml'), 'no such setting [')
    assert.equal(ask().exit, 2, 'its settings are heard at once')
    assert.equal(kept(), 6)
  })

  test('a lock squawk catches is red too (CREATE INDEX without CONCURRENTLY, no lock_timeout)', (t) => {
    const repo = repoWith(t, { 'migrations/0001_idx.sql': 'CREATE INDEX IF NOT EXISTS users_email ON users (email);\n' })
    const r = checkSqlSafety({ repo })
    assert.equal(r.exit, 1)
    assert.ok(r.findings.some((f) => f.tool === 'squawk' && f.rule === 'require-concurrent-index-creation'), JSON.stringify(r.findings))
  })

  test('fail closed: a missing pgfence or squawk is exit 2 whenever a migration exists, never a pass', (t) => {
    const repo = repoWith(t, { 'db/migrations/0238_add_epoch.sql': CLEAN })
    for (const env of [{ ...process.env, PGFENCE: '/nonexistent/pgfence' }, { ...process.env, SQUAWK: '/nonexistent/squawk' }]) {
      const r = checkSqlSafety({ repo, env })
      assert.equal(r.exit, 2)
      assert.equal(r.filesChecked, 0)
      assert.match(r.problems.join('\n'), /(pgfence|squawk) is MISSING/)
      const c = cli(['--repo', repo], env)
      assert.equal(c.status, 2, c.out)
    }
  })

  test('fail closed: a named migrations dir with no .sql, a bad dir, and bad usage are exit 2; a repo with no migrations is 0 files', (t) => {
    const repo = repoWith(t, { 'db/migrations/README.md': 'none yet\n', 'src/a.ts': 'export {}\n' })
    assert.equal(checkSqlSafety({ repo, migrations: 'db/migrations' }).exit, 2)
    assert.equal(checkSqlSafety({ repo, migrations: 'nope' }).exit, 2)
    const none = checkSqlSafety({ repo })
    assert.deepEqual([none.exit, none.filesChecked], [0, 0])
    const io = { out: (): void => {}, err: (): void => {} }
    assert.equal(main([], io), 2)
    assert.equal(main(['--repo'], io), 2)
    assert.equal(main(['--repo', repo, '--bogus', 'x'], io), 2)
    const empty = repoWith(t, { 'db/migrations/0001_empty.sql': '-- nothing here\n' })
    assert.equal(checked({ repo: empty }).exit, 2, 'a migration with zero statements checked nothing')
  })

  test('guard unit: scoped, fresh and non-protected statements pass; tautologies, DROP, RLS-off and auth.* fail', () => {
    const rules = (sql: string, protect: readonly string[] = []): string[] => guardMigration(sql, 'm.sql', protect).map((f) => f.rule)
    assert.deepEqual(rules('DELETE FROM sessions WHERE expires_at < now();'), [])
    assert.deepEqual(rules("UPDATE sessions SET revoked = true WHERE user_id = 'u1';"), [])
    assert.deepEqual(rules('UPDATE users SET capability_epoch = capability_epoch + 1 WHERE id = 7;'), [])
    assert.deepEqual(rules('DELETE FROM orders;'), [], 'not a sign-in table: pgfence owns mass deletes on other tables')
    assert.deepEqual(rules('CREATE TABLE tmp_sessions (id int); DELETE FROM tmp_sessions; DROP TABLE tmp_sessions;'), [])
    assert.deepEqual(rules('DELETE FROM sessions WHERE true;'), ['protected-delete'])
    assert.deepEqual(rules('UPDATE public.users SET token_version = token_version + 1 WHERE 1 = 1;'), ['epoch-bump'])
    assert.deepEqual(rules('UPDATE auth.users SET email_confirmed = true;'), ['protected-update'])
    assert.deepEqual(rules('DELETE FROM "Auth_Tokens";'), ['protected-delete'])
    assert.deepEqual(rules('DROP TABLE IF EXISTS legacy_orders;'), ['drop-table'])
    assert.deepEqual(rules('DROP SCHEMA billing CASCADE;'), ['drop-table'])
    assert.deepEqual(rules('ALTER TABLE accounts DISABLE ROW LEVEL SECURITY;'), ['disable-rls'])
    assert.deepEqual(rules('DELETE FROM devices;', ['devices']), ['protected-delete'], '--protect names a project table')
    assert.deepEqual(rules('DO $$ BEGIN DELETE FROM api_keys; END $$;'), ['protected-delete'], 'inside a DO block too')
    assert.deepEqual(rules("-- DELETE FROM sessions;\nSELECT 'TRUNCATE sessions';"), [], 'comments and string literals are not statements')
    // A client's append-only guards (kit doctor at 2.11.20): eight protections against TRUNCATE read as truncates of "ON".
    assert.deepEqual(rules('REVOKE UPDATE, DELETE, TRUNCATE ON app.audit_log FROM PUBLIC;'), [], 'a privilege truncates nothing')
    assert.deepEqual(rules('CREATE TRIGGER t BEFORE TRUNCATE ON app.money_events FOR EACH STATEMENT EXECUTE FUNCTION f();'), [])
    assert.deepEqual(rules('CREATE TRIGGER t AFTER INSERT OR TRUNCATE OR DELETE ON x FOR EACH STATEMENT EXECUTE FUNCTION f();'), [])
    assert.deepEqual(rules('TRUNCATE TABLE ONLY app.events;'), ['truncate'])
    assert.deepEqual(rules('TRUNCATE ORDERS;'), ['truncate'], 'a name that starts with OR is still a table')
    assert.deepEqual(rules('TRUNCATE "on";'), ['truncate'], 'and so is a quoted "on"')
  })

  test('splitSql keeps quoted and dollar bodies whole and reports start lines', () => {
    assert.deepEqual(splitSql("SELECT 1;\n\n/* a;\nb */ SELECT ';';\nDO $x$ a; b $x$;").map((s) => s.line), [1, 4, 5])
    assert.deepEqual(squawkFindings('').findings, [])
    assert.notEqual(squawkFindings('not json').problem, null)
  })

  test('from cutoff skips immutable historical migrations while enforcing forward migrations', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sql-from-'))
    try {
      mkdirSync(join(dir, 'db', 'migrations'), { recursive: true })
      writeFileSync(join(dir, 'db', 'migrations', '0001_old.sql'), 'DELETE FROM auth.sessions;\n')
      writeFileSync(join(dir, 'db', 'migrations', '0235_new.sql'),
        "BEGIN;\nSET LOCAL lock_timeout = '3s';\nSET LOCAL statement_timeout = '60s';\nCREATE TABLE app.t (id uuid PRIMARY KEY);\nCOMMIT;\n")
      const r = checked({ repo: dir, from: '0235' })
      assert.equal(r.exit, 0, JSON.stringify(r))
      assert.equal(r.filesChecked, 1)
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  // A repo whose runner wraps every migration in one transaction cannot CREATE INDEX CONCURRENTLY, and pgfence cannot read
  // a function body. Such a finding may be accepted by name, with a reason, in the migration itself; it is then listed as
  // allowed, never silently dropped. A marker without a reason, or naming another rule, accepts nothing.
  const TIMEOUTS = "SET LOCAL lock_timeout = '5s';\nSET LOCAL statement_timeout = '60s';\n"
  const INDEX = 'CREATE INDEX IF NOT EXISTS orders_by_day ON orders (day);\n'
  const FN = "CREATE OR REPLACE FUNCTION refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'append-only'; END $$;\n"

  test('allow marker: a named rule with a reason is accepted and listed; no reason or another rule accepts nothing', (t) => {
    const red = checked({ repo: repoWith(t, { 'migrations/0001_idx.sql': TIMEOUTS + INDEX }) })
    assert.equal(red.exit, 1, 'without a marker the index is red')
    const ok = checked({ repo: repoWith(t, { 'migrations/0001_idx.sql':
      `${TIMEOUTS}-- sql-safety: allow squawk/require-concurrent-index-creation every migration runs in one transaction; orders is small\n${INDEX}` }) })
    assert.equal(ok.exit, 0, JSON.stringify(ok.findings))
    assert.deepEqual(ok.allowed.map((a) => `${a.tool}/${a.rule}:${a.reason}`),
      ['squawk/require-concurrent-index-creation:every migration runs in one transaction; orders is small'])
    const bare = checked({ repo: repoWith(t, { 'migrations/0001_idx.sql':
      `${TIMEOUTS}-- sql-safety: allow squawk/require-concurrent-index-creation\n${INDEX}` }) })
    assert.equal(bare.exit, 1)
    assert.ok(bare.findings.some((f) => f.tool === 'guard' && f.rule === 'allow-without-reason'), JSON.stringify(bare.findings))
    const other = checked({ repo: repoWith(t, { 'migrations/0001_idx.sql':
      `${TIMEOUTS}-- sql-safety: allow squawk/require-lock-timeout not this one\n${INDEX}` }) })
    assert.equal(other.exit, 1, 'a marker for another rule does not accept this finding')
  })

  test('allow marker: a comment block that starts on the first line of the file covers the statement under it', (t) => {
    const red = checked({ repo: repoWith(t, { 'migrations/0001_idx.sql': INDEX }) })
    assert.equal(red.ok, false)
    const onLine = red.findings.filter((f) => f.line === 1), fileLevel = red.findings.filter((f) => f.line === 0)
    assert.ok(onLine.length > 0 && onLine.length + fileLevel.length === red.findings.length, JSON.stringify(red.findings))
    // the statement's own rules first, so the marker on line 1 is one only the line scan can reach
    const rules = [...new Set([...onLine, ...fileLevel].map((f) => `${f.tool}/${f.rule}`))]
    const markers = rules.map((r) => `-- sql-safety: allow ${r} orders is small; the runner sets its own timeouts`).join('\n')
    const ok = checked({ repo: repoWith(t, { 'migrations/0001_idx.sql': `${markers}\n${INDEX}` }) })
    assert.deepEqual([ok.ok, ok.exit, ok.findings], [true, 0, []])
    assert.equal(ok.allowed.length, red.findings.length)
  })

  // Two checks of this repo ask why an index is not built concurrently. A shipped migration is pinned by its hash, so the answer the forward lint
  // took cannot be written into it a second time: a repo was told it "cannot land" a release over two files it may never touch (31 Dec 2026).
  test('allow marker: what the forward lint took as the reason for an index counts here, for that rule and that line only', () => {
    const index = 'CREATE INDEX IF NOT EXISTS i ON t (id);', why = 'the table is created empty in this same transaction'
    const said = (marker: string, rule = 'INDEX_NOT_CONCURRENTLY', line = 2) => applyAllowMarkers(
      [{ tool: 'guard', rule, file: 'a.sql', line, message: 'blocks writes' }], [{ f: 'a.sql', sql: [marker, index, index].join('\n') }], '/repo')
    const lint = `-- sql-lint: allow index-not-concurrent ${why}`, taken = said(lint)
    assert.deepEqual([taken.kept, taken.allowed.map((f) => f.reason)], [[], [why]])
    for (const [what, r] of Object.entries({
      'no reason': said('-- sql-lint: allow index-not-concurrent'),
      'a reason too short for the lint': said('-- sql-lint: allow index-not-concurrent small'),
      'another rule of the lint': said(`-- sql-lint: allow drop-table ${why}`),
      'another finding': said(lint, 'epoch-bump'),
      'another line': said(lint, undefined, 3),
    })) assert.deepEqual([r.kept.length, r.allowed.length], [1, 0], what)
  })

  test('cli: --migrations names a folder outside the defaults, and each accepted finding is printed', (t) => {
    const repo = repoWith(t, { 'sql/changes/0237_sign_everyone_out.sql': PLANTED, 'sql/accepted/0001_idx.sql':
      `${TIMEOUTS}-- sql-safety: allow squawk/require-concurrent-index-creation orders is small\n${INDEX}` })
    const red = cli(['--repo', repo, '--migrations', 'sql/changes'])
    assert.equal(red.status, 1, red.out)
    assert.match(red.out, /FAIL sql-safety-gate: 1 migration file\(s\), 5 statement\(s\)/)
    const ok = cli(['--repo', repo, '--migrations', 'sql/accepted'])
    assert.equal(ok.status, 0, ok.out)
    assert.match(ok.out, /^ALLOW squawk\/require-concurrent-index-creation sql\/accepted\/0001_idx\.sql:4 {2}orders is small$/m)
  })

  test('allow marker: a file-level finding (an unreadable function body) is accepted by a marker anywhere in that file', (t) => {
    const red = checkSqlSafety({ repo: repoWith(t, { 'migrations/0001_fn.sql': TIMEOUTS + FN }) })
    assert.equal(red.exit, 1, 'pgfence 0.9.0 cannot read a plpgsql body: without a marker the file is red')
    const fileLevel = red.findings.filter((f) => f.line === 0)
    assert.ok(fileLevel.length > 0, `expected a file-level finding, got ${JSON.stringify(red.findings)}`)
    const rules = [...new Set(fileLevel.map((f) => `${f.tool}/${f.rule}`))]
    const markers = rules.map((r) => `-- sql-safety: allow ${r} trigger body is plain plpgsql that only raises`).join('\n')
    const ok = checked({ repo: repoWith(t, { 'migrations/0001_fn.sql': `${markers}\n${TIMEOUTS}${FN}` }) })
    assert.equal(ok.exit, 0, JSON.stringify(ok.findings))
    assert.equal(ok.allowed.length, fileLevel.length)
  })

  test('cli --from: only migrations at or after the cutoff are checked', (t) => {
    const repo = repoWith(t, { 'migrations/0001_old.sql': INDEX, 'migrations/0002_new.sql': CLEAN })
    const r = cli(['--repo', repo, '--from', '0002'])
    assert.equal(r.status, 0, r.out)
    assert.match(r.out, /PASS sql-safety-gate: 1 migration file\(s\)/)
  })
})
