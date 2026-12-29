// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { runArenaSuite, validateArenaReceipt } from './index.ts'
import { SECRET_CASES, createSecretScanSuite, gitleaksVersion, scanWithBedrock } from './suites/secret-scan.ts'

test('the Bedrock side names exactly the files that hold a credential', () => {
  const dir = mkdtempSync(join(tmpdir(), 'arena-child-'))
  try {
    writeFileSync(join(dir, 'a.ts'), `const t = "${['gh', 'p_'].join('')}${'aB3dE5gH7jK9'.repeat(3)}"\n`)
    writeFileSync(join(dir, 'b.ts'), 'const t = readToken()\n')
    assert.equal(scanWithBedrock(dir), 'a.ts')
  } finally { rmSync(dir, { recursive: true }) }
})

test('the cases cover formats that Bedrock has no rule for, and clean look-alikes', () => {
  assert.equal(new Set(SECRET_CASES.map((c) => c.name)).size, SECRET_CASES.length)
  for (const name of ['gitlab', 'sendgrid', 'digitalocean', 'pypi', 'shopify']) assert.ok(SECRET_CASES.some((c) => c.name === name && c.secret))
  assert.equal(SECRET_CASES.filter((c) => !c.secret).length, 3)
})

async function assertSealedRace(): Promise<void> {
  const race = createSecretScanSuite(1)
  try {
    const receipt = await runArenaSuite(race.suite)
    assert.deepEqual(receipt.contenders.map((c) => c.name), ['bedrock-find-secrets', 'gitleaks'])
    assert.equal(receipt.contenders.find((c) => c.name === 'gitleaks')?.metrics.pass_rate, 1, 'the cases must be fair to the competitor')
    assert.equal(receipt.contenders[0]?.metrics.pass_rate, Number((race.cases().filter((c) => c.bedrock).length / SECRET_CASES.length).toFixed(4)))
    assert.equal(validateArenaReceipt(receipt).ok, true)
    const flipped = receipt.verdict === 'beats' ? 'loses' : 'beats'
    assert.equal(validateArenaReceipt({ ...receipt, verdict: flipped }).ok, false)
  } finally { race.close() }
}

test('a race against the installed gitleaks is sealed, and without gitleaks there is no race', async () => {
  if (gitleaksVersion() === null) assert.throws(() => createSecretScanSuite(1), /needs the gitleaks binary/)
  else await assertSealedRace()
})
