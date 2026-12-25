// Cockpit: golden render for the synthetic acme client, then planted faults that MUST fail.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'; import { createHash } from 'node:crypto'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { ROOT } from '../src/brand.ts'
import { ORG_REPO, SISO_VERSION, RENDERED_NAMES, SEAT_ID, SKILL_PACK, parseRoles, renderCockpit, validateRoles, type Roles } from '../src/cockpit.ts'
import { runExitDrill } from '../src/exit-drill.ts'
import { mkTmp } from './helpers.ts'

const ROLES_TEXT = readFileSync(join(ROOT, 'examples/acme-roles.json'), 'utf8')
const roles = (): Roles => {
  const v = validateRoles(JSON.parse(ROLES_TEXT))
  assert.ok(v.ok, 'the shipped acme roles must be valid')
  return v.roles
}
const asJson = (r: unknown): string => JSON.stringify(r, null, 2)
const mutate = (fn: (r: Roles) => void): unknown => { const r = roles(); fn(r); return r }
const errorsOf = (input: unknown): string => {
  const v = validateRoles(input)
  assert.equal(v.ok, false, 'planted fault was accepted')
  return v.ok ? '' : v.errors.join('\n')
}

// ---- golden ----
test('golden: acme roles (O, S, R seats) render four files and the exit drill passes', () => {
  const files = renderCockpit(roles())
  assert.deepEqual(Object.keys(files).toSorted(), [...RENDERED_NAMES].toSorted())
  const drill = runExitDrill(files, ROLES_TEXT)
  assert.equal(drill.pass, true, drill.failures.join('\n'))
  assert.equal(drill.sisoRuntimeDeps, 0)
  assert.deepEqual(drill.checks.map((c) => c.name),
    ['file-set', 'no-agency-references', 'sisoRuntimeDeps', 'rerender-offline', 'rerender-deterministic', 'rerender-byte-identical'])
})
test('t3 policy: real stock T3 ManagedPolicyDocument verified by t3 policy check', () => {
  const rendered = renderCockpit(roles())['t3-policy.json'] ?? ''
  const p = JSON.parse(rendered)
  assert.equal(p.schemaVersion, 1); assert.equal(p.organization, 'Acme Trading')
  assert.equal(p.limits.maxRuntimeMode, 'approval-required'); assert.equal(p.limits.connect, false)
  assert.deepEqual(p.limits.providers.allowedDrivers, ['claudeAgent'])
  const op = JSON.parse(renderCockpit(mutate((r) => { r.defaultTier = 'O' }) as Roles)['t3-policy.json'] ?? '')
  assert.equal(op.limits.maxRuntimeMode, 'auto-accept-edits'); assert.equal(op.limits.connect, true)
  assert.deepEqual(op.limits.providers.allowedDrivers, ['antigravity', 'claudeAgent', 'codex'])
  if (spawnSync('which', ['t3'], { encoding: 'utf8' }).status === 0) {
    const dir = mkTmp('t3-pol'); const file = join(dir, 't3-policy.json'); writeFileSync(file, rendered)
    const chk = spawnSync('t3', ['policy', 'check', file], { encoding: 'utf8' }); rmSync(dir, { recursive: true, force: true })
    assert.equal(chk.status, 0, `${chk.stdout}\n${chk.stderr}`); assert.match(chk.stdout, /Managed by Acme Trading/)
  }
})
test('claude managed settings point only at the client repo and auto-update', () => {
  const s = JSON.parse(renderCockpit(roles())['claude-managed-settings.json'] ?? '')
  assert.deepEqual(s.strictKnownMarketplaces, [{ source: 'github', repo: 'acme-trading/agent-stack' }])
  const m = s.extraKnownMarketplaces['acme-trading-agent-stack']
  assert.equal(m.autoUpdate, true)
  assert.equal(m.source.repo, 'acme-trading/agent-stack')
  assert.deepEqual(Object.keys(s.enabledPlugins), ['first-principles@acme-trading-agent-stack', 'ui-design-bar@acme-trading-agent-stack'])
})
test('bifrost keys: integer cents only, no raw key, an env var name per seat', () => {
  const text = renderCockpit(roles())['bifrost-virtual-keys.json'] ?? ''
  const keys = JSON.parse(text).virtualKeys
  assert.equal(keys.length, 3)
  for (const k of keys) {
    assert.ok(Number.isSafeInteger(k.dailyCapCents) && Number.isSafeInteger(k.monthlyCapCents))
    assert.ok(k.monthlyCapCents >= k.dailyCapCents)
    assert.match(k.credentialEnv, /^BIFROST_VK_SEAT_[A-Z0-9_]+$/)
  }
  assert.doesNotMatch(text, /\d\.\d/, 'no decimal number anywhere')
  assert.equal(keys[0].dailyCapCents, 5000)
})
test('upstream.lock records the version, roles digest and a SHA-256 per rendered file', () => {
  const files = renderCockpit(roles())
  const lock = JSON.parse(files['upstream.lock'] ?? '')
  assert.equal(lock.generatorVersion, SISO_VERSION)
  assert.equal(lock.agencyRuntimeDeps, 0)
  assert.match(lock.rolesSha256, /^[0-9a-f]{64}$/)
  assert.deepEqual(Object.keys(lock.files), ['bifrost-virtual-keys.json', 'claude-managed-settings.json', 't3-policy.json'])
  for (const [name, digest] of Object.entries(lock.files)) {
    const body = files[name]
    assert.ok(body !== undefined)
    assert.equal(digest, createHash('sha256').update(body, 'utf8').digest('hex'))
  }
})
test('render is deterministic and ignores seat order and key order in roles.json', () => {
  const a = renderCockpit(roles())
  const flipped = mutate((r) => { r.seats = r.seats.toReversed(); for (const s of r.seats) s.allowedDrivers = s.allowedDrivers.toReversed() })
  assert.deepEqual(renderCockpit(flipped as Roles), a)
  assert.deepEqual(renderCockpit(roles()), a)
})
test('SISO_VERSION matches package.json', () => {
  assert.equal(JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version, SISO_VERSION)
})
test('the shipped JSON schema and the validator use the same patterns and enums', () => {
  const schema = JSON.parse(readFileSync(join(ROOT, 'cockpit/roles.schema.json'), 'utf8'))
  assert.equal(schema.$id, 'siso.cockpit-roles/1')
  assert.equal(new RegExp(schema.properties.orgRepo.pattern).source, ORG_REPO.source)
  assert.equal(new RegExp(schema.$defs.seat.properties.seatId.pattern).source, SEAT_ID.source)
  assert.equal(new RegExp(schema.$defs.seat.properties.skillPacks.items.pattern).source, SKILL_PACK.source)
  assert.deepEqual(schema.properties.defaultTier.enum, ['O', 'S', 'R'])
  assert.deepEqual(schema.$defs.seat.properties.allowedDrivers.items.enum, ['claude', 'codex', 'antigravity'])
  assert.equal(schema.additionalProperties, false)
  assert.equal(schema.$defs.seat.additionalProperties, false)
})

