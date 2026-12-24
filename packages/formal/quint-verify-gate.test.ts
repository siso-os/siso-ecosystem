// quint-verify-gate: command construction, fail-closed missing tools (exit 2), honest SIMULATION_ONLY on REAL Quint runs
// of this repo's specs, a planted invariant VIOLATED by real Quint, and the VERIFIED path driven by FAKE prover binaries
// (labelled as such: this host may have no Java, so a real Apalache proof is not claimed here).
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { fakeBin, makeTmp, put, ROOT } from '../../test-support/harness.ts'
import {
  APALACHE_VERSION, classifyQuintArgs, inductiveArgs, main, runQuintVerify, simulateArgs, verifyArgs, type QuintVerifyOptions,
} from './quint-verify-gate.ts'

const LEDGER = join(ROOT, 'packages/formal/idempotency-ledger.qnt')
const COUNTER = ['module counter {', '  var x: int', "  action init = x' = 0", "  action step = any { x' = x + 1, x' = x }",
  '  val safe = x >= 0', '  val planted = x < 3', '}', ''].join('\n')
const noJava = (dir: string): string => join(dir, 'no-java')

describe('quint-verify-gate', { concurrency: true }, () => {
  test('command construction: verify is the bounded exhaustive check, run is random simulation', () => {
    const o: QuintVerifyOptions = { specPath: 's.qnt', invariant: 'inv', maxSteps: 7, main: 'm', maxSamples: 30, seed: 4 }
    assert.deepEqual(verifyArgs(o), ['verify', 's.qnt', '--main=m', '--invariant=inv', '--max-steps=7', `--apalache-version=${APALACHE_VERSION}`])
    assert.deepEqual(simulateArgs(o), ['run', 's.qnt', '--main=m', '--invariant=inv', '--max-steps=7', '--max-samples=30', '--seed=4', '--n-threads=1'])
    assert.equal(classifyQuintArgs(verifyArgs(o)), 'EXHAUSTIVE_BOUNDED')
    assert.equal(classifyQuintArgs(simulateArgs(o)), 'SIMULATION_ONLY')
    assert.equal(classifyQuintArgs(['typecheck', 's.qnt']), 'NO_PROOF')
  })

  test('honest audit: nothing in packages/formal calls Quint beside the gate, so no other result can pass for a proof', () => {
    const dir = join(ROOT, 'packages/formal')
    const callsIn = (f: string): string[] =>
      [...readFileSync(join(dir, f), 'utf8').matchAll(/\[\s*'(run|verify|test|typecheck)'/g)].map((m) => `${f}:${m[1]}`)
    assert.ok(callsIn('quint-verify-gate.ts').includes('quint-verify-gate.ts:run'), 'the search finds a call')
    const others = readdirSync(dir).filter((f) => f.endsWith('.ts') && !f.startsWith('quint-verify-gate'))
    assert.deepEqual(others.flatMap(callsIn), [], 'only the gate calls Quint: a new call goes through it, or is named here and says what it is')
  })

  test('REAL quint, prover absent: the ledger spec and a clean invariant are SIMULATION_ONLY (0), never VERIFIED', (t) => {
    const dir = makeTmp(t, 'quint-sim')
    put(dir, { 'counter.qnt': COUNTER })
    const ledger = runQuintVerify({ specPath: LEDGER, main: 'idempotency_ledger', invariant: 'inv', maxSteps: 10, maxSamples: 100, javaBin: noJava(dir) })
    assert.equal(ledger.verdict, 'SIMULATION_ONLY', ledger.detail)
    assert.deepEqual([ledger.exit, ledger.mode, ledger.checked], [0, 'run', 100])
    assert.match(ledger.detail, /NOT a proof/)
    assert.equal(classifyQuintArgs(ledger.command.slice(1)), 'SIMULATION_ONLY')
    const clean = runQuintVerify({ specPath: join(dir, 'counter.qnt'), invariant: 'safe', maxSteps: 8, maxSamples: 50, javaBin: noJava(dir) })
    assert.deepEqual([clean.verdict, clean.exit], ['SIMULATION_ONLY', 0])
  })

  test('PLANTED: REAL quint finds a violated invariant (VIOLATED, 1)', (t) => {
    const dir = makeTmp(t, 'quint-violated')
    put(dir, { 'counter.qnt': COUNTER })
    const r = runQuintVerify({ specPath: join(dir, 'counter.qnt'), invariant: 'planted', maxSteps: 8, maxSamples: 50, javaBin: noJava(dir) })
    assert.deepEqual([r.verdict, r.exit], ['VIOLATED', 1], r.detail)
  })

  test('fail closed (2): proof required without Java/Apalache, quint missing, bad input; nothing runs', (t) => {
    const dir = makeTmp(t, 'quint-missing')
    const base = { specPath: LEDGER, main: 'idempotency_ledger', invariant: 'inv', maxSteps: 5 }
    const noProof = runQuintVerify({ ...base, requireProof: true, javaBin: noJava(dir) })
    assert.deepEqual([noProof.verdict, noProof.exit, noProof.mode, noProof.command], ['MISSING_TOOL', 2, 'none', []])
    assert.match(noProof.detail, /random simulation is not a proof/)
    const java = fakeBin(join(dir, 'bin'), 'java', 'exit 0')
    const noApalache = runQuintVerify({ ...base, requireProof: true, javaBin: java, quintHome: join(dir, 'empty-home') })
    assert.deepEqual([noApalache.verdict, noApalache.exit], ['MISSING_TOOL', 2])
    assert.match(noApalache.detail, new RegExp(`Apalache ${APALACHE_VERSION.replaceAll('.', '\\.')} is not installed`))
    fakeBin(join(dir, 'home', `apalache-dist-${APALACHE_VERSION}`, 'apalache', 'bin'), 'apalache-mc', 'exit 0')
    for (const requireProof of [false, true]) { // simulation, then (fake prover present) verify: no quint fails both closed
      const javaBin = requireProof ? java : noJava(dir)
      const r = runQuintVerify({ ...base, requireProof, javaBin, quintHome: join(dir, 'home'), quintBin: join(dir, 'no-quint') })
      assert.deepEqual([r.verdict, r.exit, r.mode], ['MISSING_TOOL', 2, requireProof ? 'verify' : 'run'])
      assert.match(r.detail, /quint is MISSING/)
    }
    for (const bad of [{ specPath: join(dir, 'nope.qnt') }, { invariant: 'inv; rm -rf /' }, { maxSteps: 0 }, { maxSteps: 101 }]) {
      assert.deepEqual([runQuintVerify({ ...base, javaBin: noJava(dir), ...bad }).verdict], ['ERROR'], JSON.stringify(bad))
    }
    assert.equal(main([LEDGER], () => {}), 2)
  })

  test('FAKE prover (fake java + fake Apalache + fake quint): only "[ok] No violation found" from verify is VERIFIED', (t) => {
    const dir = makeTmp(t, 'quint-fake-prover'), home = join(dir, 'home')
    const java = fakeBin(join(dir, 'bin'), 'java', 'exit 0')
    fakeBin(join(home, `apalache-dist-${APALACHE_VERSION}`, 'apalache', 'bin'), 'apalache-mc', 'exit 0')
    const argsFile = join(dir, 'args.txt')
    const quint = (body: string): string => fakeBin(join(dir, 'bin'), `quint-${body.length}`, `printf '%s\\n' "$@" > '${argsFile}'\n${body}`)
    const o = { specPath: LEDGER, main: 'idempotency_ledger', invariant: 'inv', maxSteps: 6, requireProof: true, javaBin: java, quintHome: home }
    const ok = runQuintVerify({ ...o, quintBin: quint("echo '[ok] No violation found (12ms).'") })
    assert.deepEqual([ok.verdict, ok.exit, ok.mode], ['VERIFIED', 0, 'verify'])
    assert.deepEqual(readFileSync(argsFile, 'utf8').trim().split('\n'), verifyArgs(o))
    const bad = runQuintVerify({ ...o, quintBin: quint("echo '[violation] Found an issue'; exit 1") })
    assert.deepEqual([bad.verdict, bad.exit], ['VIOLATED', 1])
    const silent = runQuintVerify({ ...o, quintBin: quint('exit 0') })
    assert.deepEqual([silent.verdict, silent.exit], ['ERROR', 2], 'exit 0 without the ok line is never a proof')
  })

  test('FAKE prover, temporal: the y/N prompt is answered; a prompt left hanging, or a fairness refusal, is never a proof', (t) => {
    const dir = makeTmp(t, 'quint-fake-temporal'), home = join(dir, 'home')
    const java = fakeBin(join(dir, 'bin'), 'java', 'exit 0')
    fakeBin(join(home, `apalache-dist-${APALACHE_VERSION}`, 'apalache', 'bin'), 'apalache-mc', 'exit 0')
    const quint = (name: string, body: string): string => fakeBin(join(dir, 'bin'), name, body)
    const o = { specPath: LEDGER, invariant: '', temporal: 'releaseEnds', maxSteps: 12, requireProof: true, javaBin: java, quintHome: home }
    assert.equal(verifyArgs(o)[2], '--temporal=releaseEnds')
    const answered = runQuintVerify({ ...o, quintBin: quint('q-yes', `read a; [ "$a" = y ] && echo '[ok] No violation found (5ms).'; exit 0`) })
    assert.deepEqual([answered.verdict, answered.exit], ['VERIFIED', 0])
    const hanging = runQuintVerify({ ...o, quintBin: quint('q-prompt', "echo 'Do you want to proceed with Apalache anyway? (y/N)'; exit 0") })
    assert.deepEqual([hanging.verdict, hanging.exit], ['ERROR', 2], 'the v2.11.6 CI hole: exit 0 at the prompt')
    const fairness = runQuintVerify({ ...o, quintBin: quint('q-fair', "echo 'error: Handling fairness is not supported yet!'; exit 1") })
    assert.deepEqual([fairness.verdict, fairness.exit], ['ERROR', 2])
    const noProver = runQuintVerify({ ...o, requireProof: false, javaBin: noJava(dir), quintBin: quint('q-never', 'exit 9') })
    assert.deepEqual([noProver.verdict, noProver.exit], ['MISSING_TOOL', 2], 'a temporal property has no simulation fallback')
  })

  test('FAKE prover, inductive: indInv on the initial state, then inv and indInv from every indInit state; each run must be ok', (t) => {
    const dir = makeTmp(t, 'quint-fake-inductive'), home = join(dir, 'home'), log = join(dir, 'runs.txt')
    const java = fakeBin(join(dir, 'bin'), 'java', 'exit 0')
    fakeBin(join(home, `apalache-dist-${APALACHE_VERSION}`, 'apalache', 'bin'), 'apalache-mc', 'exit 0')
    const quint = (name: string, body: string): string => fakeBin(join(dir, 'bin'), name, `echo "$*" >> '${log}'\n${body}`)
    const OK = "echo '[ok] No violation found (9ms).'"
    const o = { specPath: LEDGER, main: 'idempotency_ledger', invariant: 'inv', maxSteps: Number.NaN, inductive: 'indInv,indInit',
      requireProof: true, javaBin: java, quintHome: home }
    assert.deepEqual(inductiveArgs(o).map((a) => a.slice(2)), [
      ['--main=idempotency_ledger', '--invariant=indInv', '--max-steps=0', `--apalache-version=${APALACHE_VERSION}`],
      ['--main=idempotency_ledger', '--init=indInit', '--invariant=indInv,inv', '--max-steps=1', `--apalache-version=${APALACHE_VERSION}`]])
    const ok = runQuintVerify({ ...o, quintBin: quint('q-ok', OK) })
    assert.deepEqual([ok.verdict, ok.exit, ok.mode, ok.checked], ['VERIFIED', 0, 'verify', 1], ok.detail)
    assert.match(ok.detail, /inv holds in EVERY reachable state, at any depth/)
    assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n'), inductiveArgs(o).map((a) => a.join(' ')), 'both runs, in order')
    // indInit built no state (Apalache: deadlock), or a step broke indInv: the second run is a violation, never a proof
    const step = runQuintVerify({ ...o, quintBin: quint('q-step', `case "$*" in *--init=*) echo '[violation] Found an issue'; exit 1;; esac\n${OK}`) })
    assert.deepEqual([step.verdict, step.exit], ['VIOLATED', 1])
    assert.match(step.detail, /inductive run 2 of 2/)
    const base = runQuintVerify({ ...o, quintBin: quint('q-base', `case "$*" in *--init=*) ${OK};; esac\nexit 0`) })
    assert.deepEqual([base.verdict, base.exit], ['ERROR', 2], 'the initial-state run exits 0 without the ok line: no proof')
    const noProver = runQuintVerify({ ...o, requireProof: false, javaBin: noJava(dir), quintBin: quint('q-none', 'exit 9') })
    assert.deepEqual([noProver.verdict, noProver.exit], ['MISSING_TOOL', 2], 'an induction has no simulation fallback')
    for (const inductive of ['indInv', 'indInv,indInit,x', 'indInv;rm,x']) assert.equal(runQuintVerify({ ...o, inductive }).verdict, 'ERROR', inductive)
    assert.equal(runQuintVerify({ ...o, temporal: 'releaseEnds' }).verdict, 'ERROR', 'induction proves an invariant, not a temporal property')
  })
})
