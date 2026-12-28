// Sovereignty exit drill: could the client run this cockpit tomorrow if the agency vanished tonight? Fail closed: any
// doubt is a FAIL, and a thrown error is a FAIL. Checks the rendered files for agency fingerprints, then re-renders
// from the client's own roles.json with the network trapped and demands byte-identical output.
import { scanForLeaks } from './leak.ts'
import { RENDERED_NAMES, parseRoles, renderCockpit, type RenderedFiles } from './cockpit.ts'

export type DrillCheck = { name: string; ok: boolean; detail: string }
export type DrillResult = { pass: boolean; sisoRuntimeDeps: number; checks: DrillCheck[]; failures: string[] }

const FINGERPRINTS: Array<{ name: string; re: RegExp }> = [
  { name: 'agency-brand', re: /siso/i }, // domains, orgs, repos, packages, hosts: every spelling carries the brand
  { name: 'personal-path', re: /(?:\/home\/|\/Users\/|[A-Za-z]:\\Users\\|~\/)/ },
  { name: 'cloudflare-account-id', re: /\b[0-9a-f]{32}\b/ },
  { name: 'agency-edge-host', re: /\b[a-z0-9-]+\.(?:workers|pages)\.dev\b/i },
]
const URL_RE = /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>)]+/gi

