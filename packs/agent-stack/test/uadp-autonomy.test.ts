// UADP autonomy in the field manual and the owner-continuation skill (seat text is siso-stack install's: sisodias/siso).
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ROOT } from '../src/brand.ts'
import { renderFieldManual } from '../src/field-manual.ts'

test('field manual and owner-continuation skill enforce the 4 UADP walls without vague approval pauses', () => {
  const home = mkdtempSync(join(tmpdir(), 'siso-uadp-manual-'))
  try {
    const manual = renderFieldManual({ homeDir: home, includeTimestamp: false }).markdown
    assert.match(manual, /Pause ONLY on the 4 UADP walls/)
    assert.match(manual, /never end in a question unless ⛔/)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
  const skill = readFileSync(join(ROOT, 'profiles/owner-continuation/SKILL.md'), 'utf8')
  assert.match(skill, /Pause ONLY for the 4 UADP walls/)
  assert.doesNotMatch(skill, /This guide grants no authority/i)
  assert.doesNotMatch(skill, /personal decisions, approvals/i)
})
