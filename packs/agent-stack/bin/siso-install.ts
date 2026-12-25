#!/usr/bin/env node
// siso-install: validate the stack, or install it safely.
//   node bin/siso-install.ts --check [--root <dir>] [--creator-hashes <file>]
//   node bin/siso-install.ts --target <dir> [--dry-run] [--mode copy|symlink] [--force]
// --check exits 0 only when AGENTS.stack.md (< 2048 B), every clients/*/brand.json and every skill is clean.
// Install runs the same check first, never touches anything outside <dir>, and refuses unmanaged files without --force.
// Exit codes: 0 ok, 1 invalid input or conflicts, 2 a leak finding (nothing is installed).
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { ROOT } from '../src/brand.ts'
import { exitFor, runCheck } from '../src/check.ts'
import { apply, checkTarget, plan, receiptName } from '../src/install.ts'
import { loadCreatorHashes, type CreatorHashes } from '../src/leak.ts'
import { asRecord, parseJson, stringOr } from '../src/parse-json.ts'

const USAGE = `usage: siso-install --check [--root <dir>]
       siso-install --target <dir> [--dry-run] [--mode copy|symlink] [--force]`

export function main(argv: string[]): number {
  let check = false, dry = false, force = false, mode: string = 'copy', target: string | undefined, root = ROOT
  const hashFiles: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--check') check = true
    else if (a === '--dry-run') dry = true
    else if (a === '--force') force = true
    else if (a === '--mode') mode = argv[++i] ?? ''
    else if (a === '--target') target = argv[++i]
    else if (a === '--root') root = resolve(argv[++i] ?? '')
    else if (a === '--creator-hashes') hashFiles.push(argv[++i] ?? '')
    else if (a === '-h' || a === '--help') { console.log(USAGE); return 0 }
    else { console.error(`unknown argument: ${a}\n${USAGE}`); return 1 }
  }
  if (check === (target !== undefined) || (mode !== 'copy' && mode !== 'symlink')) { console.error(USAGE); return 1 }
  if (check && (dry || force)) { console.error('--check takes no --dry-run or --force'); return 1 }
  for (const file of [process.env['SISO_CREATOR_HASHES'], process.env['CYTO_CREATOR_HASHES']]) {
    if (file && !hashFiles.includes(file)) hashFiles.push(file)
  }
  try {
    const creatorHashes: CreatorHashes[] = hashFiles.map((f) => loadCreatorHashes(f))
    const report = runCheck(root, { creatorHashes })
    for (const l of report.lines) console.log(l)
    for (const i of report.issues) console.error(`${i.leak ? 'LEAK' : 'FAIL'} ${i.where}: ${i.msg}`)
    const code = exitFor(report)
    if (code) { console.error(`check: ${report.issues.length} issue(s); ${code === 2 ? 'leak findings, nothing installed' : 'not clean'}`); return code }
    if (check) { console.log('check: clean'); return 0 }

    const dest = resolve(target as string)
    checkTarget(root, dest)
    const actions = plan(root, dest, mode, force)
    for (const x of actions) console.log(`${x.kind.padEnd(9)} ${x.rel}${x.why ? ` (${x.why})` : ''}`)
    const bad = actions.filter((x) => x.kind === 'conflict' || x.kind === 'blocked')
    if (bad.length) {
      const advice = bad.some(x => x.kind === 'blocked') ? 'Resolve blocked paths before updating.' : 'Move them, or re-run with --force.'
      console.error(`${bad.length} destination(s) are not ours; nothing written. ${advice}`)
      return 1
    }
    if (dry) { console.log(`dry run: ${actions.length} file(s) planned, nothing written`); return 0 }
    const version = stringOr(asRecord(parseJson(readFileSync(join(root, 'package.json'), 'utf8')))['version'], '0.0.0')
    const receipt = apply(dest, mode, version, actions)
    console.log(`installed ${receipt.files.length} file(s) (${mode}); receipt: ${receiptName(dest)}`)
    return 0
  } catch (e) {
    console.error((e as Error).message)
    return 1
  }
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2))
