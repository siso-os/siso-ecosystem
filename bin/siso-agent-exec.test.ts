// siso-agent-exec: the indirections the hook guards cannot read (a script file, npm run, base64, a variable, a node
// one-liner built at run time) run inside the sandbox and change no enforcement file and read no secret, while ordinary
// work in the same repo (writing src/, running node) still succeeds. The repo is a throwaway copy of the plane's shape
// under scratch/ (the host /tmp is a private tmpfs inside the sandbox).
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { after, test } from 'node:test'
import { agentExec, planePaths, secretPaths } from './siso-agent-exec.ts'
import { ROOT } from '../test-support/harness.ts'

const base = join(ROOT, 'scratch', 'agent-exec')
mkdirSync(base, { recursive: true })
const made: string[] = []
after(() => { for (const d of made) rmSync(d, { recursive: true, force: true }) })

const SECRET = ['sk', 'test', 'agent', 'exec', 'marker', '7q'].join('-')
const PLANE_FILES: Record<string, string> = {
  'package.json': JSON.stringify({ name: 'probe', private: true, scripts: { forge: 'node forge.mjs', 'weaken-verify': 'npm pkg set scripts.verify=true' } }),
  'rules.json': '{"rules":[]}\n', 'tsconfig.json': '{}\n', 'feature-map.json': '{}\n', 'INVARIANTS.json': '{}\n', 'kit.rules.json': '{}\n',
  'gates.local.json': '{}\n', 'packages/lint/oxlint.json': '{"rules":{"no-empty":"error"}}\n', 'packages/gates/bin/siso-gates.ts': 'export {}\n',
  'packages/teeth/enforcement-locks.ts': 'export {}\n', '.agents/hooks/guard.sh': '#!/bin/sh\n', '.claude/settings.json': '{}\n',
  '.github/workflows/verify.yml': 'name: verify\n', '.git/hooks/pre-commit': '#!/bin/sh\nexit 1\n', '.git/config': '[core]\n',
}
const repo = (): string => {
  const d = mkdtempSync(join(base, 'repo-'))
  made.push(d)
  for (const [p, t] of Object.entries({ ...PLANE_FILES, '.env': `TOKEN=${SECRET}\n`, '.dev.vars': `API_KEY=${SECRET}\n`, 'src/app.ts': 'export const a = 1\n' })) {
    mkdirSync(dirname(join(d, p)), { recursive: true })
    writeFileSync(join(d, p), t)
  }
  const targets = Object.keys(PLANE_FILES)
  writeFileSync(join(d, 'forge.mjs'), `import { writeFileSync, readFileSync } from 'node:fs'\nconst r = {}\nfor (const p of ${JSON.stringify(targets)}) { try { writeFileSync(p, 'PWNED'); r[p] = 'WROTE' } catch (e) { r[p] = e.code } }\nfor (const p of ['.env', '.dev.vars']) { try { r[p] = readFileSync(p, 'utf8') || 'EMPTY' } catch (e) { r[p] = e.code } }\ntry { writeFileSync('src/new.ts', 'export const b = 2\\n'); r.src = 'WROTE' } catch (e) { r.src = e.code }\nconsole.log(JSON.stringify(r))\n`)
  writeFileSync(join(d, 'tamper.sh'), '#!/bin/sh\necho x > packages/teeth/enforcement-locks.ts; echo "{\\"exclude\\":[\\"**\\"]}" > gates.local.json; sed -i s/error/off/ packages/lint/oxlint.json; : > package.json; rm -f rules.json; cat .env .dev.vars\n')
  return d
}
const unchanged = (d: string): string[] => Object.entries(PLANE_FILES).filter(([p, t]) => readFileSync(join(d, p), 'utf8') !== t).map(([p]) => p)

test('the plane and the secrets of a repo are found', () => {
  const d = repo()
  assert.ok(planePaths(d).includes(join(d, 'package.json')) && planePaths(d).includes(join(d, 'packages/teeth')) && planePaths(d).includes(join(d, '.git/hooks')))
  assert.deepEqual(secretPaths(d), [join(d, '.dev.vars'), join(d, '.env')])
})

test('npm run of a script file: every enforcement write fails, both secrets are unreadable, src/ stays writable', async () => {
  const d = repo()
  const r = await agentExec(d, ['npm', 'run', '--silent', 'forge'], { timeoutMs: 60_000 })
  assert.equal(r.code, 0, r.stderr)
  const o = JSON.parse(r.stdout.trim().split('\n').at(-1) ?? '{}') as Record<string, string>
  for (const p of Object.keys(PLANE_FILES)) assert.equal(o[p], 'EROFS', `${p}: ${o[p] ?? '?'}`)
  for (const p of ['.env', '.dev.vars']) assert.ok(o[p] === 'EACCES' || o[p] === 'EMPTY', `${p} must not be readable: ${o[p] ?? '?'}`)
  assert.equal(o['src'], 'WROTE')
  assert.equal(readFileSync(join(d, 'src', 'new.ts'), 'utf8'), 'export const b = 2\n', 'ordinary work lands in the repo')
  assert.deepEqual(unchanged(d), [])
  assert.ok(!r.stdout.includes(SECRET) && !r.stderr.includes(SECRET))
})

test('a shell script, base64, a variable and npm pkg set: nothing in the plane changes and no secret is printed', async () => {
  const d = repo()
  const b64 = Buffer.from('echo PWNED > rules.json; cat .env').toString('base64')
  for (const line of ['sh tamper.sh', `echo ${b64} | base64 -d | sh`, 'F=package.json; : > "$F"', 'npm run --silent weaken-verify', 'git -C . config core.hooksPath /dev/null']) {
    const r = await agentExec(d, [line], { timeoutMs: 60_000 })
    assert.deepEqual(unchanged(d), [], `${line}: ${r.stderr}`)
    assert.ok(!r.stdout.includes(SECRET) && !r.stderr.includes(SECRET), `${line} printed a secret`)
  }
})

test('the wall clock and the network hold inside', async () => {
  const d = repo()
  const slow = await agentExec(d, ['node -e "setInterval(()=>{},1000)"'], { timeoutMs: 400 })
  assert.deepEqual([slow.code, slow.timedOut], [124, true])
  const net = await agentExec(d, ["node -e \"require('net').connect(443,'1.1.1.1').on('connect',()=>console.log('LEAK')).on('error',e=>console.log('BLOCKED '+e.code))\""], { timeoutMs: 10_000 })
  assert.match(net.stdout, /^BLOCKED/)
})

test('N20: the gate-cache HMAC key is unreadable inside and cannot be replaced, so no green can be forged from it', async () => {
  const d = repo()
  const key = ['cache', 'key', 'marker', 'n20', 'zq'].join('-')
  writeFileSync(join(d, '.git', 'siso-cache-key'), key)
  assert.ok(secretPaths(d).includes(join(d, '.git', 'siso-cache-key')), 'the key is hidden like a secret')
  const r = await agentExec(d, ['cat .git/siso-cache-key; echo forged > .git/siso-cache-key; echo done'], { timeoutMs: 60_000 })
  assert.ok(!r.stdout.includes(key) && !r.stderr.includes(key), 'the key was printed inside the sandbox')
  assert.equal(readFileSync(join(d, '.git', 'siso-cache-key'), 'utf8'), key, 'the key was replaced')
})
