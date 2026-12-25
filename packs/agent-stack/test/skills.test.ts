import { createHash } from 'node:crypto'
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { ROOT } from '../src/brand.ts'
import { DMI_KEY, loadPackets, loadSkills, parseFrontmatter, validateSkill, listPacketDirs, listSkillDirs, MAX_LINES } from '../src/skills.ts'
import { SAMPLES, creatorList } from './helpers.ts'
import { must } from '../src/must.ts'

const EXPECTED = ['100x-roi', 'attack-premise', 'bedrock-hub', 'blinded-eval', 'code-search', 'correct', 'explain', 'first-principles', 'full-send', 'handover',
  'output', 'poteto-engineering', 'showing-cool-demos', 'siso-audit-worker', 'siso-client-birth', 'siso-deep-shard-audit', 'siso-software-hub',
    'siso-speed-audit', 'siso-ui-hub', 'ui-design-bar', 'unslop']
const EXPECTED_PACKETS = [
  'infra-client-credits-and-tiers',
  'infra-colab-gpu',
  'infra-free-compute-atlas',
  'infra-gcp-spot',
  'infra-local-models-radar',
  'playbook-fleet-velocity',
  'playbook-god-prompting',
  'playbook-repo-map-and-stack-loop',
  'playbook-rob-github-and-distill',
  'vision-founder-north-star',
]
const good = (name = 'demo', extra = '') =>
  `---\nname: ${name}\ndescription: A short description.\ntriggers:\n  - when needed\n---\n\n# ${name}\n\nBody line.\n${extra}`
const msgs = (name: string, text: string) => validateSkill(name, text).map((i) => i.msg)

// ---- frontmatter parser ----
test('parseFrontmatter reads scalars, quoted strings, inline lists and block lists', () => {
  const fm = parseFrontmatter('---\nname: a\ndescription: "quoted: yes"\ntags: [x, "y"]\ntriggers:\n  - one\n  - "two"\n---\nbody')
  assert.deepEqual(fm.errors, [])
  assert.deepEqual(fm.data, { name: 'a', description: 'quoted: yes', tags: ['x', 'y'], triggers: ['one', 'two'] })
  assert.equal(fm.body, 'body')
})
test('parseFrontmatter refuses a file without an opening ---', () => {
  assert.match(must(parseFrontmatter('name: a\n').errors[0]), /must start with ---/)
})
test('parseFrontmatter refuses an unclosed block', () => {
  assert.match(must(parseFrontmatter('---\nname: a\n').errors[0]), /no closing ---/)
})
test('parseFrontmatter reports duplicate keys and unparsable lines', () => {
  const fm = parseFrontmatter('---\nname: a\nname: b\n???\n---\n')
  assert.ok(fm.errors.some((e) => /duplicate key "name"/.test(e)))
  assert.ok(fm.errors.some((e) => /cannot parse line/.test(e)))
})
test('parseFrontmatter tolerates CRLF line endings and comments', () => {
  const fm = parseFrontmatter('---\r\n# note\r\nname: a\r\ntriggers: [t]\r\n---\r\nbody')
  assert.deepEqual(fm.errors, [])
  assert.deepEqual(fm.data, { name: 'a', triggers: ['t'] })
})

