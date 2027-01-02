#!/usr/bin/env node
// siso-curator-gate: ACCEPT(b -> h, item) <=> I ∧ S ∧ G ∧ M ∧ Δ⁺ ∧ C (FABLE-2 §3.2). Exact comparisons of sets,
// counts and hashes: no thresholds, no timings, no judge, no LLM, no person. Numbers reported by a proposer are ignored.
//   siso-curator-gate.ts --base DIR --head DIR --item item.json [--json]
// item.json (siso.next-work/1 queue item): { id, action, paths: [globs], moves: K|E|V|R|L, target? (mutant id for K), merge: auto-Z|serial-Δ|curate }
// Gate config, protected paths, INVARIANTS.json and mutants.json are read from the BASE tree (.siso/gate.json), never h:
//   { protected, check (a TAP-printing test command), testGlob, invariants, mutants, metrics?, registries?, soloK=59, slowK=5 }
// I  diff(b,h) ∩ protected = ∅                    S  diff ⊆ item.paths, non-empty, one action
// G  check(b) green (else VOID), check(h) green 3 times, every new/touched test green k times alone (59 if < 1 s, else 5)
// M  E(h) ⊇ E(b) (a delete-dead item may drop tests only while K holds); K(h) ⊇ K(b); R(h) ⊇ R(b); V(h) ≤ V(b) per metric
// Δ⁺ item.moves strictly moves (K: target ∈ K(h) \ K(b))   C  auto-Z ⇒ D(h) = D(b); assertion calls per old test file never drop
// I and S fail fast before anything runs. Exit 0 ACCEPT, 1 REJECT or VOID, 2 usage.
// Speed, same verdicts (v1.1.0): a solo trial is one node process (test isolation none: the file runs inside its own
// runner, still alone, instead of a runner plus a child); every gate() in a process draws trials from one shared pool of
// availableParallelism() slots, so concurrent gates queue instead of oversubscribing the cores; the touched tests' trials
// share that pool; measure(b) overlaps G (b is never written: its mutants run in a copy). k is never reduced: a first
// trial that reads slow is timed once more with the pool to itself and the faster decides (load from other trials is not
// the test's cost), both count as trials, every one of the k runs, and G reports the k it used, not the configured one.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { mapBounded, parseJson, textOf } from '../../../contract/contract.api.ts';
import { harnessVerdict, runCmd } from '../../../truth/index.ts';
import type { RunResult } from '../../../truth/index.ts';
import { compare, dirTree } from './siso-shipped-hash.ts';
import { arr, isObj, matchesAny, readJson, sha256, walk } from '../lib/util.ts';
import type { Json } from '../lib/util.ts';

export type Item = { id: string; action: string; paths: string[]; moves: string; target?: string; merge: string };
type Cond = { ok: boolean; why: string };
export type State = { E: string[]; K: string[]; R: string[]; V: Record<string, number> };
export type Verdict = { schema: 'siso.curator-gate/1'; verdict: 'ACCEPT' | 'REJECT' | 'VOID'; item: string; config: Json; diff: string[];
  conditions: Record<string, Cond>; state?: { b: State; h: State } };

const MUTATE = fileURLToPath(new URL('../../../truth/bin/siso-ach-mutate.ts', import.meta.url));
const pass = (why = 'ok'): Cond => ({ ok: true, why });
const fail = (why: string): Cond => ({ ok: false, why });
const minus = (a: readonly string[], b: readonly string[]): string[] => a.filter((x) => !b.includes(x));

/** M, pure: what the head lost against the base. eh = tests green on every head check; a delete-dead item may drop E. */
export function monotoneLosses(sb: State, sh: State, eh: ReadonlySet<string>, action: string): string[] {
  const lostE = sb.E.filter((x) => !eh.has(x)), lostK = minus(sb.K, sh.K), lostR = minus(sb.R, sh.R);
  const upV = Object.keys({ ...sb.V, ...sh.V }).filter((k) => (sh.V[k] ?? 0) > (sb.V[k] ?? 0));
  const m: string[] = [];
  if (lostE.length && action !== 'delete-dead') m.push(`E lost ${lostE.join(', ')}`);
  if (lostK.length) m.push(`K lost ${lostK.join(', ')}`);
  if (lostR.length) m.push(`R lost ${lostR.join(', ')}`);
  if (upV.length) m.push(`V up ${upV.map((k) => `${k} ${sb.V[k] ?? 0}->${sh.V[k] ?? 0}`).join(', ')}`);
  return m;
}
/** How the gate starts a program. A test hands it one that answers with text instead. */
export type Run = (cmd: string, opts: { readonly cwd: string; readonly timeoutMs?: number }) => Promise<RunResult>;
const green = (cmd: string, r: RunResult): boolean => r.status === 0 && !r.timedOut && harnessVerdict(cmd, r.out).ok;

