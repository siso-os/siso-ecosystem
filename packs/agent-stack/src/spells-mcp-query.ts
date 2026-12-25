// spell_query backends for siso-spells-mcp: sealed spells on disk plus read-only subprocess doors into the world spellbook,
// the Pantheon, the God Questions atlas and the corpus. No shell: every subprocess is execFileSync with an argv array.
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'
import { ROOT } from './brand.ts'
import { BRICK_SLOTS, loadPromptsCatalog, searchPrompts, type BrickRole } from './prompt-os.ts'
import { isObj, listSpellIds } from './spell-verify.ts'
import { parseFrontmatter } from './skills.ts'
import { asRecord, isStringArray, parseJson, stringOr } from './parse-json.ts'
import { reportError } from './report-error.ts'

export const DOMAINS = ['spells', 'world', 'pantheon', 'gq', 'corpus', 'lounge', 'prompts'] as const
export type Domain = (typeof DOMAINS)[number]
export type Env = Record<string, string | undefined>
export type Run = (cmd: string, argv: string[]) => string
export class ToolError extends Error {}

const proj = (...p: string[]) => join(homedir(), 'Projects', ...p)
/** Roots searched for sealed spells: $SISO_SPELL_ROOTS (path-delimited) or this repo, siso-ui-bank and siso-ecosystem. */
export const spellRoots = (env: Env = process.env): string[] =>
  (env['SISO_SPELL_ROOTS'] ? env['SISO_SPELL_ROOTS'].split(delimiter).filter(Boolean).map((r) => resolve(r))
    : [ROOT, proj('siso-ui-bank'), proj('siso-ecosystem')])

/** Default subprocess runner: 20 s timeout, 4 MB cap, stderr folded into the thrown message. */
export const defaultRun: Run = (cmd, argv) => {
  try { return execFileSync(cmd, argv, { encoding: 'utf8', timeout: 20_000, maxBuffer: 4_000_000, stdio: ['ignore', 'pipe', 'pipe'] }) } catch (e) {
    const err = e as { stderr?: string; message: string }
    throw new ToolError(`${cmd} failed: ${(err.stderr || err.message).slice(0, 400)}`)
  }
}

/** First existing script among the env override and the known homes; a clean error when none is present. */
function script(envDir: string | undefined, defaults: string[], file: string, label: string): string {
  const dirs = envDir ? [resolve(envDir)] : defaults
  for (const d of dirs) if (existsSync(join(d, file))) return join(d, file)
  throw new ToolError(`${label} not found (looked for ${file} in ${dirs.join(', ')}); set its directory env var`)
}

const gqScript = (env: Env) => script(env['SISO_GQ_ATLAS_DIR'], [join(homedir(), 'SISO_Workspace', 'notes', 'spells-and-god-questions-2026-12-14', 'engine'),
  proj('siso-people-graph-data', 'god-questions')], 'siso_gq_atlas.py', 'God Questions atlas')

const safeText = (q: unknown, what: string): string => {
  if (typeof q !== 'string' || q.trim() === '' || q.length > 300) throw new ToolError(`${what} must be a non-empty string of at most 300 chars`)
  if (q.trim().startsWith('-')) throw new ToolError(`${what} must not start with "-"`)
  return q.trim()
}

type Hit = { root: string; type: 'spell' | 'grimoire'; id: string; title: string; school?: string; tier?: string; version?: string; score: number }
const isGrimoireHit = (v: unknown): v is { id: string; title: string; spells: string[] } =>
  isObj(v) && typeof v['id'] === 'string' && typeof v['title'] === 'string' && isStringArray(v['spells'])
/** Token-overlap search over sealed spells and grimoires of every configured root. */
function querySpells(roots: string[], query: string, kind: string | undefined, limit: number): Hit[] {
  const toks = query.toLowerCase().split(/[^a-z0-9]+/).filter((t) => t.length > 1)
  const hits: Hit[] = []
  const score = (hay: string, id: string) => toks.reduce((n, t) => n + (id.includes(t) ? 3 : 0) + (hay.includes(t) ? 1 : 0), 0)
  for (const root of roots) {
    const rootName = root.split('/').findLast(Boolean) ?? root
    for (const id of listSpellIds(root)) {
      try {
        const m = asRecord(parseJson(readFileSync(join(root, 'spells', id, 'spell.json'), 'utf8')))
        const fm = parseFrontmatter(readFileSync(join(root, 'spells', id, 'SPELL.md'), 'utf8')).data
        const triggers = isObj(m['invocation']) && Array.isArray(m['invocation']['triggers']) ? m['invocation']['triggers'].join(' ') : ''
        const s = score(`${id} ${stringOr(m['title'], '')} ${triggers} ${stringOr(fm['description'], '')}`.toLowerCase(), id)
        if (s > 0 && (!kind || kind === 'spell' || kind === m['school'] || kind === m['tier'])) hits.push({ root: rootName, type: 'spell', id,
          title: String(m['title']), school: String(m['school']), tier: String(m['tier']), version: String(m['version']), score: s })
      } catch (error) { reportError(`spell search skipped ${id} (spell verify reports it)`, error) }
    }
    const gdir = join(root, 'grimoires')
    if (existsSync(gdir) && (!kind || kind === 'grimoire')) {
      for (const f of readdirSync(gdir).filter((n) => n.endsWith('.json'))) {
        try {
          const g = parseJson(readFileSync(join(gdir, f), 'utf8'))
          if (!isGrimoireHit(g)) throw new TypeError('grimoire needs id, title and a spells array')
          const s = score(`${g.id} ${g.title} ${g.spells.join(' ')}`.toLowerCase(), g.id)
          if (s > 0) hits.push({ root: rootName, type: 'grimoire', id: g.id, title: g.title, score: s })
        } catch (error) { reportError(`spell search skipped grimoire ${f}`, error) }
      }
    }
  }
  return hits.toSorted((a, b) => b.score - a.score || a.id.localeCompare(b.id)).slice(0, limit)
}

