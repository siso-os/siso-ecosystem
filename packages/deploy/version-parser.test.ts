import assert from 'node:assert/strict'
import test from 'node:test'
import { compareVersions, isVersion } from './pull-deploy.ts'

test('parsed numeric prereleases follow integer precedence across digit boundaries', () => {
  let seed = 913
  for (let i = 0; i < 200; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    const n = seed % 999999999
    const next = n + 1
    for (const render of [(x: number) => `1.0.0-alpha.${x}`, (x: number) => `${x}.0.0`]) {
      const a = render(n), b = render(next)
      assert.ok(isVersion(a) && isVersion(b))
      assert.equal(compareVersions(a, b), -1)
      assert.equal(compareVersions(b, a), 1)
      assert.equal(compareVersions(a, a), 0)
    }
    assert.equal(isVersion(`1.0.0-0${n}`), false)
  }
})