/** Executed-and-passed test ids from TAP: a skip or todo is not a pass. */
export function passedIds(tap: string): string[] {
  const ids = new Set<string>();
  for (const m of tap.matchAll(/^(\s*)ok \d+ - (.*)$/gm)) if (!/#\s*(SKIP|TODO)\b/i.test(m[2] ?? '')) ids.add(`${(m[1] ?? '').length}:${m[2] ?? ''}`);
  return [...ids].toSorted();
}

/** Trial slots shared by every gate() in this process, first come first served: a waiter that needs the whole pool
 *  holds back later ones until it gets it, and a slot is handed on at release, never re-raced. */
export const TRIAL_SLOTS = availableParallelism();
let free = TRIAL_SLOTS;
const waiting: { need: number; go: () => void }[] = [];
function grant(): void {
  for (let w = waiting[0]; w !== undefined && w.need <= free; w = waiting[0]) {
    waiting.shift();
    free -= w.need;
    w.go();
  }
}
export async function inSlot<T>(job: () => Promise<T>, slots = 1): Promise<T> {
  const need = Math.min(Math.max(1, slots), TRIAL_SLOTS);
  if (!waiting.length && need <= free) free -= need;
  else await new Promise<void>((go) => { waiting.push({ need, go }); });
  try {
    return await job();
  } finally {
    free += need;
    grant();
  }
}

let isolationFlag: string | null = null;
/** Node 22 spells it --experimental-test-isolation; later majors accept --test-isolation. */
function isolationNone(): string {
  if (isolationFlag === null) {
    const modern = Number(process.versions.node.split('.')[0]) > 22 && spawnSync(process.execPath, ['--test-isolation=none', '-e', '0']).status === 0;
    isolationFlag = `${modern ? '--test-isolation' : '--experimental-test-isolation'}=none`;
  }
  return isolationFlag;
}
/** The solo command for one test file: one node process, TAP out, nothing else in it. */
export const soloCmd = (file: string): string => `"${process.execPath}" --test ${isolationNone()} --test-reporter=tap "${file}"`;

/** k for one touched test: soloK (59) when a solo trial finished under 1 s, else slowK (5). */
export const kFor = (durationsMs: readonly number[], soloK: number, slowK: number): number => (Math.min(...durationsMs) < 1000 ? soloK : slowK);

type Solo = { fails: string[]; ks: number[] };
/** Every touched test green k times alone. Each test's first trial decides k (re-timed once with the whole pool when it
 *  reads slow); the remaining trials of every touched test then share the pool. */
async function solo(touched: readonly string[], head: string, soloK: number, slowK: number, start: Run): Promise<Solo> {
  const run = (t: string, slots = 1): Promise<RunResult> => inSlot(() => start(soloCmd(t), { cwd: head }), slots);
  const firsts: { t: string; early: RunResult[]; k: number }[] = [];
  for (const t of touched) {
    const early = [await run(t)];
    if ((early[0]?.durationMs ?? 0) >= 1000) early.push(await run(t, TRIAL_SLOTS));
    firsts.push({ t, early, k: kFor(early.map((r) => r.durationMs), soloK, slowK) });
  }
  const trials = firsts.flatMap(({ t, early, k }) => Array.from({ length: Math.max(0, k - early.length) }, () => t));
  const rest = await mapBounded(trials, TRIAL_SLOTS, async (t) => ({ t, r: await run(t) }));
  const fails = firsts.flatMap(({ t, early }) => {
    const all = [...early, ...rest.filter((x) => x.t === t).map((x) => x.r)];
    const bad = all.filter((r) => !green(soloCmd(t), r)).length;
    return bad ? [`${t} red ${bad}/${all.length} solo`] : [];
  });
  return { fails, ks: firsts.map((f) => Math.max(f.k, f.early.length)) };
}
const asserts = (src: string): number => (src.match(/\bassert(?:\.\w+)?\s*\(/g) ?? []).length;

async function measure(dir: string, base: string, cfg: Json, check: RunResult, run: Run): Promise<State> {
  const K: string[] = [];
  const inv = join(base, textOf(cfg['invariants'], 'INVARIANTS.json')), mut = join(base, textOf(cfg['mutants'], 'mutants.json'));
  if (existsSync(inv) && existsSync(mut)) {
    const r = await run(`"${process.execPath}" "${MUTATE}" --repo . --invariants "${inv}" --mutants "${mut}" --out - --json`, { cwd: dir, timeoutMs: 600_000 });
    try { K.push(...arr((parseJson(r.out.slice(r.out.indexOf('{'), r.out.lastIndexOf('}') + 1)) as Json)['K']).map(String)); }
    catch { throw new Error(`mutant run unreadable in ${dir}: ${r.out.slice(0, 400)}`); }
  }
  const R = arr(cfg['registries']).filter(isObj).flatMap((g) => arr((readJson(join(dir, String(g['file']))) as Json | undefined)?.[String(g['key'])])
    .filter(isObj).map((row) => `${String(g['file'])}#${String(row['id'])}`));
  let V: Record<string, number> = {};
  if (typeof cfg['metrics'] === 'string') {
    const m = await run(cfg['metrics'], { cwd: dir });
    const parsed = parseJson(m.out);
    V = isObj(parsed) ? Object.fromEntries(Object.entries(parsed).map(([k, v]) => [k, Number(v)])) : {};
  }
  return { E: passedIds(check.out), K: K.toSorted(), R: R.toSorted(), V };
}

export async function gate(base: string, head: string, item: Item, run: Run = runCmd): Promise<Verdict> {
  const cfg = readJson(join(base, '.siso/gate.json'));
  if (!isObj(cfg) || typeof cfg['check'] !== 'string') throw new Error('base .siso/gate.json missing or has no check command');
  const check = cfg['check'];
  const soloK = Number(cfg['soloK'] ?? 59), slowK = Number(cfg['slowK'] ?? 5);
  const files = (d: string): Map<string, string> => new Map(walk(d).map((p) => [p, sha256(readFileSync(join(d, p)))]));
  const bf = files(base), hf = files(head);
  const diff = [...new Set([...bf.keys(), ...hf.keys()])].filter((p) => bf.get(p) !== hf.get(p)).toSorted();
  const out: Verdict = { schema: 'siso.curator-gate/1', verdict: 'REJECT', item: item.id, config: { from: 'base', soloK, slowK }, diff, conditions: {} };
  const c = out.conditions;
  const prot = diff.filter((p) => matchesAny(p, arr(cfg['protected']).map(String)));
  c['I'] = prot.length ? fail(`touches protected ${prot.join(', ')}`) : pass();
  const outside = diff.filter((p) => !matchesAny(p, item.paths));
  c['S'] = !diff.length ? fail('empty diff') : outside.length ? fail(`outside item.paths: ${outside.join(', ')}`) :
    typeof item.action !== 'string' ? fail('no action') : pass();
  if (!c['I'].ok || !c['S'].ok) return out;

  // G: base green (else the item is void), head green three times, touched tests green k times alone.
  const cb = await run(check, { cwd: base });
  if (!green(check, cb)) { c['G'] = fail(`check(b) is red: the item is void (R0): ${harnessVerdict(check, cb.out).reason}`); out.verdict = 'VOID'; return out; }
  const touched = diff.filter((p) => hf.has(p) && matchesAny(p, [textOf(cfg['testGlob'], '**/*.test.ts')]));
  const onHead = async (): Promise<{ ch: RunResult[] } & Solo> => {
    const ch: RunResult[] = [];
    for (let i = 0; i < 3; i++) ch.push(await run(check, { cwd: head }));
    return { ch, ...(await solo(touched, head, soloK, slowK, run)) };
  };
  // M runs on b while G runs on h: b is only read (its mutants run in a temp copy), so the two cannot meet.
  const [sb, g] = await Promise.all([measure(base, base, cfg, cb, run), onHead()]);
  const { ch, fails: soloFails, ks } = g;
  const headRed = ch.findIndex((r) => !green(check, r));
  c['G'] = headRed >= 0 ? fail(`check(h) red on run ${headRed + 1}/3: ${harnessVerdict(check, ch[headRed]?.out ?? '').reason}`) :
    soloFails.length ? fail(soloFails.join('; ')) : pass(`PASS^3; ${touched.length} touched test(s) solo x${[...new Set(ks)].join('/') || soloK}`);

  // M: the gate measures both trees itself, with registries from b. h is measured after G: G's trials may write h.
  const sh = await measure(head, base, cfg, ch[0] ?? cb, run);
  out.state = { b: sb, h: sh };
  const eh = new Set(ch.map((r) => passedIds(r.out)).reduce((a, b) => a.filter((x) => b.includes(x))));
  const m = monotoneLosses(sb, sh, eh, item.action);
  c['M'] = m.length ? fail(m.join('; ')) : pass();

  // Δ⁺: the declared coordinate strictly moves.
  const gainK = minus(sh.K, sb.K), gainE = [...eh].filter((x) => !sb.E.includes(x));
  const code = (f: Map<string, string>, d: string): number => [...f.keys()].filter((p) => /\.[cm]?[jt]s$/.test(p))
    .reduce((n, p) => n + readFileSync(join(d, p), 'utf8').split('\n').length, 0);
  const moved: Record<string, () => boolean> = {
    K: () => (item.target ? gainK.includes(item.target) : gainK.length > 0), E: () => gainE.length > 0, R: () => minus(sh.R, sb.R).length > 0,
    V: () => Object.keys(sb.V).some((k) => (sh.V[k] ?? 0) < (sb.V[k] ?? 0)), L: () => code(hf, head) < code(bf, base),
  };
  c['Δ⁺'] = moved[item.moves]?.() ? pass(`${item.moves} moved${item.moves === 'K' ? `: +${gainK.join(', ')}` : ''}`)
    : fail(`declared coordinate ${item.moves} did not move${item.target ? ` (target ${item.target})` : ''}`);

  // C: anti-Goodhart controls.
  const ctl: string[] = [];
  if (item.merge === 'auto-Z') { const z = compare(dirTree(base), dirTree(head));
    if (z.class !== 'Z') ctl.push(`auto-Z but D moved: ${z.changedRuntimeFiles.join(', ')}`); }
  for (const p of touched.filter((t) => bf.has(t))) {
    const [a, b] = [asserts(readFileSync(join(base, p), 'utf8')), asserts(readFileSync(join(head, p), 'utf8'))];
    if (b < a) ctl.push(`${p}: assertion calls ${a} -> ${b}`);
  }
  c['C'] = ctl.length ? fail(ctl.join('; ')) : pass();
  out.verdict = Object.values(c).every((x) => x.ok) ? 'ACCEPT' : 'REJECT';
  return out;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const usage = (m: string): never => { console.error(`siso-curator-gate: ${m}\nusage: siso-curator-gate.ts --base DIR --head DIR --item item.json [--json]`);
    process.exit(2); };
  let v: { base?: string; head?: string; item?: string; json?: boolean } = {};
  try { v = parseArgs({ options: { base: { type: 'string' }, head: { type: 'string' }, item: { type: 'string' }, json: { type: 'boolean' } } }).values; }
  catch (e) { usage(String(e)); }
  if (!v.base || !v.head || !v.item || !existsSync(v.base) || !existsSync(v.head)) usage('--base, --head (existing dirs) and --item required');
  const item = readJson(String(v.item));
  if (!isObj(item) || typeof item['id'] !== 'string' || !Array.isArray(item['paths']) || typeof item['moves'] !== 'string')
    usage('item needs id, action, paths[], moves, merge');
  try {
    const r = await gate(String(v.base), String(v.head), item as Item);
    console.log(v.json ? JSON.stringify(r, null, 2)
      : `${r.verdict} ${r.item}\n${Object.entries(r.conditions).map(([k, x]) => `  ${x.ok ? 'ok ' : 'NO '} ${k}: ${x.why}`).join('\n')}`);
    process.exit(r.verdict === 'ACCEPT' ? 0 : 1);
  } catch (e) { usage(String(e instanceof Error ? e.message : e)); }
}
