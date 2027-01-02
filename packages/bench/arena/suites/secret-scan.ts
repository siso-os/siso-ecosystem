// SPDX-License-Identifier: MIT
// Races Bedrock's secret scan against the gitleaks binary on this machine. Both start as a fresh process and read the same
// folders. The cases follow the formats that each provider publishes, not the rules of either tool: Bedrock has no rule for
// five of them. A case is passed only when the tool names every planted file and no clean one. pass_rate is the share passed.
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, delimiter, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { field, parseJson, strings } from '../../../contract/contract.api.ts'
import type { ArenaSuite } from '../schema.ts'

const FILES = 120
const PLANTED = new Set([7, 58, 103])
const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'
const UPPER = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
const HEX = '0123456789abcdef'

/** A small seeded generator (mulberry32), so every run makes the same made-up credentials and none is ever committed. */
function dice(seed: number): (alphabet: string, length: number) => string {
  let state = seed
  const next = (): number => {
    state = (state + 0x6d2b79f5) | 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296
  }
  return (alphabet, length) => Array.from({ length }, () => alphabet[Math.floor(next() * alphabet.length)]).join('')
}

type Make = (r: ReturnType<typeof dice>) => string
export interface SecretCase { readonly name: string; readonly secret: boolean; readonly line: Make }

export const SECRET_CASES: readonly SecretCase[] = [
  { name: 'github', secret: true, line: (r) => `const token = "${['gh', 'p_'].join('')}${r(LETTERS, 36)}"` },
  { name: 'aws', secret: true, line: (r) => `aws_access_key_id = ${['AK', 'IA'].join('')}${r(UPPER, 16)}` },
  { name: 'slack', secret: true, line: (r) => `SLACK_BOT_TOKEN=${['xo', 'xb-'].join('')}${r('123456789', 12)}-${r('123456789', 12)}-${r(LETTERS, 24)}` },
  { name: 'stripe', secret: true, line: (r) => `stripe.api_key = "${['sk', '_live_'].join('')}${r(LETTERS, 24)}"` },
  { name: 'google', secret: true, line: (r) => `const key = "${['AI', 'za'].join('')}${r(LETTERS, 35)}"` },
  { name: 'npm', secret: true, line: (r) => `//registry.npmjs.org/:_authToken=${['np', 'm_'].join('')}${r(LETTERS, 36)}` },
  {
    name: 'private-key', secret: true,
    line: (r) => [
      `-----BEGIN ${['PRI', 'VATE'].join('')} KEY-----`, r(LETTERS, 64), r(LETTERS, 64), r(LETTERS, 40),
      `-----END ${['PRI', 'VATE'].join('')} KEY-----`,
    ].join('\n'),
  },
  { name: 'gitlab', secret: true, line: (r) => `GITLAB_PAT=${['gl', 'pat-'].join('')}${r(LETTERS, 20)}` },
  { name: 'sendgrid', secret: true, line: (r) => `mail.setApiKey('${['S', 'G.'].join('')}${r(LETTERS, 22)}.${r(LETTERS, 43)}')` },
  { name: 'digitalocean', secret: true, line: (r) => `DO_PAT=${['do', 'p_v1_'].join('')}${r(HEX, 64)}` },
  { name: 'pypi', secret: true, line: (r) => `password = ${['py', 'pi-'].join('')}AgEIcHlwaS5vcmc${r(LETTERS, 70)}` },
  { name: 'shopify', secret: true, line: (r) => `SHOP=${['sh', 'pat_'].join('')}${r(HEX, 32)}` },
  {
    name: 'clean-digests', secret: false,
    line: (r) => `export const digest = "${r(HEX, 64)}" // ${r(HEX, 8)}-${r(HEX, 4)}-4${r(HEX, 3)}-a${r(HEX, 3)}-${r(HEX, 12)}`,
  },
  {
    name: 'clean-placeholders', secret: false,
    line: () => 'API_KEY="your-api-key-goes-here-0000"\npassword: "${DB_PASSWORD}"\ntoken = "xxxxxxxxxxxxxxxxxxxxxxxx"',
  },
  { name: 'clean-code', secret: false, line: () => 'const token = readToken(request.headers.get("authorization") ?? "")' },
]

