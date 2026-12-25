#!/usr/bin/env node
// siso-cockpit: render a client's roles.json into T3 policy, Claude managed settings, Bifrost keys and a lock; or
// run the sovereignty exit drill against them.
//   node bin/siso-cockpit.ts render --roles <roles.json> [--out <dir>]
//   node bin/siso-cockpit.ts exit-drill --roles <roles.json> [--dir <rendered dir>]
// render writes nothing unless roles.json is valid. exit-drill without --dir renders in memory, then drills it.
// Exit codes: 0 ok, 1 bad input or invalid roles, 2 the exit drill failed.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { RENDERED_NAMES, parseRoles, renderCockpit, type RenderedFiles } from '../src/cockpit.ts'
import { runExitDrill } from '../src/exit-drill.ts'

const USAGE = `usage: siso-cockpit render --roles <roles.json> [--out <dir>]
       siso-cockpit exit-drill --roles <roles.json> [--dir <rendered dir>]`

export function main(argv: string[]): number {
  const [cmd, ...rest] = argv
  if (cmd === '-h' || cmd === '--help') { console.log(USAGE); return 0 }
  if (cmd !== 'render' && cmd !== 'exit-drill') { console.error(USAGE); return 1 }
  let rolesPath: string | undefined, dir: string | undefined
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]
    if (a === '--roles') rolesPath = rest[++i]
    else if ((a === '--out' && cmd === 'render') || (a === '--dir' && cmd === 'exit-drill')) dir = rest[++i]
    else { console.error(`unknown argument: ${a}\n${USAGE}`); return 1 }
  }
  if (!rolesPath || !existsSync(rolesPath)) { console.error(`--roles <file> is required and must exist\n${USAGE}`); return 1 }
  const rolesText = readFileSync(rolesPath, 'utf8')
  const parsed = parseRoles(rolesText)
  if (!parsed.ok) { console.error(`invalid roles.json:\n- ${parsed.errors.join('\n- ')}`); return 1 }
  let files: RenderedFiles = renderCockpit(parsed.roles)

  if (cmd === 'render') {
    const out = resolve(dir ?? 'out/cockpit')
    mkdirSync(out, { recursive: true })
    for (const name of RENDERED_NAMES) writeFileSync(join(out, name), files[name] ?? '')
    console.log(`cockpit: ${parsed.roles.seats.length} seats rendered to ${out} (${RENDERED_NAMES.join(', ')})`)
    return 0
  }
  if (dir) {
    const root = resolve(dir)
    files = {}
    for (const name of RENDERED_NAMES) if (existsSync(join(root, name))) files[name] = readFileSync(join(root, name), 'utf8')
  }
  const result = runExitDrill(files, rolesText)
  for (const c of result.checks) console.log(`${c.ok ? 'PASS' : 'FAIL'} ${c.name}: ${c.detail}`)
  console.log(`exit drill: ${result.pass ? 'PASS' : 'FAIL'} (sisoRuntimeDeps=${result.sisoRuntimeDeps})`)
  return result.pass ? 0 : 2
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2))
