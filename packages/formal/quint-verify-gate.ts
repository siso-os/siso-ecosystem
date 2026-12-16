// quint-verify-gate: a Quint invariant PROVED to a bounded depth (`quint verify`, Apalache's exhaustive symbolic search), or
// at every depth by induction (--inductive), or honestly labelled. `quint run` samples random traces: it is
// SIMULATION_ONLY and never reported as a proof.
//   node quint-verify-gate.ts <spec.qnt> --invariant=<name[,name]> | --temporal=<name> --max-steps=<n> [--main=<module>] [--require-proof]
//   node quint-verify-gate.ts <spec.qnt> --invariant=<name> --inductive=<indInv>,<indInit> [--main=<module>] --require-proof
// Verdicts: VERIFIED (verify printed "[ok] No violation found"), SIMULATION_ONLY (prover absent, proof not required),
// VIOLATED, MISSING_TOOL (quint, or with --require-proof Java / Apalache, absent), ERROR (bad input or unreadable output).
// The prover is probed first (java -version, the pinned Apalache under $QUINT_HOME), so Quint never starts a download.
// Exit: 0 VERIFIED or SIMULATION_ONLY, 1 VIOLATED, 2 MISSING_TOOL or ERROR.
import { spawnSync } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

export type QuintVerdict = 'VERIFIED' | 'SIMULATION_ONLY' | 'VIOLATED' | 'MISSING_TOOL' | 'ERROR'
export type QuintStrength = 'EXHAUSTIVE_BOUNDED' | 'SIMULATION_ONLY' | 'NO_PROOF'
export interface QuintVerifyOptions {
  readonly specPath: string; readonly invariant: string; readonly maxSteps: number
  /** A temporal property checked instead of `invariant`, by verify only. Quint asks y/N before Apalache's experimental
   *  temporal check and, on a closed stdin, exits 0 with no verdict (CI's step was green that way): the gate answers y. */
  readonly temporal?: string | undefined
  /** `<indInv>,<indInit>`: prove `invariant` in every reachable state, not only to maxSteps (inductiveArgs). Verify only. */
  readonly inductive?: string | undefined
  readonly requireProof?: boolean | undefined; readonly main?: string | undefined; readonly maxSamples?: number; readonly seed?: number
  readonly quintBin?: string; readonly javaBin?: string; readonly quintHome?: string; readonly timeoutMs?: number
}
export interface QuintResult {
  readonly verdict: QuintVerdict; readonly exit: 0 | 1 | 2; readonly mode: 'verify' | 'run' | 'none'
  readonly checked: number; readonly command: readonly string[]; readonly detail: string
}

/** The Apalache release this repo's Quint pins (passed explicitly, so the probed install is the one Quint uses). */
export const APALACHE_VERSION = '0.62.4'
const PINNED_QUINT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'node_modules', '.bin', 'quint')

const mainArg = (o: QuintVerifyOptions): string[] => (o.main ? [`--main=${o.main}`] : [])
const propArg = (o: QuintVerifyOptions): string => (o.temporal === undefined ? `--invariant=${o.invariant}` : `--temporal=${o.temporal}`)
export const verifyArgs = (o: QuintVerifyOptions): string[] =>
  ['verify', o.specPath, ...mainArg(o), propArg(o), `--max-steps=${o.maxSteps}`, `--apalache-version=${APALACHE_VERSION}`]
/** Induction in two verify runs: the initial state satisfies indInv; from every state indInit builds (any state indInv
 *  admits) the invariant holds and one step keeps indInv. Together: the invariant holds at every depth. */
export const inductiveArgs = (o: QuintVerifyOptions): string[][] => {
  const [ind = '', init = ''] = (o.inductive ?? '').split(','), v = `--apalache-version=${APALACHE_VERSION}`
  return [['verify', o.specPath, ...mainArg(o), `--invariant=${ind}`, '--max-steps=0', v],
    ['verify', o.specPath, ...mainArg(o), `--init=${init}`, `--invariant=${ind},${o.invariant}`, '--max-steps=1', v]]
}
export const simulateArgs = (o: QuintVerifyOptions): string[] => ['run', o.specPath, ...mainArg(o), `--invariant=${o.invariant}`,
  `--max-steps=${o.maxSteps}`, `--max-samples=${o.maxSamples ?? 200}`, `--seed=${o.seed ?? 1}`, '--n-threads=1']

/** What a Quint invocation can establish: only `verify` searches every state up to its bound. */
export function classifyQuintArgs(args: readonly string[]): QuintStrength {
  return args[0] === 'verify' ? 'EXHAUSTIVE_BOUNDED' : args[0] === 'run' || args[0] === 'test' ? 'SIMULATION_ONLY' : 'NO_PROOF'
}

/** Java runs and the pinned Apalache is unpacked: without both, `quint verify` would download or fail. */
function proverStatus(o: Pick<QuintVerifyOptions, 'javaBin' | 'quintHome'>): { ok: boolean; why: string } {
  const java = spawnSync(o.javaBin ?? 'java', ['-version'], { encoding: 'utf8', timeout: 30_000 })
  if (java.error || java.status !== 0) return { ok: false, why: `no runnable Java (${o.javaBin ?? 'java'} -version failed): Apalache cannot run` }
  const home = o.quintHome ?? process.env['QUINT_HOME'] ?? join(homedir(), '.quint')
  const mc = join(home, `apalache-dist-${APALACHE_VERSION}`, 'apalache', 'bin', 'apalache-mc')
  return existsSync(mc) ? { ok: true, why: mc } : { ok: false, why: `Apalache ${APALACHE_VERSION} is not installed at ${mc}` }
}