function hostPath(url: string): { host: string; path: string } {
  const m = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)([^?#]*)/i.exec(url)
  return { host: (m?.[1] ?? '').toLowerCase(), path: m?.[2] ?? '' }
}

function scanFile(name: string, text: string, orgRepo: string | undefined): string[] {
  const hits: string[] = []
  for (const { name: rule, re } of FINGERPRINTS) if (re.test(text)) hits.push(`${name}: ${rule}`)
  for (const f of scanForLeaks(text)) if (f.kind === 'secret' || f.kind === 'email' || f.kind === 'credential-path') hits
    .push(`${name}: raw-secret/${f.kind}/${f.rule}`)
  for (const url of text.match(URL_RE) ?? []) {
    const { host, path } = hostPath(url)
    const own = orgRepo !== undefined && host === 'github.com' && path.startsWith(`/${orgRepo}/`)
    if (!own) hits.push(`${name}: runtime-endpoint outside the client's own repo (${host || 'unparsed'})`)
  }
  return hits
}

/** The lock's own claim about agency runtime dependencies; anything other than the number 0 is a failure. */
function lockedDeps(text: string): number {
  try {
    const v: unknown = JSON.parse(text)
    const n = typeof v === 'object' && v !== null && 'agencyRuntimeDeps' in v ? v.agencyRuntimeDeps : undefined
    return typeof n === 'number' && Number.isInteger(n) && n >= 0 ? n : 1
  } catch { return 1 }
}

function reRender(rolesText: string, files: RenderedFiles): DrillCheck[] {
  const parsed = parseRoles(rolesText)
  if (!parsed.ok) return [{ name: 'rerender-offline', ok: false, detail: `roles.json is invalid: ${parsed.errors.join('; ')}` }]
  const original = Object.getOwnPropertyDescriptor(globalThis, 'fetch')
  let calls = 0
  globalThis.fetch = () => { calls += 1; return Promise.reject(new Error('network is trapped during the exit drill')) }
  let first: RenderedFiles, second: RenderedFiles
  try { first = renderCockpit(parsed.roles); second = renderCockpit(parsed.roles) } finally {
    if (original) Object.defineProperty(globalThis, 'fetch', original)
    else Reflect.deleteProperty(globalThis, 'fetch')
  }
  // Prior v1.3 installs used a different generator identifier. Only that exact historical
  // rendering is accepted. All digests, the version, and the other files must still match.
  const legacyLock = first['upstream.lock']?.replace('"agent-cockpit"', '"cyto-cockpit"')
  const drift = [...new Set([...Object.keys(first), ...Object.keys(files)])].filter((n) =>
    first[n] !== files[n] && !(n === 'upstream.lock' && files[n] === legacyLock))
  return [
    { name: 'rerender-offline', ok: calls === 0, detail: calls === 0 ? 'no network call during render' : `${calls} network call(s) attempted` },
    { name: 'rerender-deterministic', ok: RENDERED_NAMES.every((n) => first[n] === second[n]), detail: 'two renders compared' },
    { name: 'rerender-byte-identical', ok: drift.length === 0,
      detail: drift.length === 0 ? 'rendered files match roles.json exactly' : `differs from roles.json: ${drift.join(', ')}` },
  ]
}

/** `rolesText` is the client's roles.json. Without it reproducibility cannot be proven, so the drill fails. */
export function runExitDrill(files: RenderedFiles, rolesText?: string): DrillResult {
  const checks: DrillCheck[] = []
  let sisoRuntimeDeps = 1
  try {
    const names = Object.keys(files).toSorted()
    const shape = names.join(',') === [...RENDERED_NAMES].toSorted().join(',')
    checks.push({ name: 'file-set', ok: shape, detail: shape ? `${names.length} files` : `expected ${RENDERED_NAMES.join(', ')}; got ${names.join(', ')
      || 'nothing'}` })
    const parsed = rolesText === undefined ? undefined : parseRoles(rolesText)
    const orgRepo = parsed?.ok ? parsed.roles.orgRepo : undefined
    const hits = names.flatMap((n) => scanFile(n, files[n] ?? '', orgRepo))
    checks.push({ name: 'no-agency-references', ok: hits.length === 0,
      detail: hits.length === 0 ? 'no agency brand, host, account, personal path, secret or foreign URL' : hits.join('; ') })
    const deps = lockedDeps(files['upstream.lock'] ?? '')
    sisoRuntimeDeps = deps + hits.length
    checks.push({ name: 'sisoRuntimeDeps', ok: sisoRuntimeDeps === 0, detail: `${sisoRuntimeDeps} agency runtime dependencies` })
    checks.push(...(rolesText === undefined ? [{ name: 'rerender-offline', ok: false,
      detail: 'no roles.json supplied; cannot prove the cockpit re-renders without the agency' }] : reRender(rolesText, files)))
  } catch (e) {
    checks.push({ name: 'drill-error', ok: false, detail: e instanceof Error ? e.message : 'unknown error' })
  }
  const failures = checks.filter((c) => !c.ok).map((c) => `${c.name}: ${c.detail}`)
  return { pass: failures.length === 0, sisoRuntimeDeps, checks, failures }
}

// ---- Independent Product Handover Gate -------------------------------------------------------------------------------
// runExitDrill only sees the 4 cockpit files. A client PRODUCT can still be locked to the agency (a proprietary
// language, a hosted compiler or registry, an agency runtime dep) while the cockpit says sisoRuntimeDeps === 0. This
// gate reads the product checkout itself (path -> text) and asks: could an unrelated maintainer with only standard
// tools test, patch, release and roll back this product after the agency vanishes? Fail closed: any doubt is a FAIL.
export type HandoverResult = { pass: boolean; lockIns: string[]; checks: DrillCheck[]; failures: string[] }

/** Mainstream toolchains a hired maintainer already has; anything the test script needs must come from here. */
const STANDARD_RUNTIMES = new Set(['node', 'tsc', 'tsx', 'vitest', 'pytest', 'go', 'cargo', 'luau', 'lune', 'jest', 'mocha', 'deno', 'bun', 'python', 'python3',
  'tsgo'])
const WRAPPERS = new Set(['npm', 'pnpm', 'yarn', 'npx', 'pnpx', 'bunx', 'env', 'cross-env', 'time'])
/** Agency-brand and proprietary-language fingerprints. Brand hits are never exempt; custom languages can be vendored. */
const AGENCY_RE = /\b[\w@./-]*(?:siso|cyto)[\w./-]*/i
const CUSTOM_COMPILERS = ['potetolang', 'poteto-lang', 'poteto']
const CUSTOM_EXT_RE = /\.(?:poteto|potetolang|pt)$/i
const PERSONAL_PATH_RE = /(?:\/home\/|\/Users\/|[A-Za-z]:\\Users\\)/
const ROLLBACK_FILE_RE = /(?:^|\/)(?:rollback|recovery|release|releasing|runbook|restore|revert)[^/]*\.(?:md|txt|sh|ts|mjs|js)$/i
const ROLLBACK_SCRIPT_RE = /^(?:rollback|release|recover|recovery|restore|revert)(?:[:\w-]*)$/i
const ROLLBACK_HEADING_RE = /^#{1,6}\s.*\b(?:rollback|roll back|recovery|recover|release|restore|revert)\b/im

type Pkg = Record<string, unknown>
const asRecord = (v: unknown): Record<string, unknown> => (typeof v === 'object' && v !== null && !Array.isArray(v) ? { ...v } : {})
const asStrings = (v: unknown): Record<string, string> =>
  Object.fromEntries(Object.entries(asRecord(v)).filter((e): e is [string, string] => typeof e[1] === 'string'))

/** First-word commands of every segment of a shell-ish script, following wrappers and `npm run <name>` up to 4 deep. */
function commandsOf(script: string, scripts: Record<string, string>, depth = 0): string[] {
  const out: string[] = []
  for (const seg of script.split(/&&|\|\||;|\||\n/)) {
    const words = seg.trim().split(/\s+/).filter((w) => w !== '' && !/^[A-Za-z_]\w*=/.test(w))
    let i = 0
    while (i < words.length && WRAPPERS.has((words[i] ?? '').split('/').pop() ?? '')) {
      const wrapper = (words[i] ?? '').split('/').pop() ?? ''
      const next = words[i + 1] === 'run' || words[i + 1] === 'run-script' ? words[i + 2] : words[i + 1]
      if (['npm', 'pnpm', 'yarn'].includes(wrapper) && next !== undefined && next in scripts && depth < 4) out
        .push(...commandsOf(scripts[next] ?? '', scripts, depth + 1))
      i += wrapper === 'npm' || wrapper === 'pnpm' ? (words[i + 1] === 'run' ? 2 : 1) : 1
      while ((words[i] ?? '').startsWith('-')) i += 1
    }
    const head = (words[i] ?? '').split('/').pop() ?? ''
    if (head !== '') out.push(head)
  }
  return out
}

export function runProductHandoverCheck(files: Record<string, string>): HandoverResult {
  const checks: DrillCheck[] = []
  const lockIns: string[] = []
  try {
    const paths = Object.keys(files).toSorted()
    const vendored = new Set<string>()
    for (const p of paths) {
      const m = /^(?:vendor|third_party|tools)\/([^/]+)\/(?:package\.json|Cargo\.toml|go\.mod|pyproject\.toml)$/.exec(p)
      if (m?.[1] !== undefined && !AGENCY_RE.test(m[1])) vendored.add(m[1].toLowerCase())
    }
    const customHit = (text: string): string | undefined =>
      CUSTOM_COMPILERS.find((c) => new RegExp(`(?:^|[^a-z0-9])${c}(?:$|[^a-z0-9])`, 'i').test(text) && !vendored.has(c))

    let pkg: Pkg | undefined
    const rawPkg = files['package.json']
    if (rawPkg !== undefined) { try { const v: unknown = JSON.parse(rawPkg);
      if (typeof v === 'object' && v !== null && !Array.isArray(v)) pkg = asRecord(v) } catch { pkg = undefined } }
    checks.push({ name: 'package-json', ok: pkg !== undefined,
      detail: pkg !== undefined ? 'package.json parses' : 'no valid package.json at the checkout root; a maintainer has no standard entry point' })

    const scripts = asStrings(pkg?.['scripts'])
    const entry = scripts['test'] ?? scripts['verify'] ?? ''
    const cmds = commandsOf(entry, scripts)
    const standard = cmds.filter((c) => STANDARD_RUNTIMES.has(c))
    const foreign = cmds.filter((c) => !STANDARD_RUNTIMES.has(c) && !WRAPPERS.has(c)
      && !['sh', 'bash', 'echo', 'rm', 'cd', 'mkdir', 'cp', 'true', 'test', 'exit'].includes(c))
    const runnable = entry.trim() !== '' && standard.length > 0
    checks.push({
      name: 'runnable-test-script',
      ok: runnable,
      detail: runnable ? `scripts.${scripts['test'] !== undefined ? 'test' : 'verify'} runs ${[...new Set(standard)].join(', ')}`
        : 'no scripts.test or scripts.verify that runs a mainstream runtime (node, tsc, tsx, vitest, pytest, go, cargo, luau, lune)',
    })

    const depSections = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']
    const manifestText = [
      ...Object.entries(scripts).map(([k, v]) => `scripts.${k}: ${v}`),
      ...depSections.flatMap((s) => Object.entries(asStrings(pkg?.[s])).map(([k, v]) => `${s}.${k}: ${k} ${v}`)),
      ...Object.entries(asStrings(asRecord(pkg?.['publishConfig']))).map(([k, v]) => `publishConfig.${k}: ${v}`),
      ...Object.entries(asStrings(pkg)).filter(([k]) => ['main', 'bin', 'types', 'packageManager'].includes(k)).map(([k, v]) => `${k}: ${v}`),
    ]
    for (const line of manifestText) {
      const at = line.indexOf(': ')
      const where = line.slice(0, at), value = line.slice(at + 2)
      const brand = AGENCY_RE.exec(value)
      if (brand) lockIns.push(`package.json ${where}: agency-branded dependency, binary or registry "${brand[0]}"`)
      const custom = customHit(value)
      if (custom !== undefined) lockIns.push(`package.json ${where}: custom language/compiler "${custom}" is not vendored with a standard toolchain`)
    }
    for (const c of foreign) if (AGENCY_RE.test(c)) lockIns.push(`test entry runs agency binary "${c}"`)
    for (const p of paths) {
      if (CUSTOM_EXT_RE.test(p) && !CUSTOM_COMPILERS.some((c) => vendored.has(c))) lockIns
        .push(`${p}: source in a custom agency language, no vendored standard-toolchain compiler`)
      if (/(?:^|\/)\.(?:npmrc|yarnrc(?:\.yml)?)$/.test(p)) {
        const text = files[p] ?? ''
        if (AGENCY_RE.test(text) || /\b[a-z0-9-]+\.(?:workers|pages)\.dev\b/i.test(text)) lockIns.push(`${p}: hosted agency registry`)
      }
    }
    for (const p of paths) {
      const text = files[p] ?? ''
      if (PERSONAL_PATH_RE.test(text) || PERSONAL_PATH_RE.test(p)) lockIns.push(`${p}: hardcoded personal path`)
    }
    const uniqueLockIns = [...new Set(lockIns)]
    lockIns.length = 0
    lockIns.push(...uniqueLockIns)
    checks.push({ name: 'no-agency-lock-in', ok: lockIns.length === 0,
      detail: lockIns.length === 0 ? 'no agency runtime deps, proprietary compiler, hosted registry or personal path' : lockIns.join('; ') })

    const scriptRollback = Object.entries(scripts).some(([k, v]) => v.trim() !== ''
      && (ROLLBACK_SCRIPT_RE.test(k) || /\bgit\s+(?:revert|checkout|reset)\b/.test(v)))
    const fileRollback = paths.some((p) => ROLLBACK_FILE_RE.test(p) && (files[p] ?? '').trim().length >= 40)
    const docRollback = paths.some((p) => /\.(?:md|txt)$/i.test(p) && ROLLBACK_HEADING_RE.test(files[p] ?? ''))
    const rollbackOk = scriptRollback || fileRollback || docRollback
    checks.push({ name: 'rollback-path', ok: rollbackOk, detail: rollbackOk ? 'a rollback or release/recovery path is scripted or documented'
      : 'no rollback/release/recovery script, runbook file or documented heading' })
  } catch (e) {
    checks.push({ name: 'handover-error', ok: false, detail: e instanceof Error ? e.message : 'unknown error' })
  }
  const failures = checks.filter((c) => !c.ok).map((c) => `${c.name}: ${c.detail}`)
  return { pass: failures.length === 0, lockIns, checks, failures }
}
