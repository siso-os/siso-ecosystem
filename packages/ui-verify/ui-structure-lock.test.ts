import assert from 'node:assert/strict'
import { test } from 'node:test'
import { must } from '../../test-support/support.ts'
import { compareScreens, controlsOf, lockFeature, toJson, verifyLock, type FeatureMap } from './ui-structure-lock.ts'

const PROFILE = `
<main><h1>Your profile</h1>
<form aria-label="Creator profile" action="/v2/creators/me">
  <input type="hidden" name="csrf" value="x">
  <label for="dn">Display name</label><input id="dn" name="displayName" type="text" required>
  <label>Bio <textarea name="bio"></textarea></label>
  <label for="tz">Time zone</label><select id="tz" name="timezone"><option>UTC</option></select>
  <fieldset><legend>Payout</legend>
    <label><input type="checkbox" name="autoPayout"> Pay out automatically</label>
    <input name="iban" aria-label="IBAN" placeholder="VN00 ...">
  </fieldset>
  <button type="submit">Save profile</button>
  <a href="/v2/creators/me/export">Export my data</a>
  <button hidden>Secret admin</button>
</form></main>`
const MAP = (): FeatureMap => ({ version: 1, features: [lockFeature('onboarding.profile', 'A creator can set her display name, bio, time zone and payout', 'profile', PROFILE)] })
const verify = (html: string) => verifyLock(MAP(), { profile: html })

test('control tree: roles, accessible names, field names and form/fieldset scopes are extracted', () => {
  const c = controlsOf(PROFILE)
  const f = (field: string) => must(c.find((x) => x.field === field))
  assert.deepEqual(f('displayName'), { scope: 'main > form "Creator profile"', role: 'textbox', name: 'Display name', field: 'displayName' })
  assert.equal(f('bio').name, 'Bio'); assert.equal(f('timezone').role, 'combobox')
  assert.deepEqual(f('autoPayout'), { scope: 'main > form "Creator profile" > fieldset "Payout"', role: 'checkbox', name: 'Pay out automatically', field: 'autoPayout' })
  assert.equal(f('iban').name, 'IBAN')
  assert.deepEqual(c.filter((x) => x.role === 'button' || x.role === 'link').map((x) => `${x.role}:${x.name}`), ['button:Save profile', 'link:Export my data'])
  assert.ok(!c.some((x) => x.field === 'csrf' || x.name === 'Secret admin'), 'hidden controls are not part of the user-facing surface')
  assert.equal(c.length, 7)
})

test('unchanged and ADDED controls pass: built UI is locked, new work adds', () => {
  assert.equal(verify(PROFILE).ok, true)
  const r = verify(PROFILE.replace('<button type="submit">', '<label for="n">Nickname</label><input id="n" name="nickname"><button type="submit">'))
  assert.equal(r.ok, true); assert.deepEqual(r.added.map((a) => a.field), ['nickname'])
})

test('planted: removing a locked form field FAILS and prints the exact missing field name', () => {
  const r = verify(PROFILE.replace('<label for="dn">Display name</label><input id="dn" name="displayName" type="text" required>', ''))
  assert.equal(r.ok, false)
  assert.equal(r.failures.length, 1)
  assert.equal(must(r.failures[0]).kind, 'missing')
  assert.match(r.report, /MISSING textbox "Display name" \(field "displayName"\) in main > form "Creator profile" \[feature onboarding\.profile, screen profile\]/)
})

test('planted: removing the submit button, a checkbox inside a fieldset and a link each FAIL', () => {
  assert.match(verify(PROFILE.replace('<button type="submit">Save profile</button>', '')).report, /MISSING button "Save profile"/)
  assert.match(verify(PROFILE.replace('<input type="checkbox" name="autoPayout">', '')).report, /MISSING checkbox|RENAMED|MOVED|MISSING/)
  assert.match(verify(PROFILE.replace(/<a href[^>]*>Export my data<\/a>/, '')).report, /MISSING link "Export my data"/)
})

test('planted: renaming the button text or a field label FAILS (renamed-label names the field)', () => {
  const b = verify(PROFILE.replace('Save profile', 'Submit'))
  assert.equal(b.ok, false); assert.match(b.report, /MISSING button "Save profile"/)
  const l = verify(PROFILE.replace('<label for="dn">Display name</label>', '<label for="dn">Stage name</label>'))
  assert.equal(must(l.failures[0]).kind, 'renamed-label')
  assert.match(l.report, /RENAMED label of field "displayName": locked "Display name", now "Stage name"/)
})

test('planted: renaming the field name FAILS (renamed-field), as does moving a control to another form', () => {
  const n = verify(PROFILE.replace('name="displayName"', 'name="display_name"'))
  assert.equal(must(n.failures[0]).kind, 'renamed-field')
  assert.match(n.report, /RENAMED field textbox "Display name": locked "displayName", now "display_name"/)
  const moved = verify(PROFILE.replace('<button type="submit">Save profile</button>', '').replace('</main>', '<form aria-label="Other"><button>Save profile</button></form></main>'))
  assert.equal(must(moved.failures[0]).kind, 'moved'); assert.match(moved.report, /MOVED button "Save profile"/)
})

test('a missing screen fails loudly, and the map round-trips through JSON', () => {
  const r = verifyLock(MAP(), {})
  assert.deepEqual(r.failures.map((f) => f.kind), ['no-screen'])
  assert.deepEqual(JSON.parse(toJson(MAP())), MAP())
})

test('names come from aria-labelledby, wrapping labels, entities and nested text; duplicate labels are matched one-to-one', () => {
  const html = `<form><span id="a">Tip &amp; chat</span><input name="x" aria-labelledby="a"><button><b>Go</b> now</button><input name="y"><input name="y"></form>`
  assert.deepEqual(controlsOf(html).map((c) => c.name), ['Tip & chat', 'Go now', '', ''])
  const m: FeatureMap = { version: 1, features: [lockFeature('f', 't', 's', html)] }
  assert.equal(verifyLock(m, { s: html }).ok, true)
  assert.equal(verifyLock(m, { s: html.replace('<input name="y">', '') }).ok, false, 'dropping one of two same-named controls still fails')
})

test('non-vacuous parity: a lock with no controls or two screens that render nothing match only vacuously and fail', () => {
  const EMPTY = '<main></main>'
  const emptyMap: FeatureMap = { version: 1, features: [lockFeature('blank', 'a screen that locks nothing', 'blank', EMPTY)] }
  const r = verifyLock(emptyMap, { blank: EMPTY })
  assert.equal(r.ok, false)
  assert.equal(must(r.failures[0]).kind, 'vacuous')
  assert.match(r.report, /VACUOUS/)
  assert.equal(compareScreens(EMPTY, '<div>nothing</div>').verdict, 'VACUOUS')
  assert.equal(compareScreens(PROFILE, EMPTY).verdict, 'DIFF')
  assert.equal(compareScreens(PROFILE, PROFILE).verdict, 'PASS')
  assert.equal(verify(PROFILE).ok, true)
})
