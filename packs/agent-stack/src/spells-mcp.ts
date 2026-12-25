// siso-spells-mcp core: a two-tool, zero-dependency MCP (JSON-RPC 2.0) over the sealed spells and the evidence-only steward wire.
//   spell_query  read:  spells | world | pantheon | gq | corpus
//   spell_exec   act:   cast | echo | steward_check | gq_get   (strict allowlist, no shell, no caller-chosen paths)
// State (observation log and wake log) lives in $SISO_SPELLS_STATE_DIR, default ./.siso.
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { ROOT } from './brand.ts'
import { scanText } from './bullshit-detector.ts'
import { composePrompt, loadPromptsCatalog, recordUsage } from './prompt-os.ts'
import { KEBAB_RE, isObj, verifySpell } from './spell-verify.ts'
import { assertEntrypoint, executeEntrypoint } from './spell-entrypoint.ts'
import { ObservationError, WAKES_LOG_REL, emitEvidenceEcho, evaluateStewardWake } from './spell-observe.ts'
import { DOMAINS, ToolError, defaultRun, gqGet, spellQuery, spellRoots, type Env, type Run } from './spells-mcp-query.ts'
import { asRecord, parseJson } from './parse-json.ts'
import { reportError } from './report-error.ts'

const SERVER_INFO = { name: 'siso-spells-mcp', version: '1.1.0' }
const ACTIONS = ['cast', 'echo', 'steward_check', 'gq_get', 'compose'] as const
export const TOOLS = [
  {
    name: 'spell_query',
    description: 'Search spells, world spellbook, Pantheon, GQ, lounge, Prompts OS missions/bricks, or corpus (use also for expert terms). Read-only.',
    inputSchema: {
      type: 'object', required: ['domain', 'query'], additionalProperties: false,
      properties: { domain: { enum: [...DOMAINS] }, query: { type: 'string', maxLength: 300 }, also: { type: 'string', maxLength: 300 },
        kind: { type: 'string' }, limit: { type: 'integer', minimum: 1, maximum: 50 } },
    },
  },
  {
    name: 'spell_exec',
    description: 'cast: SPELL.md/cantrip. compose: mash Prompts OS missions/bricks (id=mission|auto|mashup, args: missions,bricks,goal,domain,repo,walls). ' +
      'echo: scalar proof. steward_check: wake gate. gq_get: GQ record.',
    inputSchema: {
      type: 'object', required: ['action', 'id'], additionalProperties: false,
      properties: { action: { enum: [...ACTIONS] }, id: { type: 'string', maxLength: 64 }, args: { type: 'object' } },
    },
  },
]

export type Deps = { env?: Env; run?: Run; stateDir?: string; now?: Date }
const text = (v: unknown) => ({ content: [{ type: 'text', text: typeof v === 'string' ? v : JSON.stringify(v) }] })
const fail = (msg: string) => ({ ...text(msg), isError: true })

function cast(id: string, args: Record<string, unknown>, deps: Deps): unknown {
  if (id === 'bullshit-detector' && typeof args['text'] === 'string') {
    const findings = scanText(args['text'], '<mcp>')
    return { ok: findings.length === 0, findings }
  }
  for (const root of spellRoots(deps.env)) {
    if (!existsSync(join(root, 'spells', id, 'spell.json'))) continue
    const rep = verifySpell(root, id)
    if (rep.findings.length) throw new ToolError(`spell ${id} failed verify: ${rep.findings.map((f) => `[${f.code}] ${f.msg}`).join('; ')}`)
    const m = asRecord(parseJson(readFileSync(join(root, 'spells', id, 'spell.json'), 'utf8')))
    const spellMd = readFileSync(join(root, 'spells', id, 'SPELL.md'), 'utf8')
    const hasBsPaths = id !== 'bullshit-detector' || typeof args['path'] === 'string' || Array.isArray(args['paths']) || Array.isArray(args['argv'])
    if (isObj(m['entrypoint']) && m['entrypoint']['kind'] === 't0-cantrip' && args['proseOnly'] !== true && hasBsPaths) {
      try {
        const entrypoint = m['entrypoint']
        assertEntrypoint(entrypoint)
        return executeEntrypoint(root, id, entrypoint, args, { env: deps.env, fallbackSpellMd: spellMd })
      } catch (e) {
        throw new ToolError(`spell ${id} entrypoint failed: ${(e as Error).message}`)
      }
    }
    const { title, school, tier, version, reviewBy, mana, counterspell, entrypoint, spellSha256 } = m
    return { id, root, lines: rep.lines, manifest: { title, school, tier, version, reviewBy, mana, counterspell, ...(entrypoint ? { entrypoint } : {}),
      spellSha256 }, spell: spellMd }
  }
  throw new ToolError(`no sealed spell "${id}" under ${spellRoots(deps.env).join(', ')}`)
}

