// The prover behind bin/siso-prove.ts, as a function. What it is asked, how it starts a program and where it speaks are arguments, so its
// rules are tested on told results.
import { parseArgs } from 'node:util';
import { existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { featureProven, parseFeatureMap, parseReceipt, RECEIPTS_DIR, runsTest } from '../../contract/contract.api.ts';
import type { Feature, Receipt } from '../../contract/contract.api.ts';
import { inShard, isRecord, mapBounded, parseJson, parseShard, readJsonFile } from '../../contract/contract.api.ts';
import { inputsSha, walk } from './inputs.ts';
import { failTail, runCmd, tail } from './run.ts';
import { harnessVerdict, pinTap, quoted } from './harness.ts';
import { treeSha } from './tree.ts';
import { proveCosts } from './prove-cost.ts';
import { classify, makeGraph } from '../../testloop/index.ts';
import { greensFile, unitsOf } from './greens.ts';
import type { CleanRun } from './greens.ts';
import { commandCosts } from './queue.ts';

const MUTATE = fileURLToPath(new URL('../bin/siso-ach-mutate.ts', import.meta.url));
/** It was asked something it cannot do: exit 2. */
class Usage extends Error {}
const usage = (m: string): never => { throw new Usage(m); };

/** The parsed JSON at `file`, or null when it is missing or not JSON (a receipt that cannot be read proves nothing). */
function readOrNull(file: string): unknown {
  if (!existsSync(file)) return null;
  try { return readJsonFile(file); } catch (e) { return e instanceof SyntaxError ? null : usage(String(e)); }
}

/** What one mutation run says: its rows by id, who was killed, and its clean runs with the tree and node they ran on. */
interface Ledger {
  readonly killed: ReadonlySet<string>; readonly rows: ReadonlyMap<string, Record<string, unknown>>;
  readonly tree: unknown; readonly node: unknown; readonly clean: ReadonlyMap<string, Record<string, unknown>>;
  readonly renamed: readonly { readonly id: string; readonly by: string }[];
}
/** siso-ach-mutate's --json output (text may precede the object). One that cannot be read killed nobody and ran nothing. */
function readLedger(out: string): Ledger {
  let raw: unknown = null;
  try { raw = parseJson(out.slice(out.indexOf('{'), out.lastIndexOf('}') + 1)); } catch (e) { if (!(e instanceof SyntaxError)) usage(String(e)); }
  const r = isRecord(raw) ? raw : {}, clean = isRecord(r['clean']) ? r['clean'] : {};
  const by = (list: unknown, key: string): Map<string, Record<string, unknown>> =>
    new Map((Array.isArray(list) ? list.filter(isRecord) : []).map((x) => [String(x[key]), x]));
  return { killed: new Set(Array.isArray(r['K']) ? r['K'].filter((x): x is string => typeof x === 'string') : []), rows: by(r['mutants'], 'id'),
    tree: clean['tree'], node: clean['node'], clean: by(clean['runs'], 'test'),
    renamed: [...by(r['renamed'], 'id')].map(([id, x]) => ({ id, by: String(x['by']) })) };
}
/** Why each of `ids` lived (status, reason, tail): "not killed" alone named nothing in CI. */
const whyAlive = (ledger: Ledger, ids: readonly string[]): string => ids.map((id) => ledger.rows.get(id)).filter(isRecord)
  .map((m) => `${String(m['id'])} ${String(m['status'])}: ${String(m['reason'])}${typeof m['tail'] === 'string' ? `\n${m['tail']}`.trimEnd() : ''}`)
  .join('\n');
const ms = (row: Record<string, unknown> | undefined): number => (typeof row?.['durationMs'] === 'number' ? row['durationMs'] : 0);

type Opts = {
  repo?: string; only?: string; check?: boolean; 'verify-live'?: boolean; jobs?: string; shard?: string;
  'clean-elsewhere'?: boolean; greens?: string; 'check-names'?: string;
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
      'clean-elsewhere': { type: 'boolean' }, greens: { type: 'string' }, 'check-names': { type: 'string', default: 'HEAD^' },
    } }).values;
  } catch (e) { usage(String(e)); }
  if (v.check && v['verify-live']) usage('--check runs nothing, --verify-live runs every verifier: pick one');
  if (v['clean-elsewhere'] && v.greens === undefined) usage('--clean-elsewhere needs --greens FILE: whoever counts the two greens reads it');
  // By default a commit checks the names it may have broken: those of the mistakes it changed.
  const since = v['check-names'] ?? 'HEAD^';
  if (!/^[\w./^~-]+$/.test(since) || since.startsWith('-')) usage(`--check-names ${since}: all, or a commit`);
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

  const graph = v['clean-elsewhere'] ? makeGraph(realpathSync(repo)) : null;
  /** The commands `npm run test:cold` runs as they stand, a process a file. Those it runs many in one process are not the same command. */
  const elsewhere = new Set(graph === null ? [] : sharded.flatMap((f) => unitsOf(f.verifier)).filter((c) => {
    const file = /^node --test ([\w./-]+\.test\.ts)$/.exec(c)?.[1];
    return file !== undefined && classify(graph, file).isolation === 'process';
  }));
  const made: CleanRun[] = [];
  const receiptFile = (f: Feature): string => join(repo, RECEIPTS_DIR, `${f.id}.json`);
  /** The verdict line for `f` given its receipt and the tree's current inputs hash. */
  function verdict(f: Feature, receipt: Receipt | null, now: string): { readonly proven: boolean; readonly line: string } {
    const p = featureProven(f, receipt, now);
    // One green, and the other is another job's: everything but the count is judged here, the count by siso-greens.
    if (!p.proven && receipt?.runs.length === 1 && unitsOf(f.verifier).some((c) => elsewhere.has(c))) {
      const rest = featureProven(f, { ...receipt, runs: [...receipt.runs, ...receipt.runs] }, now);
      if (rest.proven) return { proven: true, line: `ONE GREEN ${f.id}: planted red killed, inputs hash current; siso-greens counts the other green` };
    }
    // `p.why` names the mutants without a kill. A mistake whose test this verifier never runs is not planted at all: say that, not only its id.
    const idle = p.proven ? [] : f.planted.filter((id) => !runsTest(f.verifier, mutantTest.get(id)));
    const testOf = (id: string): string => { const t = mutantTest.get(id); return typeof t === 'string' ? t : 'and mutants.json names none'; };
    const never = idle.map((id) => `\n    ${id} was not planted: this verifier does not run its test, ${testOf(id)}`);
    return { proven: p.proven, line: `${p.proven ? 'PROVEN  ' : 'UNPROVEN'} ${f.id}: ${p.why}${never.join('')}` };
  }
  /** The receipt on disk against the tree as it is now (one walk shared by every feature). */
  function checkOne(f: Feature, tree: ReturnType<typeof walk>): ReturnType<typeof verdict> {
    const r = parseReceipt(readOrNull(receiptFile(f)));
    return verdict(f, r.ok ? r.value : null, inputsSha(repo, f.paths, tree).sha256);
  }
  type Clean = Receipt['runs'][number] & { readonly ms: number; readonly why: string };
  /** One run of a verifier with nothing planted. */
  async function cleanRun(verifier: string): Promise<Clean> {
    const cmd = pinTap(verifier), r = await run(cmd, { cwd: repo, timeoutMs: 300_000 }), h = harnessVerdict(cmd, r.out);
    return { exit: r.status, harnessOk: h.ok, tests: h.counts?.tests ?? null, ms: r.durationMs,
      why: r.status === 0 && h.ok ? '' : `exit ${String(r.status)}${r.status === 0 ? `, ${h.reason}` : ''}\n${failTail(r.out)}` };
  }
  /** The mutation run's own clean run of the same command, or null when none counts here: another tree, another node, none made.
   *  A red one counts. Running that verifier again until it is green would hide a test that passes only sometimes. */
  function counted(verifier: string, ledger: Ledger, tree: string): Clean | null {
    const c = ledger.clean.get(pinTap(verifier));
    if (c === undefined || ledger.tree !== tree || ledger.node !== process.version) return null;
    const exit = typeof c['exit'] === 'number' ? c['exit'] : null, harnessOk = c['harnessOk'] === true;
    return { exit, harnessOk, tests: typeof c['tests'] === 'number' ? c['tests'] : null, ms: ms(c),
      why: exit === 0 && harnessOk ? '' : `exit ${String(exit)}\n${typeof c['tail'] === 'string' ? c['tail'] : ''}` };
  }
  /** A verifier's run from those of its commands: green when each is, and red as the first that is not. */
  const whole = (runs: readonly Clean[]): Clean => {
    const bad = runs.find((r) => r.why !== ''), tests = runs.map((r) => r.tests);
    return { exit: bad === undefined ? 0 : bad.exit, harnessOk: runs.every((r) => r.harnessOk), ms: runs.reduce((n, r) => n + r.ms, 0), why: bad?.why ?? '',
      tests: tests.includes(null) ? null : tests.reduce<number>((n, t) => n + (t ?? 0), 0) };
  };
  /** Proves `features` together: each command once, every planted mistake in one mutation run, and that run's clean run of a command as
   *  its second. Whatever has no such second run runs again. */
  async function proveThese(features: readonly Feature[]): Promise<readonly Receipt[]> {
    const tree = treeSha(repo), commands = [...new Set(features.flatMap((f) => unitsOf(f.verifier)))];
    // A receipt keys the inputs its verifier saw in its last run on this tree, so a verifier that edits another's inputs later is caught.
    const saw = new Map<string, Receipt['inputs']>();
    const live = async (c: string): Promise<readonly [string, Clean]> => {
      const r = await cleanRun(c), files = walk(repo);
      for (const f of features) if (unitsOf(f.verifier).includes(c)) saw.set(f.id, inputsSha(repo, f.paths, files));
      return [c, r];
    };
    const costs = commandCosts(repo), longest = commands.toSorted((a, b) => costs(b) - costs(a)); // what begins last is waited for alone
    const first = new Map(await mapBounded(longest.filter((c) => !elsewhere.has(c)), jobs, live));
    const eligible = new Map(features.map((f) => [f.id, f.planted.filter((id) => runsTest(f.verifier, mutantTest.get(id)))]));
    const ids = [...new Set([...eligible.values()].flat())];
    const cmd = `"${process.execPath}" "${MUTATE}" --repo . --invariants INVARIANTS.json --mutants mutants.json --check-names ${since}`;
    // The mutation run makes every verifier's second run, on its copy without a mistake, among its other runs: afterwards each would be waited for.
    // As written, not pinned: `runCmd` writes its own reporter over a pinned one wherever it stands in a command.
    const also = longest.map((c) => ` --also-clean ${quoted(c)}`).join('');
    const m = ids.length === 0 ? null : await run(`${cmd} --only ${ids.join(',')} --out - --json${also}`, { cwd: repo, timeoutMs: 900_000 });
    const ledger = readLedger(m?.out ?? '');
    const again = commands.filter((c) => counted(c, ledger, tree) === null), rerun = new Map(await mapBounded(again, jobs, live));
    const second = (c: string): Clean | null => rerun.get(c) ?? counted(c, ledger, tree);
    for (const c of commands) {
      for (const r of [first.get(c), second(c)]) if (r) made.push({ command: c, exit: r.exit, harnessOk: r.harnessOk, tests: r.tests });
    }
    if (m !== null && again.length > 0) {
      const why = ledger.tree === undefined ? 'there is none' : ledger.tree !== tree ? 'the tree changed during the proofs'
        : ledger.node !== process.version ? 'another node' : 'it did not run that command';
      say(`${again.length} of ${commands.length} commands ran again, the mutation run's clean run does not count: ${why}`);
    }
    if (ledger.renamed.length > 0) {
      const now = ledger.renamed.map((x) => `${x.id} (now: ${x.by})`).join(', ');
      say(`mutants.killers.json names no test that still catches these, so they ran their whole command: ${now}`);
      say(`  to write the new names: npm run name-killers -- --only ${ledger.renamed.map((x) => x.id).join(',')}`);
    }
    return features.map((f) => {
      const mine = eligible.get(f.id) ?? [];
      const units = unitsOf(f.verifier);
      const all = (from: (c: string) => Clean | null | undefined): Clean[] => units.map(from).filter((r) => r !== undefined && r !== null);
      // Of a verifier with one file left to the tests job, no first run is whole.
      const runs = [all((c) => first.get(c)), all(second)].filter((r) => r.length === units.length).map(whole);
      const killed = mine.filter((id) => ledger.killed.has(id)), alive = mine.filter((id) => !ledger.killed.has(id));
      const bad = runs.findIndex((r) => r.why !== '');
      const why = bad >= 0 ? `run ${bad + 1}: ${runs[bad]?.why ?? ''}` : alive.length === 0 || m === null ? ''
        : whyAlive(ledger, alive) || `mutants: exit ${m.timedOut ? 'timeout (900 s)' : String(m.status)}\n${tail(m.out)}`;
      const inputs = saw.get(f.id) ?? inputsSha(repo, f.paths);
      const receipt: Receipt = {
        schema: 'siso.feature-receipt/2', feature: f.id, verifier: f.verifier, inputs,
        runs: runs.map(({ exit, harnessOk, tests }) => ({ exit, harnessOk, tests })),
        planted: { mutants: [...f.planted], killed },
        ms: Math.max(1, Math.round(runs.reduce((n, r) => n + r.ms, 0) + mine.reduce((n, id) => n + ms(ledger.rows.get(id)), 0))),
      };
      const judged = verdict(f, receipt, inputs.sha256);
      if (!judged.proven) red.add(f.id);
      say(judged.proven || why === '' ? judged.line : `${judged.line}\n${why.replace(/^/gm, '    ')}`);
      return receipt;
    });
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
    const before = treeSha(repo), proved = await proveThese(sharded);
    if (v.greens !== undefined) {
      mkdirSync(dirname(resolve(v.greens)), { recursive: true });
      writeFileSync(v.greens, greensFile(repo, `proofs ${v.shard ?? ''}`.trim(), before, made));
    }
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