// ---- validateSkill ----
test('a minimal well-formed skill is accepted', () => assert.deepEqual(msgs('demo', good()), []))
test('name must match its directory', () => assert.match(msgs('other', good()).join(), /must match its directory "other"/))
test('name must be lowercase a-z0-9-', () => assert.match(msgs('Bad_Name', good('Bad_Name')).join(), /lowercase a-z0-9-/))
test('a missing or empty description is refused', () => {
  assert.match(msgs('demo', good().replace('description: A short description.\n', '')).join(), /description: required/)
  assert.match(msgs('demo', good().replace('A short description.', '""')).join(), /description: required/)
})
test('an over-long description is refused', () => {
  assert.match(msgs('demo', good().replace('A short description.', 'x'.repeat(401))).join(), /under 400/)
})
test('missing, empty or blank triggers are refused', () => {
  assert.match(msgs('demo', good().replace('triggers:\n  - when needed\n', '')).join(), /triggers/)
  assert.match(msgs('demo', good().replace('triggers:\n  - when needed\n', 'triggers: []\n')).join(), /triggers/)
  assert.match(msgs('demo', good().replace('triggers:\n  - when needed\n', 'triggers:\n  - ""\n')).join(), /triggers/)
})
test('149 lines pass and 150 lines fail', () => {
  const fill = (n: number) => good('demo', 'x\n'.repeat(n))
  const at = (text: string) => text.trimEnd().split('\n').length
  const ok = fill(MAX_LINES - at(fill(0)))
  assert.equal(at(ok), MAX_LINES)
  assert.deepEqual(msgs('demo', ok), [])
  assert.match(msgs('demo', fill(MAX_LINES - at(fill(0)) + 1)).join(), /must be < 150/)
})
test('an empty body is refused', () => assert.match(msgs('demo', '---\nname: demo\ndescription: d\ntriggers: [t]\n---\n').join(), /body: empty/))
for (const prefix of ['/Users/someone/work', '/home/someone/work', 'C:\\Users\\someone', '~/.agents/skills']) {
  test(`an absolute or home path is a leak: ${prefix.slice(0, 8)}`, () => {
    const issues = validateSkill('demo', good('demo', `See ${prefix}\n`))
    assert.ok(issues.some((i) => i.leak && /abs-path/.test(i.msg)), JSON.stringify(issues))
  })
}
for (const [kind, value] of Object.entries(SAMPLES)) {
  test(`the leak gate refuses ${kind} inside a skill, and never echoes it`, () => {
    const issues = validateSkill('demo', good('demo', `Note: ${value}\n`))
    assert.ok(issues.some((i) => i.leak && i.msg.startsWith('privacy:')), `${kind} not caught`)
    assert.ok(issues.every((i) => !i.msg.includes(value)), `${kind} was echoed`)
  })
}
test('a real creator token (hash list) is a leak in a skill', () => {
  const issues = validateSkill('demo', good('demo', 'Ask Quillmoss about it.\n'), { creatorHashes: [creatorList()] })
  assert.ok(issues.some((i) => i.leak && /creator/.test(i.msg)))
})

