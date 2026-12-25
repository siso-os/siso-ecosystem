// One change's mutants, measured in shares on several runners (siso-diff-mutants --shard i/n --json), scored as one:
// `--merge a.json,b.json`. The bar is the whole change's, so a share that is missing, measured twice or taken from another
// commit is an error, never a smaller change.
import { readFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { err, ok, type Parsed } from '../contract/index.ts'
import { isRecord, parseJson } from '../contract/contract.api.ts'
import { formatReport, parseArgs as measureArgs, planChange, scored, tooWide, type CliIo, type Report } from './diff-mutants.ts'

const STATUSES: ReadonlySet<unknown> = new Set(['killed', 'hung', 'crowded', 'bloated', 'timeout', 'infra', 'survived', 'no-coverage', 'no-operator'])
const isNonNegInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0
const isPosInt = (v: unknown): v is number => isNonNegInt(v) && v >= 1
const isShardObj = (v: unknown): boolean => isRecord(v) && isPosInt(v['index']) && isPosInt(v['count']) && isNonNegInt(v['mutants'])
const isPlanObj = (v: unknown): boolean => isRecord(v) && isNonNegInt(v['capped']) && isNonNegInt(v['missed']) && typeof v['seed'] === 'string'
const isMutantObj = (m: unknown): boolean =>
  isRecord(m) && typeof m['id'] === 'string' && typeof m['file'] === 'string' && isPosInt(m['place']) && STATUSES.has(m['status'])
const isShare = (r: unknown): r is Report => isRecord(r) && r['schema'] === 'siso.diff-mutants/1'
  && isShardObj(r['shard']) && isPlanObj(r['plan']) && Array.isArray(r['mutants']) && r['mutants'].every(isMutantObj)

/** The whole change's report from every share's, or why they do not add up to one. */
export function mergeShares(files: readonly string[], threshold: number): Parsed<Report> {
  const parts: Report[] = []
  for (const f of files) {
    let raw: unknown
    try { raw = parseJson(readFileSync(f, 'utf8')) } catch (e) { return err(`${f}: ${e instanceof Error ? e.message : String(e)}`) }
    if (!isShare(raw)) return err(`${f}: not the --json report of a --shard run`)
    parts.push(raw)
  }
  const [first] = parts
  if (!first?.shard) return err('no report to merge')
  const about = (r: Report): string => JSON.stringify([r.mode, r.base, r.head, r.shard?.count, r.shard?.mutants, r.plan])
  const other = parts.findIndex((r) => about(r) !== about(first))
  if (other !== -1) return err(`${files[other] ?? ''}: measured another change or split than ${files[0] ?? ''}`)
  const shares = parts.map((r) => r.shard?.index ?? 0).toSorted((a, b) => a - b), { count, mutants: total } = first.shard
  if (shares.length !== count || shares.some((s, i) => s !== i + 1)) return err(`shares ${shares.join(', ')} of ${count}: every share must be there once`)
  const mutants = parts.flatMap((r) => r.mutants), known = new Set(mutants.map((m) => m.id)).size
  if (mutants.length !== total || known !== total) return err(`${known} of ${total} mutants measured, in ${mutants.length} results`)
  const ran = parts.flatMap((r) => r.baseline ?? [])
  const baseline = ran.length === 0 ? null : { tests: [...new Set(ran.flatMap((b) => b.tests))].toSorted(), ms: Math.max(...ran.map((b) => b.ms)),
    wall: [...new Set(ran.map((b) => b.wall))].toSorted().join(', ') }
  return ok(scored({ schema: first.schema, mode: first.mode, base: first.base, head: first.head, threshold, shard: null, plan: first.plan }, mutants, baseline))
}

/** One share up to 15 mutants, for setup takes longer than they do: 43 s, and 9 to 73 s of work in seven landings of 1 to 13. Above that the three
 *  it always had: 46 took 327 s, which one machine would have made twice as long a wait. From 150 on 50 mutants to a share, and 8 shares at most: a
 *  queue run asks for ten more, and there are 20. That is the 400 of LARGEST; of a larger change 400 are drawn (mutant-draw.ts). Measured on 233
 *  green runs of 22 to 25 Dec 2026: from 110 mutants on, the slowest share of three took 3.2 s a mutant in half of them and 10.3 s at worst. So a
 *  full share takes 160 s, or 515 s at worst. A change whose mistakes hang takes more: #308's slowest share of eight ran 920 s, with six hangs
 *  of 170 to 298 s in the change. Hence 30 minutes for the job. */
const FEW = 15, PER_SHARE = 50, MOST_SHARES = 8
/** The shares of a change with this many mutants, each `i/n` once: what the queue's matrix runs. A pull request takes one, three or
 *  eight by its additions, for it does not wait to be counted (verify.yml). */
export const sharesFor = (mutants: number): readonly string[] => {
  const n = mutants <= FEW ? 1 : Math.min(MOST_SHARES, Math.max(3, Math.ceil(mutants / PER_SHARE)))
  return Array.from({ length: n }, (_, i) => `${i + 1}/${n}`)
}

const realIo: CliIo = { out: (s) => { process.stdout.write(`${s}\n`) }, err: (s) => { process.stderr.write(`${s}\n`) } }
/** `--merge A,B,.. [--threshold PCT] [--json]`: 0 when the whole change meets the bar, 1 below it, 2 when the shares are not one change. */
export function mergeMain(argv: readonly string[], io: CliIo = realIo): number {
  let v: { merge?: string; threshold?: string; json?: boolean }
  try {
    v = parseArgs({ args: [...argv], options: { merge: { type: 'string' }, threshold: { type: 'string' }, json: { type: 'boolean' } } }).values
  } catch (e) { io.err(`diff-mutants: ${e instanceof Error ? e.message : String(e)}`); return 2 }
  const threshold = Number(v.threshold ?? '80')
  if (!(threshold >= 0 && threshold <= 100)) { io.err('diff-mutants: --threshold takes a number from 0 to 100'); return 2 }
  const whole = mergeShares((v.merge ?? '').split(',').filter(Boolean), threshold)
  if (!whole.ok) { io.err(`diff-mutants: ${whole.error}`); return 2 }
  for (const l of v.json ? [JSON.stringify(whole.value, null, 2)] : formatReport(whole.value)) io.out(l)
  return whole.value.ok ? 0 : 1
}

/** `--shares --base REF [--merge-base] [--repo DIR]`: `shares=[..]` as $GITHUB_OUTPUT takes it. A change of more files than a run
 *  measures lines is 1 here, before a machine is spent on it. */
export function sharesMain(argv: readonly string[], io: CliIo = realIo): number {
  try {
    const { plan } = planChange(measureArgs(argv.filter((a) => a !== '--shares'))), n = plan.mutants.length
    if (plan.missed > 0) { io.err(`diff-mutants: ${tooWide(plan.files, plan.missed)}`); return 1 }
    io.err(`diff-mutants: ${plan.changedTsLines} changed .ts line(s), ${n + plan.capped} to break, ${n} measured`)
    io.out(`shares=${JSON.stringify(sharesFor(n))}`)
    return 0
  } catch (e) { io.err(`diff-mutants: ${e instanceof Error ? e.message : String(e)}`); return 2 }
}