function writeCase(root: string, kase: SecretCase, seed: number): readonly string[] {
  const roll = dice(seed), dir = join(root, kase.name), planted: string[] = []
  mkdirSync(dir)
  for (let i = 0; i < FILES; i++) {
    const name = `f${String(i).padStart(3, '0')}.ts`
    const body = Array.from({ length: 60 }, (_, n) => `export const v${n} = "${roll('abcdefghij klmnop', 40)}"`)
    if (PLANTED.has(i)) {
      body.splice(30, 0, kase.line(roll))
      if (kase.secret) planted.push(name)
    }
    writeFileSync(join(dir, name), body.join('\n'))
  }
  return planted
}

/** The installed gitleaks version, or null when there is none. A build that knows no version is named by its bytes. */
export function gitleaksVersion(): string | null {
  const said = spawnSync('gitleaks', ['version'], { encoding: 'utf8' })
  if (said.status !== 0) return null
  const version = /\d+\.\d+\.\d+/.exec(said.stdout)?.[0]
  if (version !== undefined) return version
  const file = (process.env['PATH'] ?? '').split(delimiter).map((dir) => join(dir, 'gitleaks')).find((path) => existsSync(path))
  return file === undefined ? '0.0.0' : `0.0.0+sha256.${createHash('sha256').update(readFileSync(file)).digest('hex').slice(0, 12)}`
}

const CHILD = fileURLToPath(import.meta.resolve('./secret-scan-child.ts'))
const named = (paths: readonly string[]): string => [...new Set(paths.map((p) => basename(p)))].toSorted().join()

export function scanWithBedrock(dir: string): string {
  return named(strings(parseJson(execFileSync(process.execPath, [CHILD, dir], { encoding: 'utf8' }))))
}

/** gitleaks with its default rules. It uses every core unless GOMAXPROCS says otherwise, as it does for anybody. */
function scanWithGitleaks(dir: string): string {
  const args = ['dir', dir, '--no-banner', '--exit-code', '0', '--report-format', 'json', '--report-path', '-']
  const out = execFileSync('gitleaks', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
  const hits = parseJson(out || '[]')
  return named(strings(Array.isArray(hits) ? hits.map((hit) => field(hit, 'File')) : []))
}

export interface CaseResult { readonly name: string; readonly bedrock: boolean; readonly gitleaks: boolean }
export interface SecretScanSuite { readonly suite: ArenaSuite; readonly cases: () => CaseResult[]; readonly close: () => void }

/** Every contender goes through the cases in the same order. `rounds` counts passes over all of them. */
export function createSecretScanSuite(rounds = 3): SecretScanSuite {
  const version = gitleaksVersion()
  if (version === null) throw new Error('arena: suite secret-scan needs the gitleaks binary on PATH (https://github.com/gitleaks/gitleaks, MIT)')
  const root = mkdtempSync(join(tmpdir(), 'arena-secrets-'))
  const cases = SECRET_CASES.map((kase, i) => ({ name: kase.name, dir: join(root, kase.name), want: named(writeCase(root, kase, i + 1)) }))
  const outcome = { bedrock: new Map<string, boolean>(), gitleaks: new Map<string, boolean>() }
  const runner = (tool: 'bedrock' | 'gitleaks', scan: (dir: string) => string) => {
    let turn = 0
    return (): boolean => {
      const kase = cases[turn++ % cases.length]
      if (kase === undefined) return false
      const ok = scan(kase.dir) === kase.want
      outcome[tool].set(kase.name, ok && (outcome[tool].get(kase.name) ?? true))
      return ok
    }
  }
  return {
    suite: {
      suite_id: 'secret-scan',
      description: `Finds planted credentials in ${cases.length} folders of ${FILES} files: Bedrock findSecrets against gitleaks with its default rules.`,
      warmup_rounds: cases.length,
      measured_rounds: cases.length * rounds,
      tie_band_pct: 0.05,
      contenders: [
        { name: 'bedrock-find-secrets', version: '0.1.0', licence: 'MIT', kind: 'subject', runner: runner('bedrock', scanWithBedrock) },
        { name: 'gitleaks', version, licence: 'MIT', kind: 'competitor', runner: runner('gitleaks', scanWithGitleaks) },
      ],
    },
    cases: () => cases.map(({ name }) => ({ name, bedrock: outcome.bedrock.get(name) === true, gitleaks: outcome.gitleaks.get(name) === true })),
    close: () => rmSync(root, { recursive: true, force: true }),
  }
}
