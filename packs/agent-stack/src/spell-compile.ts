// SISO Spells 2.0 compiler: project spells/<id>/SPELL.md as zero-copy symlinks into runtime skill folders.
import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { DEFAULT_TARGETS, LOCK_SCHEMA, TARGET_DIRS, lockRelFor, loadSpellbook, sha256, type Finding, type Obj, type Spellbook,
  type TargetName } from './spell-verify.ts'
import { asBook, verifyCatalog } from './spell-grimoire.ts'
import { asRecord, parseJson } from './parse-json.ts'

// ---------------------------------------------------------------- compiler
export type Action = { op: 'link' | 'relink' | 'keep' | 'remove' | 'lock' | 'conflict' | 'drift'; path: string; why?: string }
export type CompileResult = { actions: Action[]; findings: Finding[]; lock: Obj; ok: boolean }
export type CompileOptions = { source: string; target: string; targets?: TargetName[]; dryRun?: boolean; check?: boolean; today?: string | undefined;
  grimoire?: string | undefined; lockName?: string | undefined; legacyLock?: boolean }

const isLink = (p: string) => { try { return lstatSync(p).isSymbolicLink() } catch { return false } }
/** A relative symlink resolves against the REAL directory holding it, so a symlinked runtime folder needs its realpath as the base. */
const realBase = (dir: string) => { try { return isLink(dir) ? realpathSync(dir) : dir } catch { return dir } }

function buildLock(source: string, ids: string[], targets: TargetName[], book: Spellbook): Obj {
  return {
    schema: LOCK_SCHEMA,
    spellbook: book.id,
    targets: [...targets].toSorted(),
    spells: ids.map((id) => {
      const m = asRecord(parseJson(readFileSync(join(source, 'spells', id, 'spell.json'), 'utf8')))
      return {
        id, version: m['version'], spellSha256: sha256(readFileSync(join(source, 'spells', id, 'SPELL.md'))),
        links: targets.map((t) => `${TARGET_DIRS[t]}/${id}/SKILL.md`).toSorted(),
      }
    }),
  }
}
function lockedIds(lock: unknown): string[] {
  const spells = asRecord(lock)['spells']
  if (!Array.isArray(spells)) throw new TypeError('lock has no spells array')
  return spells.map((s) => String(asRecord(s)['id']))
}
const lockText = (lock: Obj) => `${JSON.stringify(lock, null, 2)}\n`

/**
 * Project spells/<id>/SPELL.md into <target>/<runtime>/<id>/SKILL.md as relative symlinks (zero copy: one canonical file).
 * Never overwrites a real file or a foreign link; refuses an invalid catalog. `grimoire` compiles one role bundle instead of spellbook.json. `check` only
 * reports drift.
 */
export function compileSpells(opts: CompileOptions): CompileResult {
  const source = resolve(opts.source), target = resolve(opts.target)
  const targets = [...new Set(opts.targets ?? [...DEFAULT_TARGETS])]
  const actions: Action[] = []
  const rep = verifyCatalog(source, opts.today)
  const findings = [...rep.findings]
  let { book } = loadSpellbook(source)
  if (opts.grimoire !== undefined) {
    const g = rep.grimoires.find((x) => x.id === opts.grimoire)
    if (g) book = asBook(g)
    else findings.push({ spell: 'compile', code: 'grimoire',
      msg: `no grimoire "${opts.grimoire}"; have: ${rep.grimoires.map((x) => x.id).join(', ') || 'none'}` })
  }
  if (findings.length) return { actions, findings, lock: {}, ok: false }
  const ids = [...book.spells].toSorted()
  const lock = buildLock(source, ids, targets, book)
  const LOCK_REL = lockRelFor(source, { lockName: opts.lockName, legacy: opts.legacyLock })
  const lockPath = join(target, LOCK_REL)
  const bad = (code: string, msg: string, spell = 'compile') => findings.push({ spell, code, msg })

  let prevIds: string[] = []
  if (existsSync(lockPath)) {
    try { prevIds = lockedIds(parseJson(readFileSync(lockPath, 'utf8'))) } catch { bad('lock', `${LOCK_REL} is not valid JSON; delete it to rebuild`) }
  }
  const mutate = !opts.dryRun && !opts.check
  for (const t of targets) {
    for (const id of ids) {
      const link = join(target, TARGET_DIRS[t], id, 'SKILL.md')
      const idDir = dirname(link)
      const rel = relative(target, link)
      if (isLink(idDir)) {
        actions.push({ op: 'conflict', path: relative(target, idDir), why: `directory is a symlink to ${readlinkSync(idDir)}; not written through` })
        bad('conflict', `${relative(target, idDir)} is a directory symlink; refusing to write ${rel} through it`, id)
        continue
      }
      const want = relative(join(realBase(join(target, TARGET_DIRS[t])), id), join(source, 'spells', id, 'SPELL.md'))
      if (isLink(link)) {
        if (readlinkSync(link) === want) { actions.push({ op: 'keep', path: rel }); continue }
        if (prevIds.includes(id)) {
          actions.push({ op: opts.check ? 'drift' : 'relink', path: rel, why: `points at ${readlinkSync(link)}, want ${want}` })
          if (mutate) { rmSync(link); symlinkSync(want, link) }
        } else { actions.push({ op: 'conflict', path: rel, why: 'foreign symlink; remove it by hand' }); bad('conflict', `${rel} is a foreign symlink`, id) }
      } else if (existsSync(link)) {
        actions.push({ op: 'conflict', path: rel, why: 'real file; not overwritten' }); bad('conflict', `${rel} is a real file; refusing to overwrite`, id)
      } else {
        actions.push({ op: opts.check ? 'drift' : 'link', path: rel, why: opts.check ? 'missing' : `-> ${want}` })
        if (mutate) { mkdirSync(dirname(link), { recursive: true }); symlinkSync(want, link) }
      }
    }
  }
  // Stale: ids this lock managed before that left the book. Only symlinks are ever removed.
  for (const id of prevIds.filter((p) => !ids.includes(p))) {
    for (const t of targets) {
      const link = join(target, TARGET_DIRS[t], id, 'SKILL.md')
      if (!isLink(link)) continue
      const rel = relative(target, link)
      actions.push({ op: opts.check ? 'drift' : 'remove', path: rel, why: 'spell left the spellbook' })
      if (mutate) rmSync(link)
    }
  }
  const text = lockText(lock)
  const current = existsSync(lockPath) ? readFileSync(lockPath, 'utf8') : undefined
  if (current === text) actions.push({ op: 'keep', path: LOCK_REL })
  else {
    actions.push({ op: opts.check ? 'drift' : 'lock', path: LOCK_REL, why: current === undefined ? 'missing' : 'stale' })
    if (mutate) { mkdirSync(dirname(lockPath), { recursive: true }); writeFileSync(lockPath, text) }
  }
  if (opts.check) for (const a of actions) if (a.op === 'drift') bad('drift', `${a.path}: ${a.why}`)
  return { actions, findings, lock, ok: findings.length === 0 }
}