/** Execute one allowlisted action. Throws ToolError for caller mistakes; those become isError results. */
function spellExec(a: Record<string, unknown>, deps: Deps = {}): unknown {
  const action = a['action'], id = typeof a['id'] === 'string' ? a['id'] : a['spell']
  const args = isObj(a['args']) ? a['args'] : {}
  if (!ACTIONS.includes(action as never)) throw new ToolError(`action must be one of ${ACTIONS.join(' | ')}`)
  if (typeof id !== 'string') throw new ToolError('id must be a string')
  const env = deps.env ?? process.env
  const state = resolve(deps.stateDir ?? env['SISO_SPELLS_STATE_DIR'] ?? '.siso')
  if (action === 'gq_get') return gqGet(id, env, deps.run ?? defaultRun)
  if (!KEBAB_RE.test(id)) throw new ToolError(`id "${id}" must be kebab-case`)
  if (action === 'compose') {
    const promptRoot = env['SISO_PROMPTS_ROOT'] ? resolve(env['SISO_PROMPTS_ROOT']) : ROOT
    const catalog = loadPromptsCatalog(promptRoot)
    const strArr = (v: unknown): string[] => Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []
    const baseMissions = strArr(args['missions'])
    const missions = id !== 'auto' && id !== 'mashup' && !baseMissions.includes(id) ? [id, ...baseMissions] : baseMissions
    const effort = args['effort'] === 'low' || args['effort'] === 'medium' || args['effort'] === 'high' ? args['effort'] : undefined
    try {
      const composed = composePrompt(catalog, {
        missions,
        bricks: strArr(args['bricks']),
        dropBricks: strArr(args['dropBricks']),
        goal: typeof args['goal'] === 'string' ? args['goal'] : undefined,
        domain: typeof args['domain'] === 'string' ? args['domain'] : undefined,
        repo: typeof args['repo'] === 'string' ? args['repo'] : undefined,
        walls: strArr(args['walls']),
        effort,
        maxChars: typeof args['maxChars'] === 'number' ? args['maxChars'] : undefined,
        withWorld: args['withWorld'] === true,
        env,
      })
      if (env['SISO_PROMPTS_NO_LOG'] !== '1') {
        try {
          recordUsage({
            missionIds: composed.sourceMissions,
            brickIds: composed.bricks.map((b) => b.id),
            repo: composed.repo,
            channel: 'mcp',
            charCount: composed.chars,
          }, { stateDir: deps.stateDir ?? env['SISO_PROMPTS_STATE_DIR'] ?? state, env })
        } catch (error) { reportError('prompt usage not logged', error) }
      }
      return composed
    } catch (e) {
      throw new ToolError(`compose failed: ${(e as Error).message}`)
    }
  }
  if (action === 'cast') return cast(id, args, { ...deps, env })
  const obsLog = join(state, 'spell-observations.jsonl'), wakesLog = join(state, WAKES_LOG_REL.split('/').at(-1) as string)
  if (action === 'echo') {
    const proof = { trace_sha: args['trace_sha'] ?? args['traceSha'], exitCode: args['exitCode'], correctionSha256: args['correctionSha256'],
      metricDelta: args['metricDelta'] }
    try { return emitEvidenceEcho(obsLog, { id, severity: args['severity'] === 'scar' ? 'scar' : 'normal', now: deps.now, ...proof }) } catch (e) {
      if (e instanceof ObservationError) throw new ToolError(`echo rejected: ${e.message}`)
      throw e
    }
  }
  return evaluateStewardWake(obsLog, wakesLog, id,
    { record: args['record'] === true, nowMs: deps.now?.getTime(), minEchoes: typeof args['minEchoes'] === 'number' ? args['minEchoes'] : undefined })
}

export const RPC = { parse: -32700, request: -32600, method: -32601, params: -32602 }
type Reply = { jsonrpc: '2.0'; id: unknown; result?: unknown; error?: { code: number; message: string } }

/** One JSON-RPC message in, one reply out (undefined for notifications). */
export function handleMessage(msg: unknown, deps: Deps = {}): Reply | undefined {
  if (!isObj(msg) || msg['jsonrpc'] !== '2.0' || typeof msg['method'] !== 'string') return { jsonrpc: '2.0', id: isObj(msg) && 'id' in msg ? msg['id'] : null,
    error: { code: RPC.request, message: 'invalid request' } }
  const id = msg['id'] ?? null
  if (!('id' in msg)) return undefined
  const ok = (result: unknown): Reply => ({ jsonrpc: '2.0', id, result })
  const err = (code: number, message: string): Reply => ({ jsonrpc: '2.0', id, error: { code, message } })
  const params = isObj(msg['params']) ? msg['params'] : {}
  switch (msg['method']) {
    case 'initialize': return ok({ protocolVersion: typeof params['protocolVersion'] === 'string' ? params['protocolVersion'] : '2024-11-05',
      capabilities: { tools: {} }, serverInfo: SERVER_INFO })
    case 'ping': return ok({})
    case 'tools/list': return ok({ tools: TOOLS })
    case 'tools/call': {
      const name = params['name'], a = isObj(params['arguments']) ? params['arguments'] : {}
      if (name !== 'spell_query' && name !== 'spell_exec') return err(RPC.params, `unknown tool ${String(name)}`)
      try { return ok(text(name === 'spell_query' ? spellQuery(a, deps.env ?? process.env, deps.run) : spellExec(a, deps))) } catch (e) {
        if (e instanceof ToolError) return ok(fail(e.message))
        return ok(fail(`internal error: ${(e as Error).message}`))
      }
    }
    default: return err(RPC.method, `method not found: ${msg['method']}`)
  }
}
