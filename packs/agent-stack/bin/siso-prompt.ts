#!/usr/bin/env node
// bin/siso-prompt.ts — SISO Prompts OS CLI (siso.cast-abi/1, 0 tokens, $0 runtime cost).
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { ROOT } from '../src/brand.ts'
import { CAST_ABI_SCHEMA, EXIT_FAIL, EXIT_OK, EXIT_USAGE } from '../src/forge/forge-abi.ts'
import { renderPromptsHubHtml } from '../src/prompt-os-hub.ts'
import {
  BRICK_SLOTS, buildLeaderboard, buildUsageReport, composePrompt, loadPromptsCatalog,
  readReceipts, readUsage, recordReceipt, recordUsage, searchPrompts, verifyPromptsCatalog,
  type BrickRole, type Effort, type Outcome,
} from '../src/prompt-os.ts'
import { must } from '../src/must.ts'
import { reportError } from '../src/report-error.ts'

const CLI_SCHEMA = {
  schema: CAST_ABI_SCHEMA, abi: CAST_ABI_SCHEMA, id: 'siso-prompt', tier: 'T0-cantrip',
  description: 'SISO Prompts OS: search, mashup-compose, verify, track usage & ablation receipts, and render the Prompts Hub.',
  subcommands: ['list', 'search', 'show', 'compose', 'receipt', 'leaderboard', 'usage', 'verify', 'hub'],
  exitCodes: { '0': 'ok', '1': 'verify-or-runtime-fail', '2': 'usage-error' }, tokens: 0, costUsd: 0,
}
const USAGE = `usage: siso-prompt list [--domain <d>] [--kind mission|brick] [--role <r>] [--json]
       siso-prompt search "<query>" [--domain <d>] [--kind mission|brick] [--role <r>] [--limit N] [--json]
       siso-prompt show <id> [--json]
       siso-prompt compose [--mission m1,m2] [--bricks b1,b2] [--drop b3] [--goal "..."] [--domain <d>] [--repo <r>] [--wall "..."] [--effort \
low|medium|high] [--max-chars N] [--with-world] [--state-dir <d>] [--json]
       siso-prompt receipt --outcome win|neutral|fail [--mission <id>] [--bricks b1,b2] [--repo <r>] [--prs N] [--before "..."] [--after "..."] [--delta \
"..."] [--baseline] [--state-dir <d>]
       siso-prompt leaderboard [--kind mission|brick] [--state-dir <d>] [--json]
       siso-prompt usage [--history-dir <dir>] [--state-dir <d>] [--json]
       siso-prompt verify [--root <dir>] [--json]
       siso-prompt hub [--out <file.html>] [--embedded] [--state-dir <d>] [--history-dir <dir>]
       siso-prompt --schema | --self-test`

class UsageError extends Error {}
const VALUE_FLAGS = new Set(['domain', 'kind', 'role', 'limit', 'mission', 'missions', 'bricks', 'drop', 'goal', 'repo', 'wall', 'effort', 'max-chars',
  'outcome', 'prs', 'before', 'after', 'delta', 'sha', 'state-dir', 'history-dir', 'root', 'out', 'title'])
const splitCsv = (vals: readonly string[] | undefined): string[] => (vals ?? []).flatMap((v) => v.split(',')).map((s) => s.trim()).filter(Boolean)

function parseFlags(argv: readonly string[]) {
  const pos: string[] = [], flags = new Map<string, string[]>(), bools = new Set<string>()
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i] ?? ''
    if (!tok.startsWith('--')) { pos.push(tok); continue }
    const key = tok.slice(2), eq = key.indexOf('=')
    if (eq !== -1) { const k = key.slice(0, eq); flags.set(k, [...(flags.get(k) ?? []), key.slice(eq + 1)]); continue }
    if (VALUE_FLAGS.has(key)) {
      const val = argv[++i]
      if (val === undefined) throw new UsageError(`missing value for --${key}`)
      flags.set(key, [...(flags.get(key) ?? []), val])
    } else bools.add(key)
  }
  return { pos, flags, bools }
}

