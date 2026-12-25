#!/usr/bin/env node
// siso-adopt: install and verify siso-agent-stack portable guides, AGENTS.md pointer, and optional Agent Kit (siso-kit).
//   node bin/siso-adopt.ts [--target <dir>] [--kit <dir>] [--install-dir <rel>] [--mode copy|symlink]
//                          [--name <slug>] [--role client|pack|data|source|core] [--skills a,b]
//                          [--force] [--no-git] [--dry-run] [--check] [--json]
// Exit codes: 0 ok, 1 missing/drift/conflict/invalid input, 2 leak finding (nothing written).
import { ROOT } from '../src/brand.ts'
import { DEFAULT_INSTALL_DIR, KIT_ROLES, runAdopt, type KitRole } from '../src/adopt.ts'
import { loadCreatorHashes, type CreatorHashes } from '../src/leak.ts'
import { type Mode } from '../src/install.ts'

const USAGE = `usage: siso-adopt [--target <dir>] [--kit <dir>] [--install-dir <rel>] [--mode copy|symlink]
                  [--name <slug>] [--role ${KIT_ROLES.join('|')}] [--skills a,b]
                  [--root <dir>] [--creator-hashes <file>]
                  [--force] [--no-git] [--dry-run] [--check] [--json]`

function needValue(flag: string, value: string | undefined): string {
  if (value === undefined || value === '') throw new Error(`${flag} needs a value`)
  return value
}

export function main(argv: string[]): number {
  let target = '.'
  let root = ROOT
  let installDir = DEFAULT_INSTALL_DIR
  let mode: Mode = 'copy'
  let modeExplicit = false
  let kit: string | undefined
  let name: string | undefined
  let role: KitRole = 'client'
  let skills: string[] | undefined
  let force = false
  let noGit = false
  let dryRun = false
  let check = false
  let json = false
  const hashFiles: string[] = []

  try {
    for (let i = 0; i < argv.length; i++) {
      const a = argv[i]
      if (a === '--target') target = needValue(a, argv[++i])
      else if (a === '--kit') kit = needValue(a, argv[++i])
      else if (a === '--install-dir') installDir = needValue(a, argv[++i])
      else if (a === '--mode') {
        const v = needValue(a, argv[++i])
        if (v !== 'copy' && v !== 'symlink') throw new Error(`invalid --mode "${v}": expected copy|symlink`)
        mode = v
        modeExplicit = true
      } else if (a === '--name') name = needValue(a, argv[++i])
      else if (a === '--role') {
        const v = needValue(a, argv[++i])
        if (!(KIT_ROLES as readonly string[]).includes(v)) throw new Error(`invalid --role "${v}": expected ${KIT_ROLES.join('|')}`)
        role = v as KitRole
      } else if (a === '--skills') {
        skills = needValue(a, argv[++i]).split(',').map((s) => s.trim()).filter(Boolean)
      } else if (a === '--root') root = needValue(a, argv[++i])
      else if (a === '--creator-hashes') hashFiles.push(needValue(a, argv[++i]))
      else if (a === '--force') force = true
      else if (a === '--no-git') noGit = true
      else if (a === '--dry-run') dryRun = true
      else if (a === '--check') check = true
      else if (a === '--json') json = true
      else if (a === '-h' || a === '--help') { console.log(USAGE); return 0 }
      else throw new Error(`unknown argument: ${a}`)
    }

    for (const file of [process.env['SISO_CREATOR_HASHES'], process.env['CYTO_CREATOR_HASHES']]) {
      if (file && !hashFiles.includes(file)) hashFiles.push(file)
    }
    const creatorHashes: CreatorHashes[] = hashFiles.map((f) => loadCreatorHashes(f))
    const result = runAdopt({
      target, root, installDir, mode, modeExplicit, kit, name, role, skills, force, noGit, dryRun, check, creatorHashes,
    })

    if (json) {
      console.log(JSON.stringify(result, null, 2))
      return result.exitCode
    }

    const c = result.stack.counts
    console.log(
      `stack      ${result.stack.status.padEnd(10)} ${result.installDir} `
      + `(mode=${result.installMode}, create=${c.create}, update=${c.update}, overwrite=${c.overwrite}, `
      + `remove=${c.remove}, unchanged=${c.unchanged}, conflict=${c.conflict}, blocked=${c.blocked})`,
    )
    console.log(
      `agents-md  ${result.agentsMd.status.padEnd(10)} ${result.agentsMd.path} -> ${result.agentsMd.pointer}`
      + (result.agentsMd.note ? ` (${result.agentsMd.note})` : ''),
    )
    console.log(`kit        ${result.kit.status.padEnd(10)} ${result.kit.detail}`)
    for (const issue of result.issues) {
      console.error(`${issue.kind === 'leak' ? 'LEAK' : 'FAIL'} [${issue.step}] ${issue.path}: ${issue.message}`)
    }
    if (result.exitCode === 0) {
      if (result.mode === 'dry-run') console.log('adopt: dry run, nothing written')
      else if (result.mode === 'check') console.log('adopt: clean')
      else console.log('adopt: ready')
    } else {
      console.error(`adopt: ${result.issues.length} issue(s)${result.exitCode === 2 ? '; leak findings, nothing written' : ''}`)
    }
    return result.exitCode
  } catch (err) {
    console.error(`${err instanceof Error ? err.message : String(err)}\n${USAGE}`)
    return 1
  }
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2))
