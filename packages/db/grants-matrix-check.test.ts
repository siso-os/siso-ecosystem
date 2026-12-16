import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { must } from '../../test-support/support.ts'
import { CATALOG, clone, EXAMPLE_MATRIX } from './grants-matrix.fixture.ts'
import { checkMatrix, closure, EXAMPLE_RULES, pgRoleFindings, pgRoleName, revoked } from './grants-matrix-check.ts'
import { findPgBin, TempCluster } from './pg-rollback-harness.ts'

const msgs = (m = EXAMPLE_MATRIX, base?: typeof EXAMPLE_MATRIX) => checkMatrix(m, EXAMPLE_RULES, base).map((f) => f.message)

test('fixture is product-shaped: 14 roles x 106 capabilities, and clean', () => {
  assert.equal(Object.keys(EXAMPLE_MATRIX.roles).length, 14)
  assert.equal(CATALOG.length, 106)
  assert.deepEqual(msgs(), [])
})

test('planted escalation 1: Chatter gains creators.pii.full -> RED (never + onlyRoles)', () => {
  const m = clone(EXAMPLE_MATRIX)
  must(m.roles['Chatter']).grants.push('creators.pii.full')
  const f = checkMatrix(m, EXAMPLE_RULES)
  assert.ok(f.some((x) => x.rule === 'never' && x.role === 'Chatter' && x.capability === 'creators.pii.full'), msgs(m).join('\n'))
  assert.ok(f.some((x) => x.rule === 'onlyRoles' && x.role === 'Moderator'), 'Moderator inherits Chatter, so the leak travels')
  assert.ok(f.some((x) => x.role === 'Manager' && /inherited/.test(x.message)), 'and reaches Manager through CSM/Moderator')
})

test('planted escalation 2: Creator gains staff.roster.read -> RED, message names the capability', () => {
  const m = clone(EXAMPLE_MATRIX)
  must(m.roles['Creator']).grants.push('staff.roster.read')
  const f = checkMatrix(m, EXAMPLE_RULES)
  assert.equal(f.length, 1)
  assert.match(must(f[0]).message, /Creator must never hold staff\.roster\.read/)
})

test('planted escalation 3: Developer holding oracle.operate is mapped to viewer -> RED', () => {
  const m = clone(EXAMPLE_MATRIX)
  must(m.roles['Developer']).tier = 'viewer'
  const f = checkMatrix(m, EXAMPLE_RULES).filter((x) => x.rule === 'tierFloor')
  assert.ok(f.some((x) => x.role === 'Developer' && x.capability === 'oracle.operate'))
  const csm = clone(EXAMPLE_MATRIX)
  must(csm.roles['CSM']).tier = 'viewer'
  assert.ok(checkMatrix(csm, EXAMPLE_RULES).some((x) => x.rule === 'tierFloor' && x.role === 'CSM'))
})

test('inheritance escalation: Chatter inherits Compliance, a one-line edit that grants nothing directly', () => {
  const m = clone(EXAMPLE_MATRIX)
  must(must(m.roles['Chatter']).inherits).push('Compliance')
  const f = checkMatrix(m, EXAMPLE_RULES).find((x) => x.role === 'Chatter' && x.capability === 'creators.pii.full')
  assert.match(must(f).message, /granted via Compliance \(inherited by Chatter\)/)
})

test('separation of duties, unknown capability, cycle and unknown parent are all reported', () => {
  const m = clone(EXAMPLE_MATRIX)
  must(m.roles['Accountant']).grants.push('payouts.approve', 'payouts.fly')
  must(m.roles['Viewer']).inherits = ['Owner']
  must(must(m.roles['Support']).inherits).push('Ghost')
  const kinds = new Set(checkMatrix(m, EXAMPLE_RULES).map((x) => x.rule))
  for (const k of ['exclusive', 'unknown-capability', 'inherit-cycle', 'unknown-role']) assert.ok(kinds.has(k as never), k)
})

test('drift: a capability nobody declared shows against the baseline; revocations are informational', () => {
  const m = clone(EXAMPLE_MATRIX)
  must(m.roles['Support']).grants.push('reports.export')
  must(m.roles['Auditor']).grants = must(m.roles['Auditor']).grants.filter((g) => g !== 'billing.read')
  const f = checkMatrix(m, EXAMPLE_RULES, EXAMPLE_MATRIX)
  assert.deepEqual(f.filter((x) => x.rule === 'drift').map((x) => `${x.role}:${x.capability}`), ['Support:reports.export'])
  assert.deepEqual(revoked(m, EXAMPLE_MATRIX), [{ role: 'Auditor', capability: 'billing.read' }])
})