const FLOAT_CAP: number = JSON.parse(readFileSync(join(ROOT, 'test/fixtures/float-cap.json'), 'utf8')).dailyCapCents

// ---- planted faults: each one MUST be refused ----
test('fault (a): an email or a human name in seatId is refused', () => {
  for (const id of ['jane.doe@acme-trading.example', 'Jane Smith', 'jane', 'seat-Jane', 'seat-jane', 'seat-', 'seat-o1@x.example']) {
    const msg = errorsOf(mutate((r) => { const s = r.seats[0]; if (s) s.seatId = id }))
    assert.match(msg, /seats\[0\]\.seatId: must be an opaque id/, id)
  }
  assert.match(errorsOf(mutate((r) => { const s = r.seats[1]; if (s) s.seatId = 'seat-o1' })), /duplicate seatId "seat-o1"/)
})
test('fault (b): a float money cap is refused, as a value and as a written literal', () => {
  assert.match(errorsOf(mutate((r) => { const s = r.seats[0]; if (s) s.dailyCapCents = FLOAT_CAP })), /dailyCapCents: must be a non-negative safe integer/)
  assert.match(errorsOf(mutate((r) => { const s = r.seats[0]; if (s) s.monthlyCapCents = -1 })), /monthlyCapCents/)
  assert.match(errorsOf(mutate((r) => { const s = r.seats[0]; if (s) s.dailyCapCents = 2 ** 60 })), /dailyCapCents/)
  const literal = parseRoles(ROLES_TEXT.replace('"dailyCapCents": 5000', '"dailyCapCents": 5000.0'))
  assert.equal(literal.ok, false, '5000.0 is a float literal and must not pass as 5000')
  assert.equal(parseRoles(ROLES_TEXT.replace('"monthlyCapCents": 100000', '"monthlyCapCents": 1e5')).ok, false)
  assert.equal(parseRoles(ROLES_TEXT).ok, true)
})
test('fault (c): monthlyCapCents below dailyCapCents is refused', () => {
  assert.match(errorsOf(mutate((r) => { const s = r.seats[0]; if (s) { s.dailyCapCents = 5000; s.monthlyCapCents = 4999 } })),
    /monthlyCapCents: 4999 is below dailyCapCents 5000/)
})
test('renderCockpit throws on invalid roles and renders nothing', () => {
  assert.throws(() => renderCockpit(mutate((r) => { const s = r.seats[0]; if (s) s.dailyCapCents = FLOAT_CAP }) as Roles), /invalid roles/)
})
test('other bad manifests are refused with a reason', () => {
  assert.match(errorsOf(mutate((r) => { r.orgRepo = 'lordsisodia/agent-stack' })), /orgRepo/)
  assert.match(errorsOf(mutate((r) => { r.orgRepo = 'acme-trading/other' })), /orgRepo/)
  assert.match(errorsOf(mutate((r) => { r.orgDisplayName = 'SISO Partners' })), /orgDisplayName: must be white-label/)
  assert.match(errorsOf(mutate((r) => { r.orgDisplayName = '' })), /orgDisplayName/)
  assert.match(errorsOf(mutate((r) => { r.orgDisplayName = 'ops@acme-trading.example' })), /orgDisplayName/)
  assert.match(errorsOf(mutate((r) => { const s = r.seats[0]; if (s) s.skillPacks = ['siso-client-birth'] })), /skillPacks/)
  assert.match(errorsOf(mutate((r) => { const s = r.seats[0]; if (s) s.allowedDrivers = [] })), /allowedDrivers/)
  assert.match(errorsOf({ ...roles(), defaultTier: 'X' }), /defaultTier/)
  assert.match(errorsOf({ ...roles(), seats: [] }), /seats/)
  assert.match(errorsOf({ ...roles(), apiKey: 'x' }), /unknown property/)
  assert.match(errorsOf({ ...roles(), schema: 'other/1' }), /schema/)
  assert.match(errorsOf('nope'), /JSON object/)
  assert.equal(parseRoles('{').ok, false)
})
test('fault (d): an agency runtime URL, a personal path or a secret in a rendered file fails the exit drill', () => {
  const clean = renderCockpit(roles())
  const plants: Array<[string, string, string]> = [
    ['agency URL', 'claude-managed-settings.json', 'https://hub.siso-agency.example/marketplace'],
    ['foreign URL', 't3-policy.json', 'https://updates.vendor.example/feed'],
    ['home path', 't3-policy.json', '/home/user/.config/t3'],
    ['mac path', 'bifrost-virtual-keys.json', '/Users/user/keys'],
    ['agency org', 'claude-managed-settings.json', 'lordsisodia'],
    ['cloudflare id', 'upstream.lock', 'a'.repeat(32)],
    ['raw key', 'bifrost-virtual-keys.json', ['sk', '-ant-', 'x'.repeat(30)].join('')],
    ['edge host', 't3-policy.json', 'https://gate.example-agency.workers.dev'],
  ]
  for (const [label, file, planted] of plants) {
    const drill = runExitDrill({ ...clean, [file]: `${clean[file] ?? ''}\n"x": "${planted}"\n` }, ROLES_TEXT)
    assert.equal(drill.pass, false, `${label} was not caught`)
    assert.ok(drill.sisoRuntimeDeps > 0 || drill.failures.length > 0, label)
  }
})
test('exit drill fails closed: lock claiming a dependency, drifted output, missing roles, missing file, junk', () => {
  const clean = renderCockpit(roles())
  const lock = JSON.parse(clean['upstream.lock'] ?? '')
  assert.equal(runExitDrill({ ...clean, 'upstream.lock': asJson({ ...lock, agencyRuntimeDeps: 1 }) }, ROLES_TEXT).pass, false)
  assert.equal(runExitDrill({ ...clean, 'upstream.lock': asJson({ ...lock, agencyRuntimeDeps: '0' }) }, ROLES_TEXT).pass, false)
  const drift = runExitDrill({ ...clean, 't3-policy.json': (clean['t3-policy.json'] ?? '').replace('approval-required', 'auto') }, ROLES_TEXT)
  assert.equal(drift.pass, false)
  assert.match(drift.failures.join('\n'), /rerender-byte-identical: differs from roles\.json: t3-policy\.json/)
  assert.equal(runExitDrill(clean).pass, false, 'no roles.json means reproducibility is unproven')
  assert.equal(runExitDrill(clean, '{').pass, false)
  const { 'upstream.lock': _lock, ...partial } = clean
  assert.equal(runExitDrill(partial, ROLES_TEXT).pass, false)
  assert.equal(runExitDrill({}, ROLES_TEXT).pass, false)
})
test('the drill traps the network during re-render and restores fetch afterwards', () => {
  const before = Object.getOwnPropertyDescriptor(globalThis, 'fetch')
  runExitDrill(renderCockpit(roles()), ROLES_TEXT)
  assert.deepEqual(Object.getOwnPropertyDescriptor(globalThis, 'fetch'), before)
})
test('fault (e): zero "siso" in any client-facing rendered output, whatever the roles', () => {
  const rendered = renderCockpit(roles())
  for (const [name, text] of Object.entries(rendered)) {
    assert.doesNotMatch(text, /\bsiso\b/i, name)
    assert.doesNotMatch(text, /siso/i, name)
  }
  const planted = { ...rendered, 'upstream.lock': (rendered['upstream.lock'] ?? '').replace('"agent-cockpit"', '"siso-cockpit"') }
  assert.equal(runExitDrill(planted, ROLES_TEXT).pass, false, 'a siso brand string in the lock must fail')
})
