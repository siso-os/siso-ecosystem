#!/usr/bin/env -S node --no-warnings=ExperimentalWarning
// src/forge/buttons/lounge-pulse.ts — $0 T0-cantrip button: unified FTS5 query across Ideas Lounge, World Spellbook, and GQ Atlas.
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { CAST_ABI_SCHEMA, checkUnsafeToken, DEOPT_PACKET_SCHEMA, EXIT_DEOPT, EXIT_FAIL, EXIT_OK } from '../forge-abi.ts'
import { isRecord, tryParseJson } from '../../parse-json.ts'

/** A JSONL field as text: strings and numbers as written, anything else (a nested object, null) as nothing. */
const text = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '')

const META = {
  schema: CAST_ABI_SCHEMA, abi: CAST_ABI_SCHEMA, id: 'lounge-pulse', title: 'Zero-Cost Lounge + Spellbook + GQ Pulse',
  description: 'Single-call FTS5 search across Ideas Lounge SQLite, World Spellbook SQLite, and God Questions JSONL.',
  tier: 'T0-cantrip', tokens: 0, costUsd: 0,
  exitCodes: { 0: 'pass', 1: 'domain-fail', 2: 'usage-or-unreadable', 75: 'deopt-bailout' },
  inputs: {
    topic: { type: 'string', required: true, minLength: 2, description: 'Search topic keywords' },
    limit: { type: 'integer', default: 5, min: 1, max: 25, description: 'Max hits per source' },
    'lounge-db': { type: 'path', allowAbsolute: true, description: 'Override lounge.sqlite path' },
    'spellbook-db': { type: 'path', allowAbsolute: true, description: 'Override world-spellbook.sqlite path' },
    'gq-atlas': { type: 'path', allowAbsolute: true, description: 'Override moonshot-questions.jsonl path' },
  },
} as const

function defaultPaths(env: NodeJS.ProcessEnv = process.env) {
  const ws = env['SISO_WORKSPACE_DIR'] || join(homedir(), 'SISO_Workspace')
  return {
    loungeDb: env['SISO_IDEAS_LOUNGE_DIR'] ? join(env['SISO_IDEAS_LOUNGE_DIR'], 'lounge.sqlite') : join(ws, '_data', 'ideas-lounge', 'lounge.sqlite'),
    spellbookDb: env['SISO_WORLD_SPELLBOOK_DIR'] ? join(env['SISO_WORLD_SPELLBOOK_DIR'], 'world-spellbook.sqlite')
      : join(ws, '_data', 'world-spellbook', 'world-spellbook.sqlite'),
    gqAtlas: env['SISO_GQ_ATLAS_DIR'] ? join(env['SISO_GQ_ATLAS_DIR'], 'moonshot-questions.jsonl')
      : join(ws, '_data', 'leads', 'god-questions-spells-1000x-2026-12-14', 'moonshot-questions.jsonl'),
  }
}

function buildFtsQuery(topic: string, joiner: 'AND' | 'OR'): string {
  const toks = topic.toLowerCase().replace(/[^a-z0-9_-]+/g, ' ').trim().split(/\s+/).filter((t) => t.length >= 2).slice(0, 8)
  if (!toks.length) return `"${topic.replaceAll('"', '')}"`
  return toks.map((t) => `"${t}"`).join(` ${joiner} `)
}

function queryLounge(dbPath: string, topic: string, limit: number) {
  if (!existsSync(dbPath)) return { available: false, hits: [] as Record<string, unknown>[] }
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    const stmt = db.prepare(
      `SELECT e.id, e.kind, e.domain, e.agent, e.status, e.title, e.created_at FROM entries_fts f JOIN entries e ON e.id = f.id
       WHERE entries_fts MATCH ? ORDER BY bm25(entries_fts) LIMIT ?`)
    let rows = stmt.all(buildFtsQuery(topic, 'AND'), limit)
    if (rows.length === 0 && topic.trim().includes(' ')) rows = stmt.all(buildFtsQuery(topic, 'OR'), limit)
    return { available: true, hits: rows.map((r) => ({ ...r })) }
  } finally { db.close() }
}

function querySpellbook(dbPath: string, topic: string, limit: number) {
  if (!existsSync(dbPath)) return { available: false, hits: [] as Record<string, unknown>[] }
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    const stmt = db.prepare(
      `SELECT d.doc_id, d.kind, d.key, d.name, d.tier, d.rank FROM docs_fts f JOIN docs d ON d.doc_id = f.rowid
       WHERE docs_fts MATCH ? ORDER BY bm25(docs_fts) LIMIT ?`)
    let rows = stmt.all(buildFtsQuery(topic, 'AND'), limit)
    if (rows.length === 0 && topic.trim().includes(' ')) rows = stmt.all(buildFtsQuery(topic, 'OR'), limit)
    return { available: true, hits: rows.map((r) => ({ ...r })) }
  } finally { db.close() }
}

