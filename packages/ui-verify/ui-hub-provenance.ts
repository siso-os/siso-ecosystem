// ui-hub-provenance: every shipped UI component file names where it came from (licence fence LF-5, LF-6).
//   node ui-hub-provenance.ts <dir>... [--json] [--no-require]
// A component file (.tsx .jsx .vue .svelte; tests, stories and .d.ts are skipped) must carry a `// uihub: <id>` line whose
// id resolves in corpus/ui/catalogue.json to an allowed, free-tier item. Three finding codes, each failing CI (exit 1):
//   UIHUB_PROVENANCE_MISSING  no `// uihub: <id>` line while provenance is required
//   UIHUB_UNKNOWN_ID          the id is not in the curated catalogue
//   UIHUB_LICENCE_BLOCKED     the id, or an import, names a blocked / paid / Commons-Clause / Pro-tier library
// --no-require keeps the licence and unknown-id checks but drops the missing-header finding (for adopting a legacy tree).
import { readFileSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { pathToFileURL } from 'node:url'
import { blockedImport, classifyComponent } from '../ui-recipes/index.ts'

export type UiHubFindingCode = 'UIHUB_PROVENANCE_MISSING' | 'UIHUB_LICENCE_BLOCKED' | 'UIHUB_UNKNOWN_ID'
export const UIHUB_FINDING_CODES: readonly UiHubFindingCode[] = ['UIHUB_LICENCE_BLOCKED', 'UIHUB_PROVENANCE_MISSING', 'UIHUB_UNKNOWN_ID']
export interface UiHubFinding {
  readonly code: UiHubFindingCode
  readonly file: string
  /** 1-based line of the offending header or import; 1 for a missing header. */
  readonly line: number
  readonly id: string | null
  readonly message: string
}
export interface UiHubOptions { readonly requireProvenance: boolean }
const DEFAULTS: UiHubOptions = { requireProvenance: true }

const COMPONENT_EXT = /\.(tsx|jsx|vue|svelte)$/
const NOT_COMPONENT = /(\.(test|spec|stories|story)\.[a-z]+$)|\.d\.ts$/
const SKIP_DIRS = new Set(['node_modules', '.git', '.out', 'scratch', 'dist', 'build', '.next', 'coverage', 'fixtures'])
/** `// uihub: <id>` at the start of a line; the id is one token of [A-Za-z0-9:@/._-]. */
const HEADER = /^\s*\/\/\s*uihub:\s*(\S*)\s*$/
const IMPORTS = [
  /\bfrom\s+['"]([^'"]+)['"]/g, /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g, /^\s*import\s+['"]([^'"]+)['"]/g, /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
]

const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)
export const isUiComponentFile = (path: string): boolean => COMPONENT_EXT.test(path) && !NOT_COMPONENT.test(path)

/** Pure: the findings for one file's text. `file` is only echoed into the findings. */
export function scanUiHubSource(file: string, text: string, opts: UiHubOptions = DEFAULTS): UiHubFinding[] {
  const out: UiHubFinding[] = []
  const lines = text.split(/\r?\n/)
  let headers = 0
  for (const [i, raw] of lines.entries()) {
    const line = i + 1
    const h = HEADER.exec(raw)
    if (h !== null) {
      headers++
      const id = h[1] ?? ''
      const v = classifyComponent(id)
      if (!v.allowed) {
        const code: UiHubFindingCode = v.rejection === 'unknown-id' ? 'UIHUB_UNKNOWN_ID' : 'UIHUB_LICENCE_BLOCKED'
        out.push({ code, file, line, id, message: v.reason })
      }
      continue
    }
    for (const re of IMPORTS) {
      for (const m of raw.matchAll(re)) {
        const spec = m[1] ?? ''
        const b = blockedImport(spec)
        if (b !== null) out.push({ code: 'UIHUB_LICENCE_BLOCKED', file, line, id: spec, message: `import "${spec}" pulls in ${b.name ?? spec}: ${b.reason}` })
      }
    }
  }
  if (headers === 0 && opts.requireProvenance) {
    out.push({ code: 'UIHUB_PROVENANCE_MISSING', file, line: 1, id: null, message: 'component file has no `// uihub: <id>` provenance line (LF-5)' })
  }
  return out
}

/** Every UI component file under `root`, relative to it, in sorted order (symlinks are not followed). */
export function listComponentFiles(root: string): string[] {
  const found: string[] = []
  const walk = (dir: string): void => {
    for (const ent of readdirSync(dir, { withFileTypes: true }).toSorted((a, b) => byText(a.name, b.name))) {
      const full = join(dir, ent.name)
      if (ent.isDirectory()) { if (!SKIP_DIRS.has(ent.name)) walk(full) } else if (ent.isFile() && isUiComponentFile(ent.name)) found.push(relative(root, full))
    }
  }
  walk(root)
  return found
}

/** Scan a tree (or a single file): findings sorted by file, line, code. */
export function scanUiHubProvenance(root: string, opts: UiHubOptions = DEFAULTS): UiHubFinding[] {
  if (statSync(root).isFile()) return scanUiHubSource(root, readFileSync(root, 'utf8'), opts)
  const out = listComponentFiles(root).flatMap((rel) => scanUiHubSource(rel, readFileSync(join(root, rel), 'utf8'), opts))
  return out.toSorted((a, b) => byText(a.file, b.file) || a.line - b.line || byText(a.code, b.code))
}

export interface Io { readonly out: (s: string) => void; readonly err: (s: string) => void }
const realIo: Io = { out: (s) => void process.stdout.write(s), err: (s) => void process.stderr.write(s) }

export function main(argv: readonly string[], io: Io = realIo): number {
  const dirs = argv.filter((a) => !a.startsWith('--'))
  const unknown = argv.filter((a) => a.startsWith('--') && a !== '--json' && a !== '--no-require')
  if (dirs.length === 0 || unknown.length > 0) { io.err('usage: ui-hub-provenance.ts <dir>... [--json] [--no-require]\n'); return 2 }
  const opts: UiHubOptions = { requireProvenance: !argv.includes('--no-require') }
  const findings: UiHubFinding[] = []
  for (const d of dirs) {
    const under = (f: UiHubFinding): UiHubFinding => (d === f.file ? f : { code: f.code, file: join(d, f.file), line: f.line, id: f.id, message: f.message })
    try { findings.push(...scanUiHubProvenance(d, opts).map(under)) } catch (e) {
      io.err(`ui-hub-provenance: cannot read ${d}: ${e instanceof Error ? e.message : String(e)}\n`)
      return 2
    }
  }
  if (argv.includes('--json')) io.out(`${JSON.stringify({ schema: 'siso.ui-hub-provenance/v1', ok: findings.length === 0, findings })}\n`)
  else for (const f of findings) io.out(`${f.code} ${f.file}:${f.line}${f.id === null ? '' : ` [${f.id}]`} ${f.message}\n`)
  return findings.length === 0 ? 0 : 1
}
if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) process.exit(main(process.argv.slice(2)))
