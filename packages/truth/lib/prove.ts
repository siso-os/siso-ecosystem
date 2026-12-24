// The prover behind bin/siso-prove.ts, as a function. What it is asked, how it starts a program and where it speaks are arguments, so its
// rules are tested on told results.
import { parseArgs } from 'node:util';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { featureProven, parseFeatureMap, parseReceipt, RECEIPTS_DIR } from '../../contract/contract.api.ts';
import type { Feature, Receipt } from '../../contract/contract.api.ts';
import { inShard, isRecord, mapBounded, parseJson, parseShard, readJsonFile } from '../../contract/contract.api.ts';
import { inputsSha, walk } from './inputs.ts';
import { failTail, runCmd, tail } from './run.ts';
import { harnessVerdict, pinTap } from './harness.ts';
import { proveCosts } from './prove-cost.ts';

const MUTATE = fileURLToPath(new URL('../bin/siso-ach-mutate.ts', import.meta.url));
/** It was asked something it cannot do: exit 2. */
class Usage extends Error {}
const usage = (m: string): never => { throw new Usage(m); };

/** The parsed JSON at `file`, or null when it is missing or not JSON (a receipt that cannot be read proves nothing). */
function readOrNull(file: string): unknown {
  if (!existsSync(file)) return null;
  try { return readJsonFile(file); } catch (e) { return e instanceof SyntaxError ? null : usage(String(e)); }
}

/** Mutant ids killed, from siso-ach-mutate's --json output (its text may precede the object). */
function killedIds(out: string): string[] {
  try {
    const r = parseJson(out.slice(out.indexOf('{'), out.lastIndexOf('}') + 1));
    const k = typeof r === 'object' && r !== null && 'K' in r ? r.K : [];
    return Array.isArray(k) ? k.filter((x): x is string => typeof x === 'string') : [];
  } catch (e) { return e instanceof SyntaxError ? [] : usage(String(e)); }
}

/** Why each of `ids` lived, from the same --json ledger (status, reason, tail): "not killed" alone named nothing in CI. */
function whyAlive(out: string, ids: readonly string[]): string {
  try {
    const r = parseJson(out.slice(out.indexOf('{'), out.lastIndexOf('}') + 1));
    const rows = isRecord(r) && Array.isArray(r['mutants']) ? r['mutants'].filter(isRecord) : [];
    const line = (m: Record<string, unknown>): string => `${String(m['id'])} ${String(m['status'])}: ${String(m['reason'])}`;
    return rows.filter((m) => ids.includes(String(m['id'])))
      .map((m) => (typeof m['tail'] === 'string' && m['tail'] !== '' ? `${line(m)}\n${m['tail']}` : line(m))).join('\n');
  } catch (e) { return e instanceof SyntaxError ? '' : usage(String(e)); }
}

/** The verifier runs a planted mutant's killing test: the same command, or `node --test` over files the verifier's own
 *  `node --test` runs (dst.release-ledger plants one mutant per test family). Any other mutant never runs, so never dies. */
function runsTest(verifier: string, test: unknown): boolean {
  if (test === verifier) return true;
  if (typeof test !== 'string') return false;
  const files = (cmd: string): readonly string[] | null => {
    const m = /^node --test((?: [\w./-]+\.test\.ts)+)$/.exec(cmd.trim());
    return m?.[1] === undefined ? null : m[1].trim().split(' ');
  };
  const ran = files(verifier), killer = files(test);
  return ran !== null && killer !== null && killer.every((x) => ran.includes(x));
}

