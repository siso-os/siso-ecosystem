#!/usr/bin/env node
// siso-spell: SISO Spells 2.0. Canonical spells/<id>/{SPELL.md,spell.json} -> zero-copy SKILL.md symlinks.
//   siso-spell list [--source <root>]
//   siso-spell verify [root] [--json] [--self-test] [--today YYYY-MM-DD]
//   siso-spell grimoires [--source <root>]
//   siso-spell inspect <id> [--source <root>]
//   siso-spell compile <target> --source <root> [--grimoire <name>] [--targets claude,codex,codexHome,gemini] [--lock-name <slug>] [--legacy-lock] [--dry-run]
// [--check]
//   siso-spell observe --spell <id> --kind <k> --evidence <e> --delta <d> [--log <path>]
//   siso-spell echo --spell <id> --kind <k> --evidence <t> --delta <t> [--trace-sha <h>] [--exit-code <n>] [--correction-sha256 <h>] [--metric-delta <n>]
// [--log <path>]
//   siso-spell steward-check <spellId> [--log <path>] [--wakes <path>] [--record-wake] [--json]
//   siso-spell coalesce [--log <path>] [--json]
//   siso-spell seal <id> [--source <root>]      rewrite spell.json spellSha256 after a reviewed SPELL.md edit
// Exit codes: 0 clean, 1 findings, 2 usage.
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { ROOT } from '../src/brand.ts'
import {
  DEFAULT_TARGETS, OBSERVATION_KINDS, OBSERVATION_LOG_REL, ObservationError, TARGET_DIRS, WAKES_LOG_REL, emitEvidenceEcho, evaluateStewardWake,
    extractEvidencePointer, coalesceObservations, compileSpells, countLines, listSpellIds, loadGrimoires, recordObservation, sha256, verifyCatalog, verifySpell,
  type TargetName,
} from '../src/spells.ts'
import { runSpellVerifySelfTest } from '../src/cantrips/self-test-gate.ts'
import { asRecord, isRecord, parseJson } from '../src/parse-json.ts'
import { must } from '../src/must.ts'

const USAGE = `usage: siso-spell list [--source <root>]
       siso-spell verify [root] [--json] [--self-test]
       siso-spell grimoires [--source <root>]
       siso-spell inspect <id> [--source <root>]
       siso-spell compile <target> --source <root> [--grimoire <name>] [--targets claude,codex] [--dry-run] [--check]
       siso-spell observe --spell <id> --kind <scar|shortcut|reagent|compression|cross-realm> --evidence <e> --delta <d> [scalar proof flags as echo] [--log \
<path>]
       siso-spell echo --spell <id> --kind <k> --evidence <t> --delta <t> [--trace-sha <h>] [--exit-code <n>] [--correction-sha256 <h>] [--metric-delta <n>] \
[--log <path>]
       siso-spell steward-check <spellId> [--log <path>] [--wakes <path>] [--record-wake] [--json]
       siso-spell coalesce [--log <path>] [--json]
       siso-spell seal <id> [--source <root>]`

type Args = { pos: string[]; flags: Map<string, string | true> }
const VALUE_FLAGS = new Set(['--source', '--grimoire', '--targets', '--spell', '--kind', '--evidence', '--delta', '--log', '--today', '--lock-name',
  '--trace-sha', '--exit-code', '--correction-sha256', '--metric-delta', '--wakes'])
const BOOL_FLAGS = new Set(['--json', '--self-test', '--dry-run', '--check', '--legacy-lock', '--record-wake', '--help', '-h'])

function parse(argv: string[]): Args | string {
  const pos: string[] = [], flags = new Map<string, string | true>()
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] ?? ''
    if (VALUE_FLAGS.has(a)) {
      const v = argv[++i]
      if (v === undefined) return `${a} needs a value`
      flags.set(a, v)
    } else if (BOOL_FLAGS.has(a)) flags.set(a, true)
    else if (a.startsWith('-')) return `unknown argument: ${a}`
    else pos.push(a)
  }
  return { pos, flags }
}