function queryGqAtlas(jsonlPath: string, topic: string, limit: number) {
  if (!existsSync(jsonlPath)) return { available: false, hits: [] as Record<string, unknown>[] }
  const toks = topic.toLowerCase().replace(/[^a-z0-9_-]+/g, ' ').trim().split(/\s+/).filter((t) => t.length >= 2)
  if (!toks.length) return { available: true, hits: [] as Record<string, unknown>[] }
  const res = toks.map((t) => new RegExp(t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'))
  const scored: { score: number; id: string; frontier: string; question: string; cheat_code: string }[] = []
  for (const line of readFileSync(jsonlPath, 'utf8').split('\n')) {
    if (line.length < 2) continue
    let score = 0
    for (const r of res) if (r.test(line)) score++
    if (score === 0) continue
    // A malformed line parses to undefined and is skipped.
    const obj = tryParseJson(line)
    if (!isRecord(obj)) continue
    const id = text(obj['id']), frontier = text(obj['frontier']), question = text(obj['question']), cheat_code = text(obj['cheat_code'])
    for (const r of res) if (r.test(`${id} ${frontier} ${cheat_code}`)) score += 2
    scored.push({ score, id, frontier, question: question.slice(0, 180), cheat_code: cheat_code.slice(0, 140) })
  }
  const ranked = scored.toSorted((a, b) => b.score - a.score || a.id.localeCompare(b.id))
  return { available: true, hits: ranked.slice(0, limit) }
}

function deopt(reason: string, received: Record<string, unknown>, t0: number, tier: 'T1-ritual' | 'T2-high' = 'T1-ritual') {
  return {
    schema: DEOPT_PACKET_SCHEMA, ok: false, exitCode: EXIT_DEOPT as 75, deopt: true, scriptId: META.id,
    deoptReason: reason, escalationTier: tier, received, expectedSchema: META.inputs,
    wallMs: Number((performance.now() - t0).toFixed(3)), tokens: 0 as const, costUsd: 0 as const,
  }
}

function runLoungePulse(opts: { topic: string; limit?: number; loungeDb?: string | undefined; spellbookDb?: string | undefined; gqAtlas?: string | undefined;
  dryRun?: boolean }) {
  const t0 = performance.now()
  const topic = opts.topic.trim()
  if (topic.length < 2) return deopt('missing or short required input "topic"', opts, t0)
  const badTopic = checkUnsafeToken(topic, { allowAbsolute: false })
  if (badTopic) return deopt(`membrane: ${badTopic}`, opts, t0, 'T2-high')
  const limit = opts.limit ?? 5
  if (!Number.isInteger(limit) || limit < 1 || limit > 25) return deopt('limit must be integer 1..25', opts, t0)
  const defs = defaultPaths()
  const loungeDb = opts.loungeDb ?? defs.loungeDb
  const spellbookDb = opts.spellbookDb ?? defs.spellbookDb
  const gqAtlas = opts.gqAtlas ?? defs.gqAtlas
  for (const p of [loungeDb, spellbookDb, gqAtlas]) {
    const bad = checkUnsafeToken(p, { allowAbsolute: true })
    if (bad) return deopt(`membrane: ${bad}`, opts, t0, 'T2-high')
  }
  if (opts.dryRun) {
    return { schema: CAST_ABI_SCHEMA, ok: true, dryRun: true, exitCode: EXIT_OK, scriptId: META.id, topic, limit, sources: { loungeDb, spellbookDb, gqAtlas },
      wallMs: Number((performance.now() - t0).toFixed(3)), tokens: 0 as const, costUsd: 0 as const }
  }
  const lounge = queryLounge(loungeDb, topic, limit)
  const spellbook = querySpellbook(spellbookDb, topic, limit)
  const gq = queryGqAtlas(gqAtlas, topic, limit)
  const sourcesAvailable = [lounge.available, spellbook.available, gq.available].filter(Boolean).length
  if (sourcesAvailable === 0) return deopt('all three knowledge vaults missing or unreadable', { topic, loungeDb, spellbookDb, gqAtlas }, t0)
  return {
    schema: CAST_ABI_SCHEMA, ok: true, exitCode: EXIT_OK, scriptId: META.id, topic, limit, sourcesAvailable,
    counts: { ideasLounge: lounge.hits.length, worldSpellbook: spellbook.hits.length, gqAtlas: gq.hits.length,
      total: lounge.hits.length + spellbook.hits.length + gq.hits.length },
    ideasLounge: lounge.hits, worldSpellbook: spellbook.hits, gqAtlas: gq.hits,
    wallMs: Number((performance.now() - t0).toFixed(3)), tokens: 0 as const, costUsd: 0 as const,
  }
}

function runSelfTest() {
  const t0 = performance.now()
  const dir = mkdtempSync(join(tmpdir(), 'lounge-pulse-selftest-'))
  try {
    const lDbPath = join(dir, 'lounge.sqlite'), sDbPath = join(dir, 'spellbook.sqlite'), gqPath = join(dir, 'gq.jsonl')
    const ldb = new DatabaseSync(lDbPath)
    ldb.exec("CREATE TABLE entries (id TEXT PRIMARY KEY, created_at TEXT, host TEXT, agent TEXT, model TEXT, kind TEXT, domain TEXT, status TEXT, title " +
      "TEXT, roi_estimate TEXT, tokens_spent_est INTEGER, sha256 TEXT, data TEXT); CREATE VIRTUAL TABLE entries_fts USING fts5(id UNINDEXED, title, domain, " +
        "kind, agent, body); INSERT INTO entries VALUES ('L1','2026-12-14T00:00:00Z','laptop','neon','m','idea','spells','live','Cantrip " +
          "Compiler','10x',0,'abc','{}'); INSERT INTO entries_fts VALUES ('L1','Cantrip Compiler','spells','idea','neon','zero token cantrip compiler');")
    ldb.close()
    const sdb = new DatabaseSync(sDbPath)
    sdb.exec("CREATE TABLE docs (doc_id INTEGER PRIMARY KEY, kind TEXT, key TEXT, name TEXT, tier TEXT, rank INTEGER, body TEXT, data TEXT); CREATE VIRTUAL " +
      "TABLE docs_fts USING fts5(name, key, body, content='docs', content_rowid='doc_id'); INSERT INTO docs VALUES (1,'spell','cantrip-gate','Cantrip " +
        "Gate','T0',1,'deterministic cantrip gate','{}'); INSERT INTO docs_fts(rowid, name, key, body) VALUES (1,'Cantrip " +
          "Gate','cantrip-gate','deterministic cantrip gate');")
    sdb.close()
    writeFileSync(gqPath, `${JSON.stringify({ id: 'MGQ-999', frontier: 'Cantrip Compilers', question: 'Can cantrip scripts replace LLM loops?',
      cheat_code: 'Compile to T0 cantrip.' })}\n`)
    const happy = runLoungePulse({ topic: 'cantrip', limit: 3, loungeDb: lDbPath, spellbookDb: sDbPath, gqAtlas: gqPath })
    const happyOk = happy.ok && 'counts' in happy && happy.counts.ideasLounge === 1 && happy.counts.worldSpellbook === 1 && happy.counts.gqAtlas === 1
    const defect = runLoungePulse({ topic: 'cantrip', limit: 3, loungeDb: join(dir, 'm1.sqlite'), spellbookDb: join(dir, 'm2.sqlite'),
      gqAtlas: join(dir, 'm3.jsonl') })
    const oodDeoptExit75 = !defect.ok && defect.exitCode === EXIT_DEOPT && 'deopt' in defect && defect.deopt === true
    const ok = happyOk && oodDeoptExit75
    return { schema: CAST_ABI_SCHEMA, ok, exitCode: ok ? EXIT_OK : EXIT_FAIL, scriptId: META.id, happyOk, plantedDefectCaught: oodDeoptExit75, oodDeoptExit75,
      wallMs: Number((performance.now() - t0).toFixed(3)), tokens: 0 as const, costUsd: 0 as const }
  } finally { rmSync(dir, { recursive: true, force: true }) }
}

function main(argv: readonly string[]): number {
  const t0 = performance.now()
  let topic = '', limit = 5, loungeDb: string | undefined, spellbookDb: string | undefined, gqAtlas: string | undefined, dryRun = false
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] ?? ''
    if (a === '--json') continue
    if (a === '--dry-run') { dryRun = true; continue }
    if (a === '--schema' || a === '--help' || a === '-h') { process.stdout.write(`${JSON.stringify(META)}\n`); return EXIT_OK }
    if (a === '--self-test') { const r = runSelfTest(); process.stdout.write(`${JSON.stringify(r)}\n`); return r.exitCode }
    const eq = a.indexOf('=')
    const flag = eq >= 0 ? a.slice(0, eq) : a
    const val = eq >= 0 ? a.slice(eq + 1) : argv[++i]
    if (flag === '--topic' && val !== undefined) topic = val
    else if (flag === '--limit' && val !== undefined) limit = Number(val)
    else if (flag === '--lounge-db' && val !== undefined) loungeDb = val
    else if (flag === '--spellbook-db' && val !== undefined) spellbookDb = val
    else if (flag === '--gq-atlas' && val !== undefined) gqAtlas = val
    else {
      const pkt = deopt(`unknown argument "${a}"`, { argv }, t0)
      process.stderr.write(`[lounge-pulse] deopt (exit 75): ${pkt.deoptReason}\n`)
      process.stdout.write(`${JSON.stringify(pkt)}\n`)
      return EXIT_DEOPT
    }
  }
  const res = runLoungePulse({ topic, limit, loungeDb, spellbookDb, gqAtlas, dryRun })
  if ('deopt' in res && res.deopt) process.stderr.write(`[lounge-pulse] deopt (exit 75): ${res.deoptReason}\n`)
  process.stdout.write(`${JSON.stringify(res)}\n`)
  return res.exitCode
}

if (import.meta.main) process.exit(main(process.argv.slice(2)))