const result = (verdict: QuintVerdict, mode: QuintResult['mode'], checked: number, command: readonly string[], detail: string): QuintResult =>
  ({ verdict, exit: verdict === 'VIOLATED' ? 1 : verdict === 'VERIFIED' || verdict === 'SIMULATION_ONLY' ? 0 : 2, mode, checked, command, detail })

export function runQuintVerify(o: QuintVerifyOptions): QuintResult {
  if (!existsSync(o.specPath)) return result('ERROR', 'none', 0, [], `no spec at ${o.specPath}`)
  if (o.temporal === undefined ? !/^[A-Za-z_]\w*(?:,[A-Za-z_]\w*)*$/.test(o.invariant) : !/^[A-Za-z_]\w*$/.test(o.temporal)) {
    return result('ERROR', 'none', 0, [], `property "${o.temporal ?? o.invariant}" must be name${o.temporal === undefined ? '[,name]' : ''}`)
  }
  const ind = o.inductive
  if (ind !== undefined && (o.temporal !== undefined || !/^[A-Za-z_]\w*,[A-Za-z_]\w*$/.test(ind))) {
    return result('ERROR', 'none', 0, [], `inductive "${ind}" must be <indInv>,<indInit>, beside --invariant`)
  }
  if (ind === undefined && (!Number.isInteger(o.maxSteps) || o.maxSteps < 1 || o.maxSteps > 100)) {
    return result('ERROR', 'none', 0, [], `maxSteps ${o.maxSteps} must be 1..100`)
  }
  const quint = o.quintBin ?? process.env['QUINT'] ?? (existsSync(PINNED_QUINT) ? PINNED_QUINT : 'quint')
  const prover = proverStatus(o)
  if (!prover.ok && (o.requireProof || o.temporal !== undefined || ind !== undefined)) {
    return result('MISSING_TOOL', 'none', 0, [], `proof required but ${prover.why}; random simulation is not a proof`)
  }
  const env = o.quintHome === undefined ? process.env : { ...process.env, QUINT_HOME: o.quintHome }
  const input = o.temporal === undefined ? '' : 'y\n' // the temporal y/N prompt, answered; a closed stdin exits 0 unproven
  const mode = prover.ok ? 'verify' : 'run', runs = !prover.ok ? [simulateArgs(o)] : ind === undefined ? [verifyArgs(o)] : inductiveArgs(o)
  const invariants = o.temporal === undefined ? o.invariant.split(',').length : 1, prop = o.temporal ?? o.invariant
  let command: string[] = []
  for (const [i, args] of runs.entries()) { // every run must print the ok line: one that does not is no proof
    command = [quint, ...args]
    const r = spawnSync(quint, args, { encoding: 'utf8', env, timeout: o.timeoutMs ?? 600_000, maxBuffer: 64 << 20, input })
    const out = `${runs.length > 1 ? `inductive run ${i + 1} of ${runs.length}: ` : ''}${r.stdout ?? ''}${r.stderr ?? ''}`
    const notInstalled = typeof r.error === 'object' && 'code' in r.error && r.error.code === 'ENOENT'
    if (notInstalled) return result('MISSING_TOOL', mode, 0, command, `quint is MISSING (${quint}): npm ci`)
    if (r.status === 1 && /\[violation\]|Invariant violated/.test(out)) return result('VIOLATED', mode, invariants, command, out.slice(-800))
    if (r.status !== 0 || !/\[ok\] No violation found/.test(out)) {
      return result('ERROR', mode, 0, command, `quint exited ${r.status} without "[ok] No violation found": ${out.slice(-600)}`)
    }
  }
  const [indInv, indInit] = (ind ?? '').split(',')
  return prover.ok
    ? result('VERIFIED', mode, invariants, command, ind === undefined ? `${prop} holds in EVERY state reachable within ${o.maxSteps} steps (Apalache)`
      : `${prop} holds in EVERY reachable state, at any depth: ${indInv ?? ''} holds initially, implies it, and survives every step `
        + `from any state ${indInit ?? ''} builds (Apalache)`)
    : result('SIMULATION_ONLY', mode, o.maxSamples ?? 200, command, `${o.invariant} held on ${o.maxSamples ?? 200} random traces: NOT a proof (${prover.why})`)
}

export function main(argv: readonly string[], out: (s: string) => void = (s) => void process.stdout.write(s)): 0 | 1 | 2 {
  const flag = (k: string): string | undefined => argv.find((a) => a.startsWith(`--${k}=`))?.slice(k.length + 3)
  const specs = argv.filter((a) => !a.startsWith('--')), invariant = flag('invariant'), temporal = flag('temporal'), maxSteps = Number(flag('max-steps'))
  if (specs.length !== 1 || (invariant === undefined) === (temporal === undefined)) {
    out('usage: quint-verify-gate.ts <spec.qnt> --invariant=<name> | --temporal=<name> --max-steps=<n> | --inductive=<indInv>,<indInit>'
      + ' [--main=<module>] [--require-proof]\n')
    return 2
  }
  const requireProof = argv.includes('--require-proof'), inductive = flag('inductive')
  const r = runQuintVerify({ specPath: specs[0] ?? '', invariant: invariant ?? '', temporal, maxSteps, main: flag('main'), requireProof, inductive })
  out(`${r.verdict} (${r.mode}, ${r.checked} checked): ${r.detail}\n`)
  return r.exit
}
if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) process.exit(main(process.argv.slice(2)))