export function main(argv: string[]): number {
  const args = parse(argv)
  if (typeof args === 'string') { console.error(`${args}\n${USAGE}`); return 2 }
  const { pos, flags } = args
  const [cmd, ...rest] = pos
  if (!cmd || flags.has('--help') || flags.has('-h')) { console[cmd ? 'log' : 'error'](USAGE); return cmd ? 0 : 2 }
  const str = (k: string) => (typeof flags.get(k) === 'string' ? (flags.get(k) as string) : undefined)
  const source = resolve(str('--source') ?? ROOT)
  const today = str('--today')
  if (today !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(today)) { console.error('--today must be YYYY-MM-DD'); return 2 }

  switch (cmd) {
    case 'list': {
      if (rest.length) { console.error(USAGE); return 2 }
      for (const id of listSpellIds(source)) {
        const r = verifySpell(source, id, today)
        console.log(`${id.padEnd(24)} ${(r.school ?? '?').padEnd(14)} ${(r.tier ?? '?').padEnd(10)} v${r.version ?? '?'}  ${r.lines} lines${r.findings.length
          ? `  ${r.findings.length} finding(s)` : ''}`)
      }
      return 0
    }
    case 'grimoires': {
      if (rest.length) { console.error(USAGE); return 2 }
      for (const g of loadGrimoires(source).grimoires) console.log(`${g.id.padEnd(24)} ${g.spells.length}/7  ${g.spells.join(' ')}`)
      return 0
    }
    case 'verify': {
      if (rest.length > 1) { console.error(USAGE); return 2 }
      const root = resolve(rest[0] ?? '.')
      if (!existsSync(join(root, 'spells'))) { console.error(`no spells/ directory under ${root}`); return 2 }
      const selfTest = flags.has('--self-test') ? runSpellVerifySelfTest(today) : undefined
      if (selfTest && !selfTest.ok) {
        if (flags.has('--json')) console.log(JSON.stringify({ ok: false, selfTest }, null, 2))
        else console.error(`FAIL self-test: ${selfTest.reason ?? 'planted defect not caught'}`)
        return selfTest.exitCode
      }
      const rep = verifyCatalog(root, today)
      const emptyGuardFailed = Boolean(selfTest && rep.spells.length === 0)
      const ok = rep.ok && !emptyGuardFailed
      if (flags.has('--json')) console.log(JSON.stringify({ ok, ...(selfTest ? { selfTest: { ...selfTest, scannedCount: rep.spells.length } } : {}),
        grimoires: rep.grimoires.map((g) => ({ id: g.id, spells: g.spells.length })),
          spells: rep.spells.map((s) => ({ id: s.id, lines: s.lines, findings: s.findings })), findings: rep.findings }, null, 2))
      else {
        if (selfTest) console.log(`self-test: ok (${selfTest.scannedCount} fixtures, planted defects caught in ${selfTest.wallMs} ms)`)
        if (emptyGuardFailed) console.error(`FAIL verify: scannedCount == 0 under ${root}/spells`)
        for (const s of rep.spells) console.log(`${s.findings.length ? 'FAIL' : 'ok  '} ${s.id} (${s.lines} lines)`)
        for (const f of rep.findings) console.error(`FAIL ${f.spell} [${f.code}] ${f.msg}`)
        console.log(ok ? `verify: ${rep.spells.length} spell(s) and ${rep.grimoires.length} grimoire(s) clean` : `verify: ${rep.findings.length} finding(s)`)
      }
      return emptyGuardFailed ? 2 : ok ? 0 : 1
    }
    case 'inspect': {
      if (rest.length !== 1) { console.error(USAGE); return 2 }
      const dir = join(source, 'spells', must(rest[0]))
      if (!existsSync(join(dir, 'spell.json'))) { console.error(`no spell "${rest[0]}" under ${source}/spells`); return 2 }
      const rep = verifySpell(source, must(rest[0]), today)
      console.log(JSON.stringify({ ...asRecord(parseJson(readFileSync(join(dir, 'spell.json'), 'utf8'))),
        _verify: { lines: rep.lines, findings: rep.findings } }, null, 2))
      return rep.findings.length ? 1 : 0
    }
    case 'compile': {
      if (rest.length !== 1 || !str('--source')) { console.error(`compile needs <target> and --source <root>\n${USAGE}`); return 2 }
      const names = (str('--targets') ?? DEFAULT_TARGETS.join(',')).split(',').filter(Boolean)
      if (!names.length || names.some((n) => !(n in TARGET_DIRS))) { console.error(`--targets must be a list of: ${Object.keys(TARGET_DIRS).join(', ')}`);
        return 2 }
      if (flags.has('--dry-run') && flags.has('--check')) { console.error('--dry-run and --check are exclusive'); return 2 }
      if (!existsSync(join(source, 'spells'))) { console.error(`no spells/ directory under ${source}`); return 2 }
      const res = compileSpells({ source, target: resolve(must(rest[0])), targets: names as TargetName[], grimoire: str('--grimoire'),
        lockName: str('--lock-name'), legacyLock: flags.has('--legacy-lock'), dryRun: flags.has('--dry-run'), check: flags.has('--check'), today })
      for (const a of res.actions) console.log(`${a.op.padEnd(8)} ${a.path}${a.why ? ` (${a.why})` : ''}`)
      for (const f of res.findings) console.error(`FAIL ${f.spell} [${f.code}] ${f.msg}`)
      console.log(res.ok ? `compile: ${flags.has('--check') ? 'no drift' : flags.has('--dry-run') ? 'dry run clean' : 'done'}`
        : `compile: ${res.findings.length} finding(s)`)
      return res.ok ? 0 : 1
    }
    case 'observe': {
      const [spell, kind, evidence, delta] = ['--spell', '--kind', '--evidence', '--delta'].map(str)
      if (rest.length || !spell || !kind || !evidence || !delta) { console.error(USAGE); return 2 }
      try {
        const o = recordObservation(resolve(str('--log') ?? OBSERVATION_LOG_REL), { spellId: spell, kind, evidence, proposedDelta: delta,
          trace_sha: str('--trace-sha'), exitCode: str('--exit-code') === undefined ? undefined : Number(str('--exit-code')),
            correctionSha256: str('--correction-sha256'), metricDelta: str('--metric-delta') === undefined ? undefined : Number(str('--metric-delta')) })
        console.log(JSON.stringify(o))
        return 0
      } catch (e) {
        if (!(e instanceof ObservationError)) throw e
        console.error(`FAIL ${e.message}`)
        return 1
      }
    }
    case 'echo': {
      const [spell, kind, evidence, delta] = ['--spell', '--kind', '--evidence', '--delta'].map(str)
      if (rest.length || !spell || !kind || !evidence || !delta) { console.error(USAGE); return 2 }
      if (!OBSERVATION_KINDS.includes(kind as never)) { console.error(`--kind must be one of ${OBSERVATION_KINDS.join(' | ')}`); return 2 }
      const num = (k: string) => (str(k) === undefined ? undefined : Number(str(k)))
      const proof = { trace_sha: str('--trace-sha'), exitCode: num('--exit-code'), correctionSha256: str('--correction-sha256'),
        metricDelta: num('--metric-delta') }
      if (!extractEvidencePointer(proof)) {
        console.error('FAIL echo needs a scalar proof: --trace-sha <64 hex>, --exit-code 1..255, --correction-sha256 <64 hex> or non-zero --metric-delta; ' +
          'prose alone is dropped by the steward'); return 1 }
      try {
        console.log(JSON.stringify(emitEvidenceEcho(resolve(str('--log') ?? OBSERVATION_LOG_REL),
          { id: spell, severity: kind === 'scar' ? 'scar' : 'normal', ...proof })))
        return 0
      } catch (e) {
        if (!(e instanceof ObservationError)) throw e
        console.error(`FAIL ${e.message}`)
        return 1
      }
    }
    case 'steward-check': {
      if (rest.length !== 1) { console.error(USAGE); return 2 }
      const rep = evaluateStewardWake(resolve(str('--log') ?? OBSERVATION_LOG_REL), resolve(str('--wakes') ?? WAKES_LOG_REL), must(rest[0]),
        { record: flags.has('--record-wake') })
      console.log(flags.has('--json') ? JSON.stringify(rep) : `${rep.wake ? 'WAKE'
        : 'sleep'} ${rep.id} reason=${rep.reason} fresh=${rep.echoes} total=${rep.count}${rep.hasScar ? ' scar' : ''}`)
      return 0
    }
    case 'coalesce': {
      if (rest.length) { console.error(USAGE); return 2 }
      const { batches, skipped } = coalesceObservations(resolve(str('--log') ?? OBSERVATION_LOG_REL))
      if (flags.has('--json')) console.log(JSON.stringify({ batches, skipped }, null, 2))
      else {
        for (const b of batches) console.log(`${b.spellId.padEnd(24)} ${b.count} pending  ${Object.entries(b.kinds).map(([k, n]) => `${k}=${n}`).join(' ')}`)
        if (!batches.length) console.log('no pending observations')
        if (skipped) console.error(`skipped ${skipped} unreadable line(s)`)
      }
      return skipped ? 1 : 0
    }
    case 'seal': {
      if (rest.length !== 1) { console.error(USAGE); return 2 }
      const dir = join(source, 'spells', must(rest[0]))
      if (!existsSync(join(dir, 'spell.json')) || !existsSync(join(dir, 'SPELL.md'))) { console.error(`no spell "${rest[0]}" under ${source}/spells`);
        return 2 }
      const text = readFileSync(join(dir, 'SPELL.md'), 'utf8')
      const m = parseJson(readFileSync(join(dir, 'spell.json'), 'utf8'))
      if (!isRecord(m)) { console.error(`spell.json for "${rest[0]}" must be a JSON object`); return 1 }
      const digest = sha256(text)
      m['spellSha256'] = digest
      writeFileSync(join(dir, 'spell.json'), `${JSON.stringify(m, null, 2)}\n`)
      console.log(`sealed ${rest[0]} ${digest} (${countLines(text)} lines)`)
      return 0
    }
    default:
      console.error(`unknown command: ${cmd}\n${USAGE}`)
      return 2
  }
}

if (import.meta.main) process.exit(main(process.argv.slice(2)))
