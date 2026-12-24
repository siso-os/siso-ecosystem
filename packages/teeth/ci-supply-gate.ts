// Ignored output is never committed or published. Force-added paths stay in the index and must be scanned, even under .out.
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { field, parseJson, sha256 } from '../contract/contract.api.ts'
import { askOnce, findOnPath, gitRead, keptRun, upwards } from '../host/index.ts'
import { listFiles } from '../rewrite-gates/index.ts'
export type GateExit = 0 | 1 | 2
export type SupplyTool = 'actionlint' | 'zizmor' | 'dotenv-linter' | 'betterleaks' | 'gitleaks' | 'osv-scanner'
export interface SupplyFinding { readonly tool: string; readonly detail: string }
export interface SupplyResult {
  readonly exit: GateExit; readonly findings: readonly SupplyFinding[]; readonly ran: readonly string[]
  readonly checked: { readonly workflows: number; readonly envFiles: number; readonly files: number; readonly lockfiles: number }
  readonly notes: readonly string[]
}
export interface SupplyOptions {
  readonly root: string; readonly osv?: boolean; readonly secrets?: 'betterleaks' | 'gitleaks' | undefined
  readonly bins?: Partial<Record<SupplyTool, string>>; readonly env?: NodeJS.ProcessEnv
}
export const ENV_TEMPLATE = /(?:^|\.)env(?:\.[\w-]+)*\.(?:example|sample|template|dist|defaults)$/
/** What the three linters listen to. */
const TOOL_ENV = /^(?:ACTIONLINT|SHELLCHECK|ZIZMOR|DOTENV_LINTER|NO_COLOR$|LANG$|LC_)/
const LOCKFILES = new Set(['package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'Cargo.lock', 'go.mod',
  'Gemfile.lock', 'composer.lock', 'poetry.lock', 'uv.lock', 'Pipfile.lock', 'requirements.txt', 'pubspec.lock', 'mix.lock'])

export interface Inventory { workflows: string[]; envFiles: string[]; files: string[]; lockfiles: string[] }
/** What git holds of each file nobody touched since: then its name for the content stands for reading it. */
const blobs = new WeakMap<Inventory, ReadonlyMap<string, string>>()

export function inventory(dir: string): Inventory {
  const root = realpathSync.native(dir), names = new Map<string, string>(), folders = new Map<string, boolean>()
  const git = gitRead(root, ['ls-files', '-z', '--cached', '-s', '-v'])
  const more = git.status === 0 ? gitRead(root, ['ls-files', '-z', '-t', '--others', '--modified', '--exclude-standard']) : git
  // `H <mode> <id> 0<tab><path>`: any other letter is a file git was told not to look at, any other digit a merge that is not done.
  for (const row of more.status === 0 ? git.out.toString().split('\0') : []) {
    const m = /^(\S) \d+ ([0-9a-f]+) (\d)\t(.+)$/s.exec(row)
    if (m) names.set(m[4] ?? '', m[1] === 'H' && m[3] === '0' ? m[2] ?? '' : '')
  }
  for (const row of more.status === 0 ? more.out.toString().split('\0') : []) if (row !== '') names.set(row.slice(2), '')
  const own = (d: string): boolean => {
    const known = folders.get(d) ?? realpathSync.native(join(root, d)) === join(root, d)
    folders.set(d, known)
    return known
  }
  const ids = new Map<string, string>()
  const files = more.status === 0 ? [...names].filter(([f, id]) => {
    const s = lstatSync(join(root, f), { throwIfNoEntry: false })
    if (!s?.isFile() || !own(dirname(f))) return false
    if (id !== '') ids.set(f, `${id} ${String(s.size)}`) // the size too: the same blob can be checked out as its LFS pointer or as the file
    return true
  }).map(([f]) => f).toSorted()
    : more.err.includes('not a git repository') && !existsSync(join(root, '.git'))
      ? listFiles(root, { skipDirs: ['.git', 'node_modules', '.out', 'scratch', '.beads', '.siso', '.bedrock', '.siso-kit'] }) : []
  const found = { files, workflows: files.filter(f => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(f)),
    envFiles: files.filter(f => ENV_TEMPLATE.test(basename(f))), lockfiles: files.filter(f => LOCKFILES.has(basename(f))) }
  blobs.set(found, ids)
  return found
}

