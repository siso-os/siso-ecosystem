// release-ledger-dst: deterministic simulation of release applies through the REAL IdempotencyLedger (packages/contract),
// under the faults a release path meets: duplicated deliveries, lost acks (the client resends the same Idempotency-Key),
// reordering, an effect that crashes before it commits, and a duplicate that lands while the first apply is still running.
// The box under test is an adapter: one apply = one release recorded on the box (the pull-deploy ledger's job). Properties:
//   double-apply:<key>   the box applied one release key more than once (the bug class the ledger exists to prevent)
//   lost:<key>           the client was told applied/replayed but the box never applied it
//   replay-differs:<key> a replay answered with a different value than the apply did
//   stuck:<key>          the run hit maxEvents with the key never acknowledged (liveness under the fault budget)
//   concurrent-apply:<key> a second apply of a key started while the first was still running: the ledger forgot an
//                        in-flight key (re-audit #3, V13). The ledger is bounded (maxKeys 2..4 per seed), so a key it
//                        evicted after it finished may apply again: those re-applies (and the answers they give) are
//                        excused by the eviction log; an in-flight key is never excused
// simulateGate drives the REAL release gate (packages/deploy step()) the same way: a seeded client emits release events,
// the network duplicates, drops and reorders them, and after every accepted step no gate invariant may break (broken()).
// Every choice comes from one SeededRng: the same seed is the same run, so a failing seed is its own reproduction.
//   node packages/dst/release-ledger-dst.ts [--samples N] [--seed S]   S defaults to a fresh seed, always printed
import { requireRuns } from '../contract/contract.api.ts'
import { IdempotencyLedger } from '../contract/reliability.api.ts';
import type { Idempotent } from '../contract/reliability.api.ts';
import { broken, initial, KINDS, step, type Event, type Gate, type KillSwitch } from '../deploy/index.ts';
import { pathToFileURL } from 'node:url';
import { SeededRng } from './rng.ts';
import { realpathSync } from 'node:fs';

/** The ledger surface the simulation drives: the contract's IdempotencyLedger, or a planted variant in a test. */
export interface LedgerLike<R> { run(key: string, request: unknown, effect: () => Promise<R>): Promise<Idempotent<R>> }
/** The ledger under test for one seed, with the eviction log the run excuses re-applies by. */
export type MakeLedger = (maxKeys: number, onEvict: (key: string, state: 'running' | 'done') => void) => LedgerLike<string>
export const contractLedger: MakeLedger = (maxKeys, onEvict) => new IdempotencyLedger<string>({ maxKeys, onEvict })
export interface ReleaseSimConfig {
  readonly releases: number
  readonly dupRate: number
  readonly ackLossRate: number
  readonly crashRate: number
  readonly maxEvents: number
}
export const DEFAULT_RELEASE_SIM: ReleaseSimConfig = { releases: 6, dupRate: 0.3, ackLossRate: 0.3, crashRate: 0.15, maxEvents: 4_000 }
export interface ReleaseSimResult { readonly seed: number; readonly events: number; readonly applies: number; readonly violations: readonly string[] }

type Tick = () => void
const settle = async (): Promise<void> => { for (let i = 0; i < 8; i++) await Promise.resolve() }

/** One seeded run. The event queue is drained in a seeded random order; microtasks settle between events, so the
 *  interleaving of an async ledger is a pure function of the seed. */