/** Run one spell_query. Returns parsed JSON where the backend emits JSON, else trimmed text lines. */
export function spellQuery(a: Record<string, unknown>, env: Env = process.env, run: Run = defaultRun): unknown {
  const domain = a['domain'] as Domain
  if (!DOMAINS.includes(domain)) throw new ToolError(`domain must be one of ${DOMAINS.join(' | ')}`)
  const query = safeText(a['query'], 'query')
  const limit = typeof a['limit'] === 'number' && Number.isInteger(a['limit']) ? Math.min(Math.max(a['limit'], 1), 50) : 10
  const kind = typeof a['kind'] === 'string' ? a['kind'] : undefined
  if (kind !== undefined && !/^[a-z0-9_-]+$/.test(kind)) throw new ToolError('kind must be lowercase letters, digits, dashes or underscores')
  const parse = (out: string): unknown => { try { return parseJson(out) } catch { return out.trim().split('\n').slice(0, limit * 4) } }
  if (domain === 'spells') return querySpells(spellRoots(env), query, kind, limit)
  if (domain === 'prompts') {
    const promptRoot = env['SISO_PROMPTS_ROOT'] ? resolve(env['SISO_PROMPTS_ROOT']) : ROOT
    const catalog = loadPromptsCatalog(promptRoot)
    const isKind = kind === 'mission' || kind === 'brick'
    const isRole = Boolean(kind && (BRICK_SLOTS as readonly string[]).includes(kind))
    return searchPrompts(catalog, query, {
      kind: isKind ? kind : undefined,
      role: isRole ? (kind as BrickRole) : undefined,
      domain: kind && !isKind && !isRole ? kind : undefined,
      limit,
    })
  }
  if (domain === 'world' || domain === 'pantheon') {
    const py = script(env['SISO_WORLD_SPELLBOOK_DIR'],
      [join(homedir(), 'SISO_Workspace', '_data', 'world-spellbook'), proj('siso-people-graph-data', 'spellbooks')], 'query_spellbook.py', 'world spellbook')
    if (domain === 'world') {
      return parse(run('python3', [py, 'search', query, ...(kind ? ['--kind', kind] : []), '--limit', String(limit), '--json']))
    }
    if (query === 'gaps' || kind === 'gaps') {
      return parse(run('python3', [py, 'pantheon-gaps', '--json']))
    }
    let looked: unknown = null
    let failed = false
    try {
      looked = parse(run('python3', [py, 'pantheon-lookup', query, '--json']))
    } catch (err) {
      if (!(err instanceof ToolError)) throw err
      failed = true
    }
    const empty = failed || (Array.isArray(looked)
      ? looked.length === 0
      : isObj(looked) && ((typeof looked['count'] === 'number' && looked['count'] === 0)
        || (Array.isArray(looked['results']) && looked['results'].length === 0)))
    if (empty) {
      return parse(run('python3', [py, 'search', query, '--kind', 'pantheon', '--limit', String(limit), '--json']))
    }
    return looked
  }
  if (domain === 'gq') {
    const py = gqScript(env)
    return parse(run('python3', [py, 'search', query, '--limit', String(limit), '--json']))
  }
  if (domain === 'lounge') {
    const py = script(env['SISO_IDEAS_LOUNGE_DIR'], [join(homedir(), 'SISO_Workspace', '_data', 'ideas-lounge')], 'lounge.py', 'ideas lounge')
    const argv = query === 'digest'
      ? [py, 'digest', ...(kind ? ['--kind', kind] : []), '--limit', String(limit), '--json']
      : [py, 'search', query, ...(kind ? ['--kind', kind] : []), '--limit', String(limit), '--json']
    return parse(run('python3', argv))
  }
  // Bedrock's own search over its live knowledge: `known: false` means nothing there answers the question yet.
  const bedrock = env['SISO_BEDROCK_DIR'] ? resolve(env['SISO_BEDROCK_DIR']) : proj('siso-ecosystem')
  const ask = join(bedrock, 'bin', 'siso-kb.ts')
  if (!existsSync(ask)) throw new ToolError(`Bedrock search not found at ${ask}; set SISO_BEDROCK_DIR`)
  const also = a['also'] === undefined ? [] : ['--also', safeText(a['also'], 'also')]
  return parse(run('node', [ask, 'ask', '--json', '--repo', bedrock, '--limit', String(Math.min(limit, 20)), ...also, query]))
}

export const gqGet = (id: string, env: Env = process.env, run: Run = defaultRun): unknown => {
  if (!/^(?:M|P)?GQ-[A-Z0-9-]+$/.test(id)) throw new ToolError('id must match (M|P)?GQ-[A-Z0-9-]+')
  const py = gqScript(env)
  const out = run('python3', [py, 'get', id, '--json'])
  try { return parseJson(out) } catch { return out.trim() }
}
