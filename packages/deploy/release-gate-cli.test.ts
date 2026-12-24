import assert from 'node:assert/strict'
import { join } from 'node:path'
import { test } from 'node:test'
import { makeTmp, put, runTs } from '../../test-support/harness.ts'
import { CONFIG_SCHEMA_V2, main, type Io } from './release-gate.ts'

// ---- the config: untrusted input -----------------------------------------------------------------------------------
const artifact = (over: Record<string, unknown> = {}): string => JSON.stringify({
  schema: CONFIG_SCHEMA_V2, killSwitch: { global: false, backends: [], brands: ['globex'] }, caps: { maxCommits: 60, maxMigrations: 8 },
    flags: [{ name: 'APP_V3', liveValue: null }], ...over,
})

test('CLI: check exits 3 when a level bites the target and 0 when only another target is named; `can rollback` is always 0', (t) => {
  const dir = makeTmp(t, 'gate-cli')
  put(dir, { 'brand.json': artifact({ killSwitch: { global: false, backends: [], brands: ['acme'] } }), 'other.json': artifact(), 'broken.json': '{"schema":' })
  const cli = (...a: string[]) => runTs('packages/deploy/release-gate.ts', a)
  const killedRun = cli('check', '--config', join(dir, 'brand.json'), '--backend', 'api', '--brand', 'acme')
  assert.equal(killedRun.status, 3, killedRun.stderr); assert.match(killedRun.stdout, /ACTIVE \(brand:acme\)/);
  assert.match(killedRun.stdout, /rollback\s+OPEN/); assert.match(killedRun.stdout, /completeSwap\s+REFUSED/)
  assert.equal(cli('check', '--config', join(dir, 'other.json'), '--backend', 'api', '--brand', 'acme').status, 0)
  for (const f of ['brand.json', 'broken.json']) {
    assert.equal(cli('can', 'rollback', '--config', join(dir, f), '--backend', 'api', '--brand', 'acme').status, 0, `${f}: --live back is never blocked`)
    assert.equal(cli('can', 'migrate', '--config', join(dir, f), '--backend', 'api', '--brand', 'acme').status, 3, f)
  }
  const broken = cli('check', '--config', join(dir, 'broken.json'), '--backend', 'api', '--brand', 'acme', '--json')
  assert.equal(broken.status, 3, 'an unreadable config fails closed (global)');
  assert.equal(JSON.parse(broken.stdout).levels[0], 'global'); assert.match(broken.stderr, /not strict JSON/)
  assert.equal(cli('check', '--config', join(dir, 'brand.json'), '--backend', 'API', '--brand', 'acme').status, 2)
  const io: Io = { out: () => undefined, err: () => undefined, read: () => artifact() }
  assert.equal(main(['can', 'nope', '--config', 'x', '--backend', 'api', '--brand', 'acme'], io), 2)
})