test('closure is correct on a hand-checked diamond', () => {
  const { effective } = closure({ capabilities: ['a', 'b', 'c'], roles: { Base: { tier: 'viewer', grants: ['a'] }, L: { tier: 'viewer', grants: ['b'], inherits: ['Base'] }, R: { tier: 'viewer', grants: [], inherits: ['Base'] }, Top: { tier: 'viewer', grants: ['c'], inherits: ['L', 'R'] } } })
  assert.deepEqual([...must(effective.get('Top')).keys()].toSorted(), ['a', 'b', 'c'])
})

test('speed: best median of 5 batches for the full check of 14 x 106 (all rules + baseline) is under 1 ms', () => {
  const m = clone(EXAMPLE_MATRIX)
  for (let i = 0; i < 200; i++) checkMatrix(m, EXAMPLE_RULES, EXAMPLE_MATRIX) // warm up
  const medians: number[] = []
  for (let b = 0; b < 5; b++) {
    const t: number[] = []
    for (let i = 0; i < 200; i++) { const s = performance.now(); checkMatrix(m, EXAMPLE_RULES, EXAMPLE_MATRIX); t.push(performance.now() - s) }
    medians.push(must(t.toSorted((a, b2) => a - b2)[100]))
  }
  const best = Math.min(...medians)
  console.log(`# grants 14x106: best median ${best.toFixed(3)} ms, worst median ${Math.max(...medians).toFixed(3)} ms over 5x200 runs (Z3: 160-217 ms)`)
  assert.ok(best < 1, `best median ${best} ms`)
})

test('tiers are the matrix own ordered list: a product names its own, and an unknown tier is red, never ignored', () => {
  const m = { capabilities: ['oracle.operate', 'board.read'], tiers: ['guest', 'staff', 'owner'], roles: {
    Guest: { tier: 'guest', grants: ['board.read'] },
    Staff: { tier: 'staff', grants: ['oracle.operate'] },
    Owner: { tier: 'owner', inherits: ['Staff'], grants: [] },
  } }
  const floor = [{ kind: 'tierFloor', capability: 'oracle.operate', min: 'staff', why: 'operating is staff work' }] as const
  assert.deepEqual(checkMatrix(m, floor), [])
  const low = { ...m, roles: { ...m.roles, Guest: { tier: 'guest', grants: ['board.read', 'oracle.operate'] } } }
  assert.deepEqual(checkMatrix(low, floor).map((f) => `${f.rule} ${f.role}`), ['tierFloor Guest'])
  const typo = { ...m, roles: { ...m.roles, Staff: { tier: 'staf', grants: ['oracle.operate'] } } }
  assert.deepEqual(checkMatrix(typo, floor).map((f) => `${f.rule} ${f.role}`), ['unknown-tier Staff'])
  assert.deepEqual(checkMatrix(m, [{ kind: 'tierFloor', capability: 'oracle.operate', min: 'admin', why: 'x' }]).map((f) => f.rule), ['unknown-tier'])
  assert.equal(pgRoleName('Marketing Team'), 'marketing_team')
})

test('REAL PG16: pg_roles and pg_auth_members match the matrix; a missing role and a membership drift are red (port + baseDir cluster)', async () => {
  const base = mkdtempSync(join(tmpdir(), 'grants-pg-'))
  const cl = new TempCluster(must(findPgBin(), 'PG16 binaries (pg_ctl, initdb, psql 16.x; set PG_BIN): a required host tool, never a skip'), { baseDir: base, port: 54_329 })
  try {
    assert.ok(cl.socketDir.startsWith(base), 'the cluster lives under the given base dir')
    cl.start()
    assert.ok(existsSync(join(cl.socketDir, '.s.PGSQL.54329')), 'the socket file carries the given port')
    const admin = cl.open('postgres')
    const m = { capabilities: [], roles: {
      Viewer: { tier: 'viewer', grants: [] },
      'Shift Lead': { tier: 'operator', inherits: ['Viewer'], grants: [] },
      Admin: { tier: 'admin', inherits: ['Shift Lead'], grants: [] },
    } }
    await admin.exec('CREATE ROLE viewer NOLOGIN; CREATE ROLE shift_lead NOLOGIN IN ROLE viewer; CREATE ROLE admin NOLOGIN IN ROLE shift_lead')
    assert.deepEqual(await pgRoleFindings(admin, m), [])
    await admin.exec('CREATE ROLE stray NOLOGIN; GRANT stray TO viewer')
    const extra = { ...m, roles: { ...m.roles, Auditor: { tier: 'viewer', grants: [] } } }
    assert.deepEqual((await pgRoleFindings(admin, extra)).map((f) => `${f.rule} ${f.role}`), ['pg-inherit-drift Viewer', 'missing-pg-role Auditor'])
  } finally {
    cl.stop()
    rmSync(base, { recursive: true, force: true })
  }
})