function runSelfTest() {
  const ver = verifyPromptsCatalog(ROOT), catalog = loadPromptsCatalog(ROOT)
  const mashed = composePrompt(catalog, { missions: ['theo-slop-audit'], bricks: ['con-auto-merge-safe-wins'], repo: 'demo-repo', walls: ['DEV only'] })
  const conflictResolved = mashed.conflictsResolved.some((c) => c.dropped === 'con-report-only-audit' && c.kept === 'con-auto-merge-safe-wins')
  let plantedDefectCaught = false
  try { composePrompt(catalog, { missions: ['nonexistent-mission-xyz'] }) } catch { plantedDefectCaught = true }
  return { ok: ver.ok && mashed.prompt.includes('demo-repo') && conflictResolved && plantedDefectCaught, plantedDefectCaught,
    composedOk: mashed.prompt.length > 0, conflictResolved, verifyOk: ver.ok }
}

export function main(argv: readonly string[] = process.argv.slice(2)): number {
  if (argv.length === 0 || argv.includes('--help') || argv.includes('-h')) { console.log(USAGE); return EXIT_OK }
  if (argv.includes('--schema')) { console.log(JSON.stringify(CLI_SCHEMA, null, 2)); return EXIT_OK }
  if (argv.includes('--self-test')) {
    const res = runSelfTest()
    console.log(JSON.stringify({ schema: CAST_ABI_SCHEMA, scriptId: 'siso-prompt', ...res, tokens: 0, costUsd: 0 }, null, 2))
    return res.ok ? EXIT_OK : EXIT_FAIL
  }
  let parsed: ReturnType<typeof parseFlags>
  try { parsed = parseFlags(argv) } catch (e) { console.error(`siso-prompt: ${(e as Error).message}`); return EXIT_USAGE }

  const [cmd, ...rest] = parsed.pos, { flags, bools } = parsed, asJson = bools.has('json')
  const first = (k: string) => flags.get(k)?.at(-1)
  const root = first('root') ? resolve(must(first('root'))) : ROOT

  try {
    if (cmd === 'verify') {
      const rep = verifyPromptsCatalog(root)
      if (asJson) console.log(JSON.stringify(rep, null, 2))
      else if (rep.ok) console.log(`ok: ${rep.missions} missions, ${rep.bricks} bricks across ${rep.domains} domains (0 findings)`)
      else { console.error(`verify failed (${rep.findings.length} finding(s)):`);
        for (const f of rep.findings) console.error(`  [${f.code}] ${f.where}: ${f.msg}`) }
      return rep.ok ? EXIT_OK : EXIT_FAIL
    }
    const catalog = loadPromptsCatalog(root)
    if (cmd === 'list') {
      const domain = first('domain')?.toLowerCase(), kind = first('kind') as 'mission' | 'brick' | undefined, role = first('role') as BrickRole | undefined
      if (kind && kind !== 'mission' && kind !== 'brick') throw new UsageError('--kind must be mission or brick')
      if (role && !BRICK_SLOTS.includes(role)) throw new UsageError(`--role must be one of ${BRICK_SLOTS.join(', ')}`)
      const missions = !kind || kind === 'mission' ? catalog.missions.filter((m) => !domain || m.domains.includes(domain) || m.domain === domain) : []
      const bricks = !kind || kind === 'brick' ? catalog.bricks.filter((b) => (!domain || b.domains.includes(domain)) && (!role || b.role === role)) : []
      if (asJson) console.log(JSON.stringify({ domains: catalog.domains, missions, bricks }, null, 2))
      else {
        if (missions.length) { console.log(`MISSIONS (${missions.length}):`);
          for (const m of missions) console.log(`  ${m.id.padEnd(28)} [${m.domain.padEnd(12)}] effort=${m.effort.padEnd(6)} ${m.title}`) }
        if (bricks.length) { if (missions.length) console.log(''); console.log(`BRICKS (${bricks.length}):`);
          for (const b of bricks) console.log(`  ${b.id.padEnd(28)} [${b.role.padEnd(9)}] ${b.title}`) }
      }
      return EXIT_OK
    }
    if (cmd === 'search') {
      const query = rest.join(' ').trim()
      if (!query) throw new UsageError('search requires a query string')
      const hits = searchPrompts(catalog, query, { domain: first('domain'), kind: first('kind') as 'mission' | 'brick' | undefined,
        role: first('role') as BrickRole | undefined, limit: first('limit') ? Number(first('limit')) : 12 })
      if (asJson) console.log(JSON.stringify(hits, null, 2))
      else if (!hits.length) console.log('no matches')
      else for (const h of hits) console.log(`${h.kind.padEnd(7)} ${h.id.padEnd(28)} [${h.domain.padEnd(12)}] score=${h.score}  ${h.title}`)
      return EXIT_OK
    }
    if (cmd === 'show') {
      const id = rest[0]
      if (!id) throw new UsageError('show requires an id')
      const item = catalog.missionById.get(id) ?? catalog.brickById.get(id)
      if (!item) { console.error(`siso-prompt: unknown id "${id}"`); return EXIT_FAIL }
      console.log(JSON.stringify(item, null, 2)); return EXIT_OK
    }
    if (cmd === 'compose') {
      const effort = first('effort') as Effort | undefined
      if (effort && !['low', 'medium', 'high'].includes(effort)) throw new UsageError('--effort must be low, medium, or high')
      const composed = composePrompt(catalog, {
        missions: [...splitCsv(flags.get('mission')), ...splitCsv(flags.get('missions'))],
        bricks: splitCsv(flags.get('bricks')), dropBricks: splitCsv(flags.get('drop')),
        goal: first('goal') ?? (rest.length ? rest.join(' ') : undefined), domain: first('domain'), repo: first('repo'),
        walls: flags.get('wall') ?? [], effort, maxChars: first('max-chars') ? Number(first('max-chars')) : undefined, withWorld: bools.has('with-world'),
      })
      if (process.env['SISO_PROMPTS_NO_LOG'] !== '1' && !bools.has('no-log')) {
        try {
          recordUsage({
            missionIds: composed.sourceMissions, brickIds: composed.bricks.map((b) => b.id),
            repo: composed.repo, channel: 'cli', charCount: composed.chars,
          }, { stateDir: first('state-dir') })
        } catch (error) { reportError('prompt usage not logged', error) }
      }
      if (asJson) console.log(JSON.stringify(composed, null, 2))
      else { process.stdout.write(composed.prompt); process.stderr.write(
        `-- ${composed.chars} chars (~${composed.estimatedTokens} tok), ${composed.bricks.length} bricks, sha256=${composed.promptSha256.slice(0, 12)}\n`) }
      return EXIT_OK
    }
    if (cmd === 'receipt') {
      const outcome = first('outcome') as Outcome | undefined
      if (!outcome || !['win', 'neutral', 'fail'].includes(outcome)) throw new UsageError('receipt requires --outcome win|neutral|fail')
      const missionId = first('mission') ?? null
      const brickIds = [...new Set([...(missionId && catalog.missionById.has(missionId) ? must(catalog.missionById.get(missionId)).bricks : []),
        ...splitCsv(flags.get('bricks'))])]
      const prsRaw = first('prs'), prsMerged = prsRaw ? Number(prsRaw) : 0
      if (!Number.isInteger(prsMerged) || prsMerged < 0 || prsMerged > 100) {
        throw new UsageError('--prs must be the count of PRs merged (0-100), not a PR number')
      }
      const rec = recordReceipt({
        missionId, brickIds, promptSha256: first('sha') ?? null, repo: first('repo') ?? null, outcome,
        prsMerged, metricBefore: first('before') ?? null, metricAfter: first('after') ?? null,
        delta: first('delta') ?? null, baselineCompared: bools.has('baseline'),
      }, { stateDir: first('state-dir') })
      console.log(JSON.stringify(rec, null, 2)); return EXIT_OK
    }
    if (cmd === 'leaderboard') {
      const lb = buildLeaderboard(catalog, readReceipts({ stateDir: first('state-dir') })), kind = first('kind')
      if (asJson) console.log(JSON.stringify(lb, null, 2))
      else {
        const rows = kind === 'brick' ? lb.bricks : lb.missions
        console.log(`LEADERBOARD (${kind === 'brick' ? 'bricks' : 'missions'}, receipts=${lb.totalReceipts}):`)
        for (const r of rows) console.log(`  ${r.id.padEnd(28)} ${r.status.padEnd(9)} runs=${String(r.runs).padEnd(3)} win=${Math
          .round(r.winRate * 100)}% prs=${r.prsMerged} ${r.latestDelta ?? ''}`)
      }
      return EXIT_OK
    }
    if (cmd === 'usage') {
      const stateDir = first('state-dir'), historyDir = first('history-dir')
      const rep = buildUsageReport(catalog, readUsage({ stateDir }), readReceipts({ stateDir }), { historyDir })
      if (asJson) console.log(JSON.stringify(rep, null, 2))
      else {
        const c = rep.coverage
        console.log(`PROMPTS OS USAGE — coverage ${c.coverageLabel} (proven=${c.provenMissions}, measured=${c.measuredMissions}, untested=${c
          .untestedMissions})`)
        console.log(`  invocations=${rep.totalInvocations} (cli=${rep.byChannel.cli}, mcp=${rep.byChannel.mcp}) · receipts=${c.totalReceipts} · prs=${c
          .totalPrsShipped} · winRate=${Math.round(c.overallWinRate * 100)}%`)
        if (rep.history) console.log(`  history-scan: ${rep.history.transcriptMatches}/${rep.history.filesScanned} files (prompts-os=${rep.history.bySignal
          .promptsOs}, siso-prompt=${rep.history.bySignal.sisoPrompt}, spell_exec=${rep.history.bySignal.spellExecCompose})`)
        if (rep.byRepo.length) console.log(`  repos: ${rep.byRepo.slice(0, 6).map((r) => `${r.repo}(${r.count})`).join(', ')}`)
        for (const m of rep.missions) {
          console.log(`  ${m.id.padEnd(28)} ${m.status.padEnd(9)} inv=${String(m.invocations).padEnd(3)} runs=${String(m.runs)
            .padEnd(3)} prs=${String(m.prsMerged).padEnd(3)} win=${m.runs ? `${Math.round(m.winRate * 100)}%` : '—'.padEnd(3)} ${m.latestDelta ?? ''}`)
        }
      }
      return EXIT_OK
    }
    if (cmd === 'hub') {
      const stateDir = first('state-dir'), historyDir = first('history-dir')
      const receipts = readReceipts({ stateDir }), lb = buildLeaderboard(catalog, receipts)
      const usage = buildUsageReport(catalog, readUsage({ stateDir }), receipts, { historyDir })
      const html = renderPromptsHubHtml(catalog, lb, { embedded: bools.has('embedded'), title: first('title'), usage })
      const out = first('out')
      if (out) { const abs = resolve(out); mkdirSync(dirname(abs), { recursive: true }); writeFileSync(abs, html, 'utf8');
        console.log(JSON.stringify({ ok: true, out: abs, bytes: html.length, missions: catalog.missions.length, bricks: catalog.bricks.length,
          spawnedMissions: usage.coverage.spawnedMissions })) }
      else process.stdout.write(html)
      return EXIT_OK
    }
    throw new UsageError(`unknown subcommand "${String(cmd)}"`)
  } catch (e) {
    console.error(`siso-prompt: ${(e as Error).message}`)
    return e instanceof UsageError ? EXIT_USAGE : EXIT_FAIL
  }
}

if (import.meta.main) process.exitCode = main()
