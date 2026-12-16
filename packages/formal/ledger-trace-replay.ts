#!/usr/bin/env node
// ledger-trace-replay: binds idempotency-ledger.qnt to packages/contract (the real IdempotencyLedger and RetryBudget).
//   node packages/formal/ledger-trace-replay.ts <trace.itf.json>...      exit 0 conforms, 1 diverges, 2 usage
// For every state of a Quint ITF trace it performs the spec's action on the code and checks (1) the code answered what
// the spec answered (started, conflict, replayed + value, applied + value, crashed, granted, denied, refunded) and
// (2) the code's state equals the spec's: ledger size (keys not "none"), applies per key, and the bucket's tokens.
// An effect is a promise the replay holds open: begin starts it, commit resolves it, crash rejects it; microtasks settle
// between steps, so "started" is a run that has not answered yet.
import { readFileSync, realpathSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { isRecord } from '../contract/contract.api.ts'
import { IdempotencyLedger, RetryBudget, type BudgetSpec, type Idempotent } from '../contract/reliability.api.ts'
import { decode, type Json } from './release-trace-replay.ts'

export const LEDGER_SPEC = fileURLToPath(new URL('./idempotency-ledger.qnt', import.meta.url))
export const LEDGER_MAIN = 'idempotency_ledger'
export const LEDGER_WITNESSES = ['wConflict', 'wReplayed', 'wRetryAfterCrash', 'wDenied', 'wFull', 'wEvicted'] as const
/** Must equal MAX_KEYS in the spec: the replay drives a ledger exactly as small, so eviction is replayed too (V13). */
export const LEDGER_MAX_KEYS = 2
/** Must equal CAPACITY, RETRY_COST, TIMEOUT_COST and SUCCESS_REFUND in the spec (a test compares them). */
export const LEDGER_BUDGET: BudgetSpec = { capacity: 20, retryCost: 5, timeoutCost: 10, successRefund: 1 }

/** The ledger surface the replay drives: the contract's IdempotencyLedger, or a planted variant in a test. */
export interface ReplayLedger { run(key: string, request: unknown, effect: () => Promise<number>): Promise<Idempotent<number>>; readonly size: number }
interface Act { kind: string; key: number; cost: number; result: string; value: number }
interface SpecState { ledger: Array<[number, { st: string; value: number }]>; applied: Array<[number, number]>; tokens: number; lastAction: Act }
const isSpecState = (v: unknown): v is SpecState => isRecord(v) && Array.isArray(v['ledger']) && Array.isArray(v['applied']) &&
  typeof v['tokens'] === 'number' &&
  isRecord(v['lastAction']) && typeof v['lastAction']['kind'] === 'string' && typeof v['lastAction']['result'] === 'string'

const settle = async (): Promise<void> => { for (let i = 0; i < 8; i++) await Promise.resolve() }
type Outcome = { kind: 'pending' } | { kind: 'answered'; r: Idempotent<number> } | { kind: 'threw' }

/** Replays one trace; null when the code conforms, else the first divergence, naming the state. */
export async function replayLedger(states: readonly Json[],
  make: () => ReplayLedger = () => new IdempotencyLedger<number>({ maxKeys: LEDGER_MAX_KEYS })): Promise<string | null> {
  const ledger = make(), budget = new RetryBudget(LEDGER_BUDGET)
  const effects = new Map<number, Array<{ resolve: (v: number) => void; reject: (e: Error) => void; out: () => Outcome }>>()
  const applies = new Map<number, number>()
  for (const [i, raw] of states.entries()) {
    const s = decode(raw)
    if (!isSpecState(s)) return `state ${i}: not an idempotency-ledger state`
    const a = s.lastAction
    if (i === 0) { if (a.kind !== 'init') return 'state 0: the trace does not start at init'; continue }
    let got: string
    if (a.kind === 'begin') {
      let outcome: Outcome = { kind: 'pending' }
      const slot = { resolve: (_v: number) => {}, reject: (_e: Error) => {}, out: () => outcome }
      const call = async (): Promise<void> => {
        try {
          const r = await ledger.run(String(a.key), { key: a.key }, () => new Promise<number>((resolve, reject) => {
            slot.resolve = (v) => { applies.set(a.key, (applies.get(a.key) ?? 0) + 1); resolve(v) }
            slot.reject = reject
          }))
          outcome = { kind: 'answered', r }
        } catch { outcome = { kind: 'threw' } }
      }
      void call()
      await settle()
      const o = slot.out()
      if (o.kind === 'pending') { effects.set(a.key, [...(effects.get(a.key) ?? []), slot]); got = 'started 0' }
      else if (o.kind === 'threw') got = 'threw 0'
      else if (o.r.kind === 'replayed' || o.r.kind === 'applied') got = `${o.r.kind} ${o.r.value}`
      else got = o.r.kind === 'conflict' && /ledger full/.test(o.r.error) ? 'full 0' : `${o.r.kind} 0`
    } else if (a.kind === 'commit' || a.kind === 'crash') {
      const open = effects.get(a.key) ?? []
      const first = open.shift()
      if (first === undefined) return `state ${i}: the spec ${a.kind}s key ${a.key}, but the code has no effect running for it`
      if (a.kind === 'commit') first.resolve(a.value); else first.reject(new Error('crashed before commit'))
      await settle()
      const o = first.out()
      if (o.kind === 'threw') got = 'crashed 0'
      else if (o.kind === 'answered' && o.r.kind === 'applied') got = `applied ${o.r.value}`
      else got = `${o.kind === 'answered' ? o.r.kind : 'pending'} 0`
    } else if (a.kind === 'acquire') {
      got = budget.acquire(a.cost === LEDGER_BUDGET.timeoutCost ? 'timeout' : 'error') === null ? 'denied 0' : 'granted 0'
    } else if (a.kind === 'succeed') {
      budget.succeeded(a.cost)
      got = 'refunded 0'
    } else return `state ${i}: unknown action ${a.kind}`
    const want = `${a.result} ${a.result === 'replayed' || a.result === 'applied' ? a.value : 0}`
    if (got !== want) return `state ${i}: ${a.kind}(${a.key || a.cost}): the spec says ${want}, the code says ${got}`
    const size = s.ledger.filter(([, e]) => e.st !== 'none').length
    if (ledger.size !== size) return `state ${i}: ledger size ${ledger.size}, the spec holds ${size} keys`
    for (const [k, n] of s.applied) if ((applies.get(k) ?? 0) !== n) return `state ${i}: key ${k} applied ${applies.get(k) ?? 0} times, the spec says ${n}`
    if (budget.tokens !== s.tokens) return `state ${i}: ${budget.tokens} tokens, the spec says ${s.tokens}`
  }
  return null
}

export const readTrace = (path: string): Json[] => {
  const v: unknown = JSON.parse(readFileSync(path, 'utf8'))
  if (!isRecord(v) || !Array.isArray(v['states'])) throw new TypeError(`${path}: not an ITF trace`)
  return v['states'] as Json[]
}

async function main(argv: readonly string[]): Promise<number> {
  if (argv.length === 0) { process.stderr.write('usage: ledger-trace-replay.ts <trace.itf.json>...\n'); return 2 }
  let bad = 0
  for (const f of argv) {
    const d = await replayLedger(readTrace(f))
    process.stdout.write(`${d === null ? 'conforms' : 'DIVERGES'} ${f}${d === null ? '' : `: ${d}`}\n`)
    if (d !== null) bad += 1
  }
  return bad === 0 ? 0 : 1
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) process.exitCode = await main(process.argv.slice(2))