const blobId = (bytes: Buffer, kind: 'sha1' | 'sha256'): string => createHash(kind).update(`blob ${String(bytes.length)}\0`).update(bytes).digest('hex')

interface Part { readonly ran: string[]; readonly findings: SupplyFinding[]; readonly broken: SupplyFinding[] }
const part = (): Part => ({ ran: [], findings: [], broken: [] })

/** What each secret scanner said to `version` in this process: starting one costs more than reading a small tree. */
const versions = new Map<string, Promise<{ status: number | null; stdout: string }>>()

/** The scanners run side by side; what they say is read in one fixed order, so the report does not depend on which ends first. */
export async function runCiSupplyGate(o: SupplyOptions): Promise<SupplyResult> {
  const root = resolve(o.root), found = inventory(root), { files, workflows: w, envFiles: e, lockfiles } = found, ids = blobs.get(found)
  const checked = { workflows: w.length, envFiles: e.length, files: files.length, lockfiles: o.osv ? lockfiles.length : 0 }
  const notes: string[] = [], env = o.env ?? process.env
  /** `status` is null when the tool did not start, was stopped or said more than is kept: never a pass. */
  const run = (t: SupplyTool, args: string[], cwd = root) => new Promise<{ status: number | null; stdout: string; stderr: string }>((done) => {
    const opts = { cwd, encoding: 'utf8', env: { ...env, NO_COLOR: '1' }, timeout: 300_000, maxBuffer: 64 << 20 } as const
    try {
      execFile(o.bins?.[t] ?? t, args, opts, (err, stdout, stderr) => {
        done({ status: err === null ? 0 : typeof err.code === 'number' ? err.code : null, stdout, stderr })
      }).stdin?.end()
    } catch (err) { done({ status: null, stdout: '', stderr: String(err) }) } // a file this system cannot run at all
  })
  /** With `reads`, all that the tool reads: then what it said stands until one of them changes. */
  const judge = async (tool: SupplyTool, args: string[], re: RegExp, reads?: readonly string[], starts: readonly string[] = []): Promise<Part> => {
    const kept = reads && keptRun({ bin: findOnPath(o.bins?.[tool] ?? tool, env['PATH']), args, cwd: root, env, reads, starts, hears: TOOL_ENV })
    const { ran, findings, broken } = part(), r = kept?.said ?? await run(tool, args), s = r.status, out = `${r.stdout}${r.stderr}`
    if (s !== null) ran.push(tool)
    if (s === 0) { kept?.keep(r); return { ran, findings, broken } }
    const bad = tool === 'zizmor' ? s !== null && s >= 10 && s <= 14 : s === 1
    const lines = bad && args.length > 1 ? out.split('\n').filter(l => re.test(l)) : []
    if (!lines.length) broken.push({ tool, detail: s === null ? `${tool} MISSING or failed` : `${tool} exited ${s}: ${out.slice(-300)}` })
    else kept?.keep(r)
    for (const line of lines) findings.push({ tool, detail: line.trim() })
    return { ran, findings, broken }
  }
  if (!files.length) return { exit: 2, findings: [{ tool: 'inventory', detail: `${root} holds 0 files: nothing would be checked` }], ran: [], checked, notes }
  // A workflow names the actions of its own repo, and shellcheck reads its settings here, above and at home.
  const github = [join(root, '.github'), ...w.flatMap((f) => [...readFileSync(join(root, f), 'utf8').matchAll(/uses:\s*['"]?(\.\/[^\s'"#]+)/g)]
    .flatMap((m) => ['action.yml', 'action.yaml'].map((n) => join(root, m[1] ?? '', n))))]
  const home = env['HOME'] ?? homedir(), shell = ['.shellcheckrc', 'shellcheckrc']
  const settings = [...upwards(root, shell), ...upwards(home, shell), join(env['XDG_CONFIG_HOME'] || join(home, '.config'), 'shellcheckrc')]
  const [actions, zizmor, dotenv] = [
    judge('actionlint', w.length ? ['-no-color', ...w] : ['-version'], /:\d+:\d+: /, [...github, ...settings], ['shellcheck', 'pyflakes']),
    judge('zizmor', w.length ? ['--offline', '--no-progress', '--min-severity', 'low', '--format', 'plain', ...w] : ['--version'],
      /^\w+\[[\w-]+\]/, [...github, ...upwards(root, ['zizmor.yml', 'zizmor.yaml'])]),
    judge('dotenv-linter', e.length ? ['--plain', 'check', '--skip-updates', ...e] : ['--version'], /:\d+ \w+: /, e.map((f) => join(root, f)))]
  const tool = o.secrets ?? (findOnPath(o.bins?.betterleaks ?? 'betterleaks', env['PATH']) ? 'betterleaks' : 'gitleaks')
  const secret = part()
  const scan = async (dir: string): Promise<void> => {
    const { ran, findings, broken } = secret
    const { status, stdout: version } = await askOnce(versions, findOnPath(o.bins?.[tool] ?? tool, env['PATH']), () => run(tool, ['version']))
    if (status !== 0 || !version.trim()) return void broken.push({ tool, detail: `${tool} MISSING or version unavailable` })
    ran.push(tool)
    const config = ['.betterleaks.toml', '.gitleaks.toml'].find(f => files.includes(f)) || env[tool.toUpperCase() + '_CONFIG'] || env['GITLEAKS_CONFIG']
    const ignore = (tool === 'betterleaks' ? ['.betterleaksignore', '.gitleaksignore'] : ['.gitleaksignore']).find(f => files.includes(f))
    const rules = config ? readFileSync(resolve(root, config), 'utf8') : [env['BETTERLEAKS_CONFIG_TOML'], env['GITLEAKS_CONFIG_TOML']]
    const policy = sha256(JSON.stringify([tool, version, config, rules, ignore, ignore && sha256(readFileSync(join(root, ignore)))]))
    const cache = join(env['XDG_CACHE_HOME'] || join(homedir(), '.cache'), 'siso', `clean-${policy}`)
    const reusable = !/^\s*(?:extend\.)?path\s*=/m.test(String(rules)) // imported rules need their own hash
    const clean = new Set(reusable && existsSync(cache) ? readFileSync(cache, 'utf8').split('\n') : []), pending = new Map<string, string>()
    const again: string[] = [], keep = (keys: readonly string[]): void => {
      if (reusable && keys.length) try {
        mkdirSync(dirname(cache), { recursive: true })
        appendFileSync(cache, keys.join('\n') + '\n', { mode: 0o600 })
      } catch (err) {
        notes.push(`clean-blob cache not written (${err instanceof Error ? err.message : String(err)}): the next run scans every file again`)
      }
    }
    for (const f of files) {
      const keyed = (v: string): string => sha256(JSON.stringify([f, v])) // the path is in the key: a rule may allow these bytes in one file only
      const id = ids?.get(f), byId = id === undefined ? null : keyed(id)
      if (byId !== null && clean.has(byId)) continue
      const bytes = readFileSync(join(root, f)), dest = join(dir, f), byBytes = keyed(sha256(bytes))
      // git's name counts only for the bytes it names: not for a file edited since the list was made, nor for one a filter checks out.
      const named = byId !== null && id?.split(' ')[0] === blobId(bytes, id?.indexOf(' ') === 64 ? 'sha256' : 'sha1') ? byId : null
      if (clean.has(byBytes)) { if (named !== null) again.push(named); continue }
      mkdirSync(dirname(dest), { recursive: true })
      writeFileSync(dest, bytes)
      pending.set(f, named === null ? byBytes : `${byBytes}\n${named}`)
    }
    keep(again)
    if (!pending.size) return
    const args = ['dir', '--no-banner', '--redact', '--exit-code', '9', '--log-level', 'error', '--report-format', 'json', '--report-path', '-']
    if (config) args.push('--config', resolve(root, config))
    if (ignore) args.push('--gitleaks-ignore-path', join(root, ignore))
    const r = await run(tool, [...args, '.'], dir)
    if (r.status === 9) {
      const doc = parseJson(r.stdout.slice(r.stdout.indexOf('[')))
      if (!Array.isArray(doc) || !doc.length) throw new Error('unreadable report')
      for (const f of doc) {
        const path = String(field(f, 'File') ?? field(field(f, 'Attributes'), 'path'))
        if (!pending.delete(path) && !files.includes(path)) pending.clear()
        findings.push({ tool, detail: `${String(field(f, 'RuleID'))} at ${path}:${String(field(f, 'StartLine'))} (redacted)` })
      }
    } else if (r.status !== 0) throw new Error('scanner failed')
    keep([...pending.values()])
  }
  const dir = mkdtempSync(join(tmpdir(), 'siso-scan-'))
  const secrets = scan(dir).catch(() => { secret.broken.push({ tool, detail: 'secret scan failed or report unreadable' }) })
    .then(() => { rmSync(dir, { recursive: true, force: true }); return secret })
  const none = part()
  if (o.osv && !lockfiles.length) none.broken.push({ tool: 'osv-scanner', detail: '--osv: no lockfile under the root, 0 would be checked' })
  const osv = o.osv && lockfiles.length
    ? judge('osv-scanner', ['scan', 'source', ...lockfiles.flatMap(l => ['--lockfile', l])], /^\| https:\/\/osv\.dev\//) : none
  const parts = await Promise.all([actions, zizmor, dotenv, secrets, osv])
  const ran = parts.flatMap(p => p.ran), findings = parts.flatMap(p => p.findings), broken = parts.flatMap(p => p.broken)
  return { exit: broken.length ? 2 : findings.length ? 1 : 0, findings: [...broken, ...findings], ran, checked, notes }
}

export async function main(argv: readonly string[], out: (s: string) => void = (s) => void process.stdout.write(s)): Promise<GateExit> {
  const [root = '.', extra] = argv.filter(a => !a.startsWith('--')), secrets = argv.find(a => a.startsWith('--secrets='))?.slice(10)
  const flagsOk = argv.every((a) => !a.startsWith('--') || a === '--osv' || a === '--secrets=betterleaks' || a === '--secrets=gitleaks')
  if (extra !== undefined || !flagsOk) { out('usage: ci-supply-gate.ts [DIR] [--osv] [--secrets=betterleaks|gitleaks]\n'); return 2 }
  if (!statSync(root, { throwIfNoEntry: false })?.isDirectory()) { out(`ci-supply-gate: ${root} is not a directory\n`); return 2 }
  const r = await runCiSupplyGate({ root, osv: argv.includes('--osv'), secrets: secrets === 'gitleaks' || secrets === 'betterleaks' ? secrets : undefined })
  const c = r.checked, verdict = r.exit === 0 ? 'PASS' : r.exit === 1 ? 'FAIL' : 'ERROR'
  out(`${verdict} ci-supply-gate: ${c.workflows} workflows, ${c.envFiles} env templates, ${c.files} files, ${c.lockfiles} lockfiles; ran ${r.ran.join(', ')}`)
  out(`${r.findings.map((f) => `\n  ${f.tool}: ${f.detail}`).join('')}${r.notes.map((n) => `\n  note: ${n}`).join('')}\n`)
  return r.exit
}
if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) process.exit(await main(process.argv.slice(2)))