export async function simulateReleases(seed: number, ledgerOf: LedgerLike<string> | MakeLedger,
  cfg: ReleaseSimConfig = DEFAULT_RELEASE_SIM): Promise<ReleaseSimResult> {
  const rng = new SeededRng(seed)
  const evictedDone = new Map<string, number>()
  const onEvict = (key: string, state: 'running' | 'done'): void => { if (state === 'done') evictedDone.set(key, (evictedDone.get(key) ?? 0) + 1) }
  // A small, seeded bound: eviction happens in most runs, so a ledger that evicts the wrong key is met.
  const ledger = typeof ledgerOf === 'function' ? ledgerOf(rng.int(2, 4), onEvict) : ledgerOf
  const running = new Map<string, number>()
  const queue: Tick[] = []
  const appliedCount = new Map<string, number>()
  const appliedValue = new Map<string, string>()
  const acked = new Map<string, string>()
  const violations = new Set<string>()
  const keys = Array.from({ length: cfg.releases }, (_, i) => `rel-${seed}-${i}`)
  let boxVersion = 0, applies = 0

  const deliver = (key: string): void => {
    const effect = (): Promise<string> => new Promise<string>((resolve, reject) => {
      if ((running.get(key) ?? 0) > 0) violations.add(`concurrent-apply:${key}`)
      running.set(key, (running.get(key) ?? 0) + 1)
      queue.push(() => {
        running.set(key, (running.get(key) ?? 1) - 1)
        if (rng.chance(cfg.crashRate)) { reject(new Error('crashed before commit')); return }
        boxVersion += 1; applies += 1
        const value = `v${boxVersion}`
        appliedCount.set(key, (appliedCount.get(key) ?? 0) + 1)
        appliedValue.set(key, value)
        resolve(value)
      })
    })
    const answer = async (): Promise<void> => {
      let r: Idempotent<string>
      try { r = await ledger.run(key, { release: key }, effect) } catch { queue.push(() => { send(key) }); return }
      if (r.kind === 'conflict') { queue.push(() => { send(key) }); return }
      if (r.kind === 'mismatch') { violations.add(`mismatch:${key}`); return }
      if (rng.chance(cfg.ackLossRate)) { queue.push(() => { send(key) }); return }
      const value = r.value
      queue.push(() => {
        const first = acked.get(key)
        if (first !== undefined && first !== value && !evictedDone.has(key)) violations.add(`replay-differs:${key}`)
        acked.set(key, value)
      })
    }
    void answer()
  }
  const send = (key: string): void => {
    if (acked.has(key)) return
    queue.push(() => { deliver(key) })
    if (rng.chance(cfg.dupRate)) queue.push(() => { deliver(key) })
  }

  for (const k of keys) send(k)
  let events = 0
  while (queue.length > 0 && events < cfg.maxEvents) {
    const [next] = queue.splice(rng.int(0, queue.length - 1), 1)
    next?.()
    events += 1
    await settle()
  }
  for (const k of keys) {
    const n = appliedCount.get(k) ?? 0
    const excused = evictedDone.get(k) ?? 0
    if (n > 1 + excused) violations.add(`double-apply:${k}`)
    const a = acked.get(k)
    if (a !== undefined && n === 0) violations.add(`lost:${k}`)
    if (a !== undefined && a !== appliedValue.get(k) && excused === 0) violations.add(`replay-differs:${k}`)
    if (a === undefined) violations.add(`stuck:${k}`)
  }
  return { seed, events, applies, violations: [...violations].toSorted() }
}

export interface GateSimConfig { readonly events: number; readonly dupRate: number; readonly dropRate: number }
const DEFAULT_GATE_SIM: GateSimConfig = { events: 600, dupRate: 0.2, dropRate: 0.1 }
export interface GateSimResult { readonly seed: number; readonly accepted: number; readonly violations: readonly string[] }
const KILL_SHAPES: readonly KillSwitch[] = [
  { global: false, backends: [], brands: [] }, { global: false, backends: [], brands: [] }, { global: true, backends: [], brands: [] },
  { global: false, backends: ['api'], brands: [] }, { global: false, backends: [], brands: ['acme'] },
  { global: false, backends: ['other'], brands: ['other'] },
]