// ---- the shipped pack ----
const skills = loadSkills(ROOT)
const packets = loadPackets(ROOT)
test('the pack is exactly the curated skills and ten on-demand sub-skill packets', () => {
  assert.deepEqual(listSkillDirs(ROOT), EXPECTED)
  assert.equal(skills.length, EXPECTED.length)
  assert.deepEqual(listPacketDirs(ROOT), EXPECTED_PACKETS)
  assert.equal(packets.length, 10)
})
for (const p of packets) {
  test(`packet/${p.name}: valid, 30-140 lines, 2+ triggers, ends with Done means, listed in bedrock-hub`, () => {
    assert.deepEqual(p.issues, [])
    assert.ok(p.lines >= 30 && p.lines <= 140, `${p.lines} lines`)
    assert.equal(p.data['name'], p.name)
    assert.ok(Array.isArray(p.data['triggers']) && p.data['triggers'].length >= 2)
    assert.match(p.text, /^## Done means$/m)
    assert.ok(readFileSync(join(ROOT, 'skills/bedrock-hub/SKILL.md'), 'utf8').includes(`packets/${p.name}/SKILL.md`))
  })
}
for (const s of skills) {
  test(`${s.name}: valid, with no issues`, () => assert.deepEqual(s.issues, []))
  test(`${s.name}: 50 to 140 lines`, () => assert.ok(s.lines >= 50 && s.lines <= 140, `${s.lines} lines`))
  test(`${s.name}: frontmatter name, description and 2+ triggers`, () => {
    assert.equal(s.data['name'], s.name)
    assert.ok(typeof s.data['description'] === 'string' && s.data['description'].length > 40)
    assert.ok(Array.isArray(s.data['triggers']) && s.data['triggers'].length >= 2)
  })
  test(`${s.name}: ends with a "Done means" exit and holds no personal path`, () => {
    assert.match(s.text, /^## Done means$/m)
    assert.doesNotMatch(s.text, /\/Users\/|\/home\/|~\//)
  })
  test(`${s.name}: the boot file lists it`, () => {
    assert.ok(readFileSync(join(ROOT, 'AGENTS.stack.md'), 'utf8').includes(`\`${s.name}\``))
  })
}
test('first-principles carries the five steps, the five questions and the one-way door rule', () => {
  const t = must(skills.find((s) => s.name === 'first-principles')).text
  for (const w of ['Question the requirement', 'Delete the part', 'Simplify', 'Speed up', 'Automate last', 'physical floor', 'one-way door',
    'Simple is not easy']) {
    assert.ok(t.includes(w), `missing "${w}"`)
  }
  assert.equal([...t.matchAll(/^\d\. \*\*.+\?\*\*/gm)].length, 5, 'five pre-flight questions')
})
test('poteto-engineering names seven numbered layers', () => {
  const t = must(skills.find((s) => s.name === 'poteto-engineering')).text
  const rows = [...t.matchAll(/^\| ([1-7]) \|/gm)].map((m) => m[1])
  assert.deepEqual(rows, ['1', '2', '3', '4', '5', '6', '7'])
})
test('100x-roi scores the five compounding axes', () => {
  const t = must(skills.find((s) => s.name === '100x-roi')).text
  for (const axis of ['Tokens', 'Cycle speed', 'Abstractions', 'Reliability', 'Cash conversion']) assert.ok(t.includes(`| ${axis} |`), axis)
  assert.match(t, /1\.02x/)
})
test('showing-cool-demos wires brand.json, cyto-showcase, the design bar and both viewports', () => {
  const t = must(skills.find((s) => s.name === 'showing-cool-demos')).text
  for (const w of ['clients/<client>/brand.json', 'bin/siso-showcase.ts', 'design-bar.md', '390 px', '1280 px', '7:1', 'One card, one point', 'unchecked']) {
    assert.ok(t.includes(w), `missing "${w}"`)
  }
  for (const kind of ['| Code |', '| Docs |', '| Tests |', '| UI |']) assert.ok(t.includes(kind), kind)
})
test('ui-design-bar fixes the contrast table, both viewports and the SVG rule', () => {
  const t = must(skills.find((s) => s.name === 'ui-design-bar')).text
  for (const w of ['7:1', '4.5:1', '3:1', '390 px', '1280 px', 'inline SVG', 'semantic', 'rhythm']) assert.ok(t.toLowerCase().includes(w.toLowerCase()), w)
})
test('siso-client-birth has five phases and a T3 receipt', () => {
  const t = must(skills.find((s) => s.name === 'siso-client-birth')).text
  assert.equal([...t.matchAll(/^## Phase \d/gm)].length, 5)
  for (const w of ['Postgres 16', 'birth-receipt.json', 'T3', 'drill data', 'bedrock']) assert.ok(t.includes(w), w)
})
test('code-search routes to rg, fd, ast-grep and git', () => {
  const t = must(skills.find((s) => s.name === 'code-search')).text
  for (const w of ['`rg', '`fd', '`ast-grep', 'git log -S']) assert.ok(t.includes(w), w)
})

// ---- repo-wide budgets ----
test('every source and test file is at most 250 lines', () => {
  const over: string[] = []
  // A file `siso adopt` copied is kept short where it is written. Edited here, its hash no longer matches and the cap holds again.
  const copied = JSON.parse(readFileSync(join(ROOT, '.upstream-graft.json'), 'utf8')).modules['trace-lock'].files
  const isCopy = (rel: string, text: string) => copied[rel] === createHash('sha256').update(text).digest('hex')
  const walk = (dir: string) => {
    for (const n of readdirSync(dir)) {
      if (['.git', 'out', 'node_modules'].includes(n)) continue
      const p = join(dir, n)
      if (statSync(p).isDirectory()) walk(p)
      else if (/\.(ts|md|json)$/.test(n)) {
        const text = readFileSync(p, 'utf8'), rel = p.slice(ROOT.length + 1)
        if (text.trimEnd().split('\n').length > 250 && !isCopy(rel, text)) over.push(rel)
      }
    }
  }
  walk(ROOT)
  assert.deepEqual(over, [])
})
test('package.json pins only sandbox-runtime and is version 1.3.0', () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
  assert.equal(pkg.version, '1.3.0')
  assert.deepEqual(pkg.dependencies, { '@anthropic-ai/sandbox-runtime': '0.0.83' })
  for (const k of ['devDependencies', 'optionalDependencies', 'peerDependencies']) assert.equal(pkg[k], undefined, k)
})

// Check the opt-in markers in the distributed guides.
test('disable-model-invocation accepts true or false, refuses anything else, and stays optional', () => {
  assert.deepEqual(msgs('demo', good()), [])
  for (const v of ['true', 'false']) assert.deepEqual(msgs('demo', good().replace('triggers:', `${DMI_KEY}: ${v}\ntriggers:`)), [])
  assert.match(msgs('demo', good().replace('triggers:', `${DMI_KEY}: yes\ntriggers:`)).join(), /disable-model-invocation: must be true or false/)
  assert.match(msgs('demo', good().replace('triggers:', `${DMI_KEY}:\ntriggers:`)).join(), /disable-model-invocation/)
})
test('skills stay model-invocable and only packets, reached through bedrock-hub, declare disable-model-invocation', () => {
  const wrong = [...skills.filter((s) => s.data[DMI_KEY] === 'true'), ...packets.filter((s) => s.data[DMI_KEY] !== 'true')]
  assert.deepEqual(wrong.map((s) => s.name), [])
})
