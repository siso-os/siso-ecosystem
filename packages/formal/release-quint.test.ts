// The Quint side of the release gate: the spec typechecks and holds along random simulation, its witness traces reach
// every milestone and replay on the code, planted code faults diverge on the traces, and planted spec faults make Quint
// itself report the invariant. Split from release-gate.test.ts because it is the slow half (a JVM-free Quint simulator
// run per trace); the pure gate tests stay fast for the mutants that guard them.
import assert from 'node:assert/strict'
import { readdirSync, readFileSync, rmSync, writeFileSync, mkdtempSync } from 'node:fs'
import { availableParallelism, tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, test } from 'node:test'
import { mapBounded } from '../contract/contract.api.ts'
import { findQuint, makeTmp, must, TMP_PREFIX } from '../../test-support/harness.ts'
import { faultyGate, quintAsync, regen, replay, SPEC, WITNESSES, type Json } from './release-trace-replay.ts'
import { FAULTS, KINDS, step } from '../deploy/release-gate.ts'

const quintBin = findQuint()
const traceDir = mkdtempSync(join(tmpdir(), `${TMP_PREFIX}quint-traces-`))
after(() => rmSync(traceDir, { recursive: true, force: true }))
// Started at load: Quint searches in child processes while the tests below run concurrently.
const generated = regen(quintBin, traceDir)
const traces = async (): Promise<{ gen: Awaited<ReturnType<typeof regen>>; all: Array<{ f: string; t: { states: Json[] } }> }> => {
  const gen = await generated
  return { gen, all: readdirSync(traceDir).filter((f) => f.endsWith('.itf.json')).toSorted().map((f) => ({ f, t: JSON.parse(readFileSync(join(traceDir, f), 'utf8')) as { states: Json[] } })) }
}

describe('release-quint', { concurrency: true }, () => {
  test('Quint: live-promotion.qnt typechecks and `inv` (7 v1 + 2 kill-switch + 3 preflight invariants + releaseCanEnd) holds along random simulation', async () => {
    const [tc, ...sims] = await Promise.all([
      quintAsync(quintBin, ['typecheck', SPEC]),
      quintAsync(quintBin, ['run', SPEC, '--main=live_promotion', '--seed=23', '--invariant=inv', '--max-samples=600', '--max-steps=50', '--n-threads=1']),
      quintAsync(quintBin, [
        'run', SPEC, '--main=live_promotion', '--seed=5',
        '--invariants', 'inv_killswitch_3level_never_blocks_rollback', 'inv_killswitch_3level_blocks_forward',
        '--max-samples=300', '--max-steps=50', '--n-threads=1',
      ]),
    ])
    assert.equal(tc?.status, 0, tc?.out)
    for (const r of sims) { assert.equal(r.status, 0, r.out.slice(-400)); assert.doesNotMatch(r.out, /violated/i) }
  })

  test('Quint witnesses at their pinned seeds reach every milestone (rollback under each level alone, abort under the switch, other targets not bitten) and every trace replays on the code', async () => {
    const { gen: g, all } = await traces()
    assert.deepEqual(g.unreached, [], `unreached witnesses: ${g.unreached.join(', ')}`)
    assert.equal(g.random.status, 0, `inv must hold on random traces: ${g.random.out.slice(-400)}`)
    assert.equal(all.length, WITNESSES.length + 3)
    let steps = 0
    const seen = new Set<string>()
    for (const { f, t } of all) {
      const r = replay(t)
      assert.ok(r.ok, `${f}: ${JSON.stringify(r.mismatch)}`)
      steps += r.steps; for (const k of r.kinds) seen.add(k)
    }
    for (const k of KINDS) assert.ok(seen.has(k), `the traces never take ${k}`)
    console.log(`# formal replay: ${all.length} traces, ${steps} state-for-state steps, ${seen.size}/${KINDS.length} event kinds`)
  })

  test('planted code faults: every one diverges from the spec on the traces (RED) and the real gate does not', async () => {
    const { all } = await traces()
    assert.ok(all.every(({ t }) => replay(t, step).ok))
    for (const f of FAULTS) {
      const hits = all.map(({ f: name, t }) => ({ name, r: replay(t, faultyGate(f)) })).filter((x) => !x.r.ok)
      assert.ok(hits.length > 0, `fault ${f} slipped past every trace`)
      console.log(`# fault ${f.padEnd(24)} caught by ${String(hits.length).padStart(2)}/${all.length} traces: ${must(must(hits[0]).r.mismatch).reason.slice(0, 80)}`)
    }
  })

  test('planted SPEC faults: Quint itself reports the kill-switch and preflight invariants violated (exit 1)', async (t) => {
    const dir = makeTmp(t, 'quint-spec-faults')
    const qnt = readFileSync(SPEC, 'utf8')
    const plant = (name: string, from: string, to: string): string => {
      assert.ok(qnt.includes(from), `${name}: anchor missing`)
      const p = join(dir, `${name}.qnt`); writeFileSync(p, qnt.replace(from, to)); return p
    }
    // [name, anchor, replacement, invariant Quint must report, the step action searched with, a seed that finds it early]
    const faults: Array<[string, string, string, string, string, number]> = [
      ['rollback-reads-switch', 'else if (k == "rollback") not(s.swapping)', 'else if (k == "rollback") not(killed(s)) and not(s.swapping)', 'inv_killswitch_3level_never_blocks_rollback', 'stepCore', 29],
      ['abort-reads-switch', 'else if (k == "abortSwap") s.swapping', 'else if (k == "abortSwap") s.swapping and not(s.killSwitch.global)', 'inv_killswitch_3level_never_blocks_rollback', 'stepCore', 11],
      ['migrate-ignores-brand', 'else if (k == "migrate") not(killed(s))', 'else if (k == "migrate") not(s.killSwitch.global or s.killSwitch.backends.contains(s.target.backend))', 'inv_killswitch_3level_blocks_forward', 'stepCore', 11],
      ['confirm-ignores-switch', 'else if (k == "confirm") not(killed(s)) and ', 'else if (k == "confirm") ', 'inv_killswitch_3level_blocks_forward', 'stepCore', 27],
      ['swap-ignores-fence', 'quiet(s) and fenceOk(s) and not(s.watching)', 'quiet(s) and not(s.watching)', 'generationFence', 'stepReplay', 11],
      ['swap-ignores-drift', 'and driftOk(s) and parityOk(s)', 'and parityOk(s)', 'driftCap', 'stepCommit', 11],
      ['swap-ignores-flags', 'and driftOk(s) and parityOk(s)', 'and driftOk(s)', 'flagParity', 'stepFlag', 28],
    ]
    const runs = await mapBounded(faults, availableParallelism(), async ([name, from, to, inv, stepAction, seed]) => {
      const p = plant(name, from, to)
      // quint run parses + typechecks before simulating: an exit-1 with `Invariant violated` proves the mutant typechecked.
      const r = await quintAsync(quintBin, [
        'run', p, '--main=live_promotion', `--seed=${seed}`, `--step=${stepAction}`, `--invariant=${inv}`,
        '--max-samples=20000', '--max-steps=60', '--n-threads=1',
      ])
      return { name, inv, r }
    })
    for (const { name, inv, r } of runs) {
      assert.equal(r.status, 1, `${name}: quint must find a violation of ${inv}\n${r.out.slice(-300)}`)
      assert.match(r.out, /Invariant violated/)
    }
  })
})