/** One seeded run of the release gate behind a faulty network: every accepted event is checked against broken(). */
export function simulateGate(seed: number, gate: Gate = step, cfg: GateSimConfig = DEFAULT_GATE_SIM): GateSimResult {
  const rng = new SeededRng(seed)
  const inFlight: Event[] = []
  const violations = new Set<string>()
  let s = initial(), accepted = 0
  for (let i = 0; i < cfg.events; i++) {
    // The client: time passes often while a release is watched; kill-switch changes and stale plans are rarer.
    const kind = s.watching && rng.chance(0.33) ? 'tick' : KINDS[rng.int(0, KINDS.length - 1)] ?? 'tick'
    const skip = (kind === 'setKillSwitch' && rng.chance(0.5)) || ((kind === 'replayPlan' || kind === 'flagDiverge') && !rng.chance(0.125))
    if (!skip) {
      const killSwitch = KILL_SHAPES[rng.int(0, KILL_SHAPES.length - 1)] ?? { global: true, backends: [], brands: [] }
      const ev: Event = kind === 'setKillSwitch' ? { kind, killSwitch } : { kind, sha: rng.int(1, 8) }
      if (!rng.chance(cfg.dropRate)) inFlight.push(ev)
      if (rng.chance(cfg.dupRate)) inFlight.push(ev)
    }
    if (inFlight.length === 0) continue
    const [ev] = inFlight.splice(rng.int(0, inFlight.length - 1), 1)
    if (ev === undefined) continue
    const r = gate(s, ev)
    if (!r.ok) continue
    s = r.state
    accepted += 1
    for (const b of broken(s, gate)) violations.add(`${b}@${i}`)
    if (violations.size > 0) break
  }
  return { seed, accepted, violations: [...violations] }
}

/** `samples` seeded gate runs from `base`; the first failure stops the run. */
export function exploreGate(base: number, samples: number, gate: Gate = step, cfg: GateSimConfig = DEFAULT_GATE_SIM):
  { readonly runs: number; readonly failure: GateSimResult | null } {
  requireRuns('exploreGate samples', samples)
  for (let i = 0; i < samples; i++) {
    const r = simulateGate((base + i) >>> 0, gate, cfg)
    if (r.violations.length > 0) return { runs: i + 1, failure: r }
  }
  return { runs: samples, failure: null }
}

/** `samples` seeded runs from `base`, each against a fresh contract ledger; the first failure stops the run. */
export async function exploreReleases(base: number, samples: number,
  makeLedger: MakeLedger | (() => LedgerLike<string>) = contractLedger,
  cfg: ReleaseSimConfig = DEFAULT_RELEASE_SIM): Promise<{ readonly runs: number; readonly failure: ReleaseSimResult | null }> {
  requireRuns('exploreReleases samples', samples)
  for (let i = 0; i < samples; i++) {
    const r = await simulateReleases((base + i) >>> 0, makeLedger.length === 0 ? (makeLedger as () => LedgerLike<string>)() : makeLedger, cfg)
    if (r.violations.length > 0) return { runs: i + 1, failure: r }
  }
  return { runs: samples, failure: null }
}

async function main(argv: readonly string[]): Promise<number> {
  const at = (flag: string): string | undefined => { const i = argv.indexOf(flag); return i < 0 ? undefined : argv[i + 1] }
  const samples = Number(at('--samples') ?? '1000')
  const seed = Number(at('--seed') ?? String(Math.floor(Math.random() * 2 ** 31)))
  if (!Number.isSafeInteger(samples) || samples < 1 || !Number.isSafeInteger(seed)) {
    process.stderr.write('usage: release-ledger-dst.ts [--samples N] [--seed S]\n')
    return 2
  }
  process.stdout.write(`release-ledger-dst: seed ${seed}, ${samples} samples (rerun: --seed ${seed} --samples ${samples})\n`)
  const r = await exploreReleases(seed, samples)
  if (r.failure) { process.stdout.write(`FAIL ledger seed ${r.failure.seed}: ${r.failure.violations.join(', ')}\n`); return 1 }
  const g = exploreGate(seed, samples)
  if (g.failure) { process.stdout.write(`FAIL gate seed ${g.failure.seed}: ${g.failure.violations.join(', ')}\n`); return 1 }
  process.stdout.write(`PASS ${r.runs} ledger runs and ${g.runs} gate runs, 0 violations\n`)
  return 0
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) process.exitCode = await main(process.argv.slice(2))
