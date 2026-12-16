// siso-oss-check on the real siso-bedrock checkout: scanned read-only and proven untouched (HEAD, refs, index stat and
// status before == after). It needs bedrock's own .git, so it lives apart from the unit tests a mutant clone runs.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import * as oss from './siso-oss-check.ts'
import { ROOT, runTs } from '../test-support/harness.ts'

const run = (dir: string): { status: number; report: oss.Report } => {
  const r = runTs('bin/siso-oss-check.ts', [dir, '--json'])
  return { status: r.status, report: JSON.parse(r.stdout) as oss.Report }
}

/** Everything about a checkout that a read-only scan must leave alone. */
function snapshot(dir: string): Record<string, string> {
  const g = (...a: string[]): string => spawnSync('git', ['-C', dir, '--no-optional-locks', ...a], { encoding: 'utf8' }).stdout
  const idx = join(dir, '.git', 'index')
  return { head: g('rev-parse', 'HEAD'), refs: g('for-each-ref'), status: g('status', '--porcelain=v1', '--untracked-files=all'), index: existsSync(idx) ? `${statSync(idx).mtimeMs} ${statSync(idx).size}` : 'none' }
}

test('siso-bedrock, read-only: exact findings reported, LICENSE/README findings match the disk, checkout untouched', (t) => {
  const B = ROOT
  assert.ok(existsSync(join(B, '.git')), `siso-bedrock checkout expected at ${B} (set SISO_BEDROCK=)`)
  const before = snapshot(B)
  const r = run(B)
  assert.deepEqual(snapshot(B), before, 'the scan changed the checkout')
  assert.equal(r.report.mode, 'git')
  assert.equal(r.report.findings.some((f) => f.rule === 'missing-license'), !['LICENSE', 'LICENSE.md', 'LICENSE.txt', 'COPYING'].some((n) => existsSync(join(B, n))))
  assert.equal(r.report.findings.some((f) => f.rule === 'missing-readme'), !existsSync(join(B, 'README.md')))
  assert.equal(r.status, r.report.findings.length === 0 ? 0 : 1)
  t.diagnostic(`siso-bedrock @ ${r.report.head?.slice(0, 12) ?? '?'}: ${r.report.files} files, ${(r.report.bytes / 1024).toFixed(0)} KB, ${r.report.commitsScanned} commits; exit ${r.status}; ${r.report.findings.length} findings ${JSON.stringify(r.report.counts)}`)
  for (const f of r.report.findings) t.diagnostic(oss.formatFinding(f))
})