type Opts = {
  repo?: string; only?: string; check?: boolean; 'verify-live'?: boolean; jobs?: string; shard?: string;
};
/** How it starts a program, and where it speaks: `say` for its answer, `warn` for a wrong use. */
export interface ProveWays { readonly run?: typeof runCmd; readonly say: (line: string) => void; readonly warn: (line: string) => void }
/** Proves or checks the features `argv` names. 0 when each is proven, 1 when one is not. */
async function proveAll(argv: readonly string[], run: typeof runCmd, say: (line: string) => void): Promise<number> {
  let v: Opts = {};
  try {
    v = parseArgs({ args: [...argv], options: {
      repo: { type: 'string', default: '.' }, only: { type: 'string' }, check: { type: 'boolean' }, 'verify-live': { type: 'boolean' },
      jobs: { type: 'string', default: '1' }, shard: { type: 'string' },
    } }).values;
  } catch (e) { usage(String(e)); }
  if (v.check && v['verify-live']) usage('--check runs nothing, --verify-live runs every verifier: pick one');
  const jobs = Number(v.jobs ?? '1');
  if (!Number.isInteger(jobs) || jobs < 1 || jobs > 16) usage(`--jobs ${v.jobs ?? ''}: a whole number from 1 to 16`);
  const shard = v.shard === undefined ? null : parseShard(v.shard) ?? usage(`--shard ${v.shard}: i/n with 1 <= i <= n <= 64`);
  if (shard && v.only) usage('--only names one feature; --shard picks a share of them: pick one');
  const repo = resolve(v.repo ?? '.');
  const fm = parseFeatureMap(readOrNull(join(repo, 'feature-map.json')));
  if (!fm.ok) usage(fm.error);
  const listed = fm.ok ? fm.value.features.filter((f) => !v.only || f.id === v.only) : [];
  if (v.only && !listed.length) usage(`--only ${v.only}: no such feature`);
  // CI's shards balance on what each live proof is known to cost, not on position in the map.
  const cost = proveCosts(repo, listed.map((f) => f.id));
  const mutantFile = readOrNull(join(repo, 'mutants.json'));
  const sharded = shard ? inShard(listed, shard, (f) => cost(f.id)) : listed;
  const mutantRows: readonly unknown[] = isRecord(mutantFile) && Array.isArray(mutantFile['mutants']) ? mutantFile['mutants'] : [];
  const mutantTest = new Map<string, unknown>();
  for (const m of mutantRows) if (typeof m === 'object' && m !== null && 'id' in m && 'test' in m && typeof m.id === 'string') mutantTest.set(m.id, m.test);

  const receiptFile = (f: Feature): string => join(repo, RECEIPTS_DIR, `${f.id}.json`);
  /** The verdict line for `f` given its receipt and the tree's current inputs hash. */
  function verdict(f: Feature, receipt: Receipt | null, now: string): { readonly proven: boolean; readonly line: string } {
    const p = featureProven(f, receipt, now);
    return { proven: p.proven, line: `${p.proven ? 'PROVEN  ' : 'UNPROVEN'} ${f.id}: ${p.why}` };
  }
  /** The receipt on disk against the tree as it is now (one walk shared by every feature). */
  function checkOne(f: Feature, tree: ReturnType<typeof walk>): ReturnType<typeof verdict> {
    const r = parseReceipt(readOrNull(receiptFile(f)));
    return verdict(f, r.ok ? r.value : null, inputsSha(repo, f.paths, tree).sha256);
  }
  /** Run the verifier twice and its eligible planted mutants, and judge the receipt (written later, once every run is done). */
  async function proveOne(f: Feature): Promise<ReturnType<typeof verdict> & { readonly receipt: Receipt }> {
    const t0 = performance.now();
    const runs = [];
    let red = ''; // the first red run's failing test and message: a CI log that says only "not a clean GREEN" names nothing
    for (let i = 0; i < 2; i++) {
      const r = await run(pinTap(f.verifier), { cwd: repo, timeoutMs: 300_000 });
      const h = harnessVerdict(f.verifier, r.out);
      runs.push({ exit: r.status, harnessOk: h.ok, tests: h.counts?.tests ?? null });
      if (red === '' && !(r.status === 0 && h.ok)) red = `run ${i + 1}: exit ${String(r.status)}\n${failTail(r.out)}`;
    }
    const eligible = f.planted.filter((id) => runsTest(f.verifier, mutantTest.get(id)));
    let killed: string[] = [];
    if (eligible.length) {
      const cmd = `"${process.execPath}" "${MUTATE}" --repo . --invariants INVARIANTS.json --mutants mutants.json`;
      const r = await run(`${cmd} --only ${eligible.join(',')} --out - --json`, { cwd: repo, timeoutMs: 600_000 });
      killed = killedIds(r.out);
      const alive = eligible.filter((id) => !killed.includes(id));
      const exit = r.timedOut ? 'timeout (600 s)' : String(r.status);
      if (alive.length > 0 && red === '') red = whyAlive(r.out, alive) || `mutants: exit ${exit}\n${tail(r.out)}`;
    }
    // Hash after the runs: the receipt keys the tree the verifier actually saw last.
    const inputs = inputsSha(repo, f.paths);
    const receipt: Receipt = {
      schema: 'siso.feature-receipt/2', feature: f.id, verifier: f.verifier, runs, inputs, planted: { mutants: [...f.planted], killed },
      ms: Math.round(performance.now() - t0),
    };
    const judged = verdict(f, receipt, inputs.sha256);
    return { ...judged, receipt, line: judged.proven || red === '' ? judged.line : `${judged.line}\n${red.replace(/^/gm, '    ')}` };
  }

  const red = new Set<string>();
  if (v.check) {
    const tree = walk(repo);
    for (const f of sharded) {
      const c = checkOne(f, tree);
      if (!c.proven) red.add(f.id);
      say(c.line);
    }
  } else {
    const proved = await mapBounded(sharded, jobs, async (f) => {
      const p = await proveOne(f);
      if (!p.proven) red.add(f.id);
      say(p.line);
      return p.receipt;
    });
    // Every receipt lands after the last run: a receipt written mid-run changed the tree under a verifier still running
    // beside it (tools.kb's own check that the live repo is untouched went red at --jobs 2).
    mkdirSync(join(repo, RECEIPTS_DIR), { recursive: true });
    for (const r of proved) writeFileSync(join(repo, RECEIPTS_DIR, `${r.feature}.json`), `${JSON.stringify(r, null, 2)}\n`);
    if (v['verify-live']) {
      const tree = walk(repo);
      for (const f of sharded) {
        const c = checkOne(f, tree);
        if (c.proven || red.has(f.id)) continue;
        red.add(f.id);
        say(`${c.line} (re-checked after every run: another verifier changed its inputs)`);
      }
    }
  }
  return red.size ? 1 : 0;
}

/** siso-prove's exit code. */
export async function prove(argv: readonly string[], { run = runCmd, say, warn }: ProveWays): Promise<number> {
  try { return await proveAll(argv, run, say); } catch (e) {
    if (!(e instanceof Usage)) throw e;
    warn(`siso-prove: ${e.message}`);
    return 2;
  }
}
