#!/usr/bin/env node
// siso-showcase: render a declarative brief as a branded, leak-scanned deck.
//   node bin/siso-showcase.ts <brief.json> --brand acme|siso [--out <dir>] [--creator-hashes <file>]...
// Writes <out>/index.html (standalone page, hand it to `show-page <out> <slug>`) and <out>/fragment.html
// (one <section>, for T3 html_render). Default out: out/<brand>-<slug>. Nothing is written when a check fails.
// Exit codes: 0 written, 1 bad input (brief, brand, usage), 2 refused by the leak scan.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { CLIENTS, ROOT, loadBrand } from '../src/brand.ts'
import { LeakError, loadCreatorHashes, type CreatorHashes } from '../src/leak.ts'
import { renderDeck } from '../showcase/render-deck.ts'
import { asRecord, parseJson, stringOr } from '../src/parse-json.ts'

const USAGE = `usage: siso-showcase <brief.json> --brand ${CLIENTS.join('|')} [--out <dir>] [--creator-hashes <file>]`

export function main(argv: string[]): number {
  let briefPath: string | undefined, brandSlug: string | undefined, out: string | undefined
  const hashFiles: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] ?? ''
    if (a === '--brand') brandSlug = argv[++i]
    else if (a === '--out') out = argv[++i]
    else if (a === '--creator-hashes') hashFiles.push(argv[++i] ?? '')
    else if (a === '-h' || a === '--help') { console.log(USAGE); return 0 }
    else if (!a.startsWith('-') && !briefPath) briefPath = a
    else { console.error(`unknown argument: ${a}\n${USAGE}`); return 1 }
  }
  if (!briefPath || !brandSlug) { console.error(USAGE); return 1 }
  for (const file of [process.env['SISO_CREATOR_HASHES'], process.env['CYTO_CREATOR_HASHES']]) {
    if (file && !hashFiles.includes(file)) hashFiles.push(file)
  }
  try {
    const creatorHashes: CreatorHashes[] = hashFiles.map((f) => loadCreatorHashes(f))
    const scan = { creatorHashes }
    const brand = loadBrand(brandSlug, scan)
    const brief = asRecord(parseJson(readFileSync(briefPath, 'utf8')))
    const deck = renderDeck(brief, brand, scan)
    const dir = resolve(out ?? join(ROOT, 'out', `${brand.slug}-${stringOr(brief['slug'], '')}`))
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'index.html'), deck.page)
    writeFileSync(join(dir, 'fragment.html'), deck.fragment)
    const lists = creatorHashes.length ? `, ${creatorHashes.length} creator list(s)` : ''
    console.log(`leak scan: clean${lists}`)
    console.log(`wrote ${join(dir, 'index.html')} (${Buffer.byteLength(deck.page)} B)`)
    console.log(`wrote ${join(dir, 'fragment.html')} (${Buffer.byteLength(deck.fragment)} B)`)
    console.log(`publish: show-page ${dir} ${brand.slug}-${stringOr(brief['slug'], '')}`)
    return 0
  } catch (e) {
    if (e instanceof LeakError) {
      console.error(e.message)
      for (const f of e.findings) console.error(`  ${f.kind}/${f.rule} ${f.sample}`)
      return 2
    }
    console.error((e as Error).message)
    return 1
  }
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2))
