#!/usr/bin/env node
// siso-next-work: the token router (FABLE-2 §5). A pure function over receipts: no network, git, LLM or clock but --now.
//   siso-next-work.ts --tree SHA [--repo .] [--receipts .siso/receipts] [--now ISO] [--attempts FILE] [--mu N]
//                     [--lambda N] [--share 0.25] [--consumers 1] [--limit 20] [--batch 5] [--only R0,R3] [--json]
// siso.next-work/1 keeps accept.moves and exposes moves at the top level for the curator gate. For K, target is the mutant id.
// Tree facts are fresh by hash (receipt.tree === --tree); world facts by date (radar measuredAt + ttlDays, quarantine
// and reviewBy dates). A missing, invalid or stale required receipt is an R0 `refresh`, never an empty queue.
// R0 strictly pre-empts: if any R0 item exists the state is `blocked`, only R0 prints, exit 1. Otherwise R1..R7 by class
// (R4 jumps to right after R0 when rho = lambda/mu >= 0.8), inside a class by -floor(weight*1000/costMs) then id.
// Held: >= 2 rejected attempts (parked x2), R4 off the top stage or f < 0.2 (not-bottleneck), serial-Δ over the
// release cap (release-batch), R5 without a licence (no-licence), R7 while untested > 3 or R1-R3 queued (scout-shut).
// Accepted keys drop out, so an unchanged tree drains to `idle`. Exit 0 work|idle|drain, 1 blocked, 2 usage or unreadable.
// Intake (M2) is never uncapped: floor(share x mu), or --batch without --mu; the rest wait as held `intake-cap`. rho >= 1
// is `drain`: only work that adds no merge is admitted. Without --receipts, a fresh checkout's .siso/receipts is created.
import { existsSync, mkdirSync, readFileSync, statSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { featureProven, field, parseFeatureMap, parseJson, parseReceipt, RECEIPTS_DIR } from '../../../contract/contract.api.ts';
import { arr, inputsSha, isObj, type Json, readJson, sha256 } from '../lib/util.ts';
import type { Item as GateItem } from './siso-curator-gate.ts';
export type Opts = {
  readonly repo: string; readonly receipts: string; readonly tree: string; readonly now: string; readonly attempts: string | null;
  readonly mu: number | null; readonly lambda: number | null; readonly share: number; readonly consumers: number;
  readonly limit: number; readonly only: readonly string[] | null; readonly batch?: number;
};
type Cls = 'R0' | 'R1' | 'R2' | 'R3' | 'R4' | 'R5' | 'R6' | 'R7';
export type Item = GateItem & {
  rank: number; key: string; class: Cls; source: { receipt: string; row: string };
  weight: number; costMs: number; attempts: number; verify: string; accept: { moves: string };
};
type Held = { id: string; why: string };
const SOURCES = [
  { name: 'check.json', req: true, producer: 'node bin/siso-check.ts --runs 3 --tree $TREE --out .siso/receipts/check.json' },
  { name: 'pass-k.json', req: true, producer: 'node packages/truth/bin/siso-pass-k.ts --k 3 --tree $TREE --out .siso/receipts/pass-k.json' },
  { name: 'audit.json', req: true, producer: 'node packages/gates/bin/siso-gates.ts --repo . --tree $TREE --out .siso/receipts/audit.json' },
  { name: 'every-test-runs.json', req: true,
    producer: 'node packages/truth/bin/siso-every-test-runs.ts --repo . --tree $TREE --out .siso/receipts/every-test-runs.json' },
  { name: 'mutants-ledger.json', req: true,
    producer: 'node packages/truth/bin/siso-ach-mutate.ts --repo . --invariants INVARIANTS.json --mutants mutants.json --tree $TREE '
      + '--out .siso/receipts/mutants-ledger.json' },
  { name: 'seeds.json', req: true, producer: 'node packages/dst/bin/dst-explore.ts --runs 2000 --tree $TREE --out .siso/receipts/seeds.json' },
  { name: 'knip.json', req: false, producer: 'knip --reporter json (optional; not a bedrock dependency)' },
  { name: 'radar.json', req: false, producer: 'node packages/radar/bin/siso-radar-bench.ts --queue > .siso/receipts/radar.json' },
  { name: 'release.json', req: false, producer: 'release sensor: commits from LIVE to trunk' },
] as const;
const ACTIONS: Record<string, readonly [merge: string, moves: string]> = {
  refresh: ['none', 'receipt'], 'fix-hard': ['curate', 'V'], 'fix-flake': ['auto-Z', 'E'], 'wire-test': ['auto-Z', 'E'],
  'repay-loan': ['auto-Z', 'E'], 'fix-sensor': ['curate', 'K'], 'regress-seed': ['serial-Δ', 'F'], 'resolve-falsified': ['curate', 'R'],
  'delete-dead': ['auto-Z', 'L'], 'retire-row': ['auto-Z', 'A'], 'kill-mutant': ['auto-Z', 'K'], 'plant-mutants': ['auto-Z', 'R'],
  'prove-feature': ['auto-Z', 'P'], bench: ['none', 'receipt'], 'fix-soft': ['serial-Δ', 'V'], 'build-falsifier': ['auto-Z', 'R'], scout: ['none', 'R'],
};
const ORDER: readonly Cls[] = ['R0', 'R1', 'R2', 'R3', 'R4', 'R5', 'R6', 'R7'];
const str = (v: unknown, d = ''): string => (typeof v === 'string' ? v : d);
const num = (v: unknown, d: number): number => (typeof v === 'number' && Number.isFinite(v) ? v : d);
const day = (v: unknown): number => (typeof v === 'string' ? Date.parse(v.length === 10 ? `${v}T00:00:00Z` : v) : NaN);

export function nextWork(o: Opts): { out: Json; exit: number } {
  const now = Date.parse(o.now);
  const inputs: { name: string; sha256: string | null; state: string }[] = [];
  const rec: Record<string, Json | null> = {};
  const raw: Item[] = [];
  const held: Held[] = [];
  const human: { id: string; needs: string }[] = [];
  const add = (cls: Cls, action: string, row: string, receipt: string, x: { weight?: number; costMs?: number; paths?: string[]; verify?: string;
    hash?: string } = {}): void => {
    const id = `${cls}:${action}:${row}`;
    const [merge, moves] = ACTIONS[action] ?? ['curate', '?'];
    const inp = inputs.find((i) => i.name === receipt);
    const hash = x.hash ?? (inp ? inp.sha256 ?? 'missing' : sha256(readFileSync(join(o.repo, receipt))));
    raw.push({ rank: 0, id, key: sha256(`${id}\n${hash}`), class: cls, action, source: { receipt, row }, weight: x.weight ?? o.consumers,
      costMs: Math.max(1, Math.round(x.costMs ?? 1000)), merge, attempts: 0, paths: x.paths ?? [], verify: x.verify ?? '',
      accept: { moves }, moves, ...(moves === 'K' ? { target: row } : {}) });
  };
  // 1-2. Load receipts; a non-fresh one is an R0 refresh; then R0 from the fresh ones.
  for (const s of SOURCES) {
    const snapshot = join(o.receipts, s.name);
    const file = s.name === 'radar.json' && !existsSync(snapshot) ? join(o.repo, 'packages/radar/candidates.json') : snapshot;
    if (!existsSync(file) && !s.req) continue;
    if (!existsSync(file)) { inputs.push({ name: s.name, sha256: null, state: 'missing' });
      add('R0', 'refresh', s.name, s.name, { verify: s.producer }); continue; }
    const bytes = readFileSync(file);
    let data: unknown;
    try { data = parseJson(bytes.toString('utf8')); } catch { data = undefined; }
    const state = !isObj(data) ? 'invalid' : s.name === 'radar.json' || data['tree'] === o.tree ? 'fresh' : 'stale';
    inputs.push({ name: s.name, sha256: sha256(bytes), state });
    rec[s.name] = state === 'fresh' && isObj(data) ? data : null;
    if (state !== 'fresh') add('R0', 'refresh', s.name, s.name, { verify: s.producer.replace('$TREE', o.tree) });
  }
  const check = rec['check.json'], passK = rec['pass-k.json'], audit = rec['audit.json'], orphans = rec['every-test-runs.json'];
  const ledger = rec['mutants-ledger.json'], seeds = rec['seeds.json'], knip = rec['knip.json'], radar = rec['radar.json'], release = rec['release.json'];
  const runs = arr(check?.['runs']).filter(isObj);
  if (check && (runs.length < 3 || runs.some((r) => r['exit'] !== 0))) add('R0', 'fix-hard', 'check-red-on-base', 'check.json',
    { verify: SOURCES[0].producer });
  if (passK && passK['ok'] !== true) add('R0', 'fix-flake', 'pass-k', 'pass-k.json', { verify: 'node packages/truth/bin/siso-pass-k.ts --k 59' });
  for (const q of arr(passK?.['quarantine']).filter(isObj)) if (!(day(q['expires']) >= now)) add('R0', 'repay-loan', str(q['test'], '?'), 'pass-k.json');
  if (audit && (num(audit['hard'], 1) > 0 || arr(field(audit['ratchet'], 'regressions')).length)) add('R0', 'fix-hard', 'audit', 'audit.json',
    { verify: SOURCES[2].producer });
  for (const t of arr(orphans?.['orphans'])) add('R0', 'wire-test', str(t), 'every-test-runs.json', { paths: ['package.json', str(t)] });
  for (const id of arr(ledger?.['error'])) add('R0', 'fix-sensor', str(id), 'mutants-ledger.json');
  if (seeds && num(seeds['freshRuns'], 0) < 1) add('R0', 'refresh', 'seeds-unmeasured', 'seeds.json', { verify: SOURCES[5].producer });
  if (raw.length) return emit(o, inputs, raw, [], [], 'blocked');

  // 3. R1..R7 from fresh receipts and the registries.
  const invariants = arr((readJson(join(o.repo, 'INVARIANTS.json')) as Json | undefined)?.['invariants']).filter(isObj);
  const harm = (inv: unknown): number => num(invariants.find((i) => i['id'] === inv)?.['harm'], 1) * o.consumers;
  for (const f of arr(seeds?.['failing']).filter(isObj)) add('R1', 'regress-seed', str(f['id']), 'seeds.json',
    { weight: 3 * o.consumers, verify: str(f['cmd']), paths: ['**'] });
  const registry = 'ASSUMPTIONS.json';
  for (const a of arr(field(readJson(join(o.repo, registry)), 'assumptions')).filter(isObj)) {
    const id = str(a['id']), deps = a['dependents'], verify = str(a['falsifierCmd']);
    if (typeof a['needs'] === 'string') human.push({ id: `H:assumption:${id}`, needs: a['needs'] });
    else if (!Array.isArray(deps) || deps.some((d) => !str(d).trim())) held.push({ id: `R6:check-dependents:${id}`, why: 'unknown-dependents' });
    else if (a['status'] === 'FALSIFIED' && deps.length) add('R1', 'resolve-falsified', id, registry, { verify });
    else if (!deps.length || day(a['reviewBy']) < now) add('R2', 'retire-row', id, registry, { paths: [registry] });
    else if (a['status'] === 'UNMEASURED') add('R6', 'build-falsifier', id, registry, { verify });
  }
  for (const k of ['files', 'exports', 'dependencies']) for (const d of arr(knip?.[k])) add('R2', 'delete-dead', `${k}:${str(d)}`, 'knip.json',
    { paths: [str(d).split(':')[0] ?? ''], verify: 'npx knip --reporter json' });
  const rows = arr(ledger?.['mutants']).filter(isObj);
  for (const m of rows.filter((r) => r['status'] === 'SURVIVED' || r['status'] === 'STALE')) {
    const id = str(m['id']), dir = str(m['file']).split('/').slice(0, -1).join('/');
    add('R3', 'kill-mutant', id, 'mutants-ledger.json', { weight: harm(m['invariant']), costMs: num(m['durationMs'], 1000), paths: [`${dir}/**/*.test.ts`],
      verify: `node packages/truth/bin/siso-ach-mutate.ts --repo . --invariants INVARIANTS.json --mutants mutants.json --only ${id} --out -` });
  }
  const scored = (inv: unknown): number => rows.filter((r) => r['invariant'] === inv && /^(?:KILLED|SURVIVED|ERROR|STALE)$/.test(str(r['status']))).length;
  if (ledger) for (const i of invariants) if (scored(i['id']) < 3) add('R3', 'plant-mutants', str(i['id']), 'INVARIANTS.json',
    { weight: harm(i['id']), paths: ['mutants.json'] });
  const fm = parseFeatureMap(readJson(join(o.repo, 'feature-map.json')));
  if (fm.ok) {
    for (const f of fm.value.features) {
      const inSha = inputsSha(o.repo, f.paths).sha256;
      const r = parseReceipt(readJson(join(o.repo, RECEIPTS_DIR, `${f.id}.json`)));
      const p = featureProven(f, r.ok ? r.value : null, inSha);
      if (!p.proven) add('R3', 'prove-feature', f.id, 'feature-map.json', { weight: f.harm * o.consumers, hash: inSha, paths: [`${RECEIPTS_DIR}/${f.id}.json`],
        verify: `node packages/truth/bin/siso-prove.ts --repo . --only ${f.id}` });
    }
  }
  const steps = arr(runs[0]?.['steps']).filter(isObj);
  const total = steps.reduce((n, s) => n + num(s['ms'], 0), 0);
  const top = steps.toSorted((a, b) => num(b['ms'], 0) - num(a['ms'], 0))[0];
  const share = top && total ? num(top['ms'], 0) / total : 0;
  const cands = arr(radar?.['candidates']).filter(isObj).filter(c => !['REJECT', 'ADOPT'].includes(str(c['status'])));
  const benched = (c: Json): boolean => Boolean(c['trial'] && c['receipt']) || day(c['measuredAt']) + num(c['ttlDays'], 30) * 86_400_000 >= now;
  const untested = cands.filter(c => !benched(c));
  for (const c of untested) {
    const key = str(c['id']), id = 'R4:bench:' + key, trial = c['trial'];
    const stage = isObj(trial) ? trial['stage'] : c['stage'] ?? c['bottleneck'], hash = sha256(JSON.stringify(c));
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(key)) held.push({ id, why: 'invalid candidate id' });
    else if (!isObj(trial) && c['status'] === 'CANDIDATE' && !c['receipt'])
      add('R6', 'build-falsifier', key, 'radar.json', { hash, verify: 'npm run radar -- --trial ' + key,
        paths: ['packages/radar/candidates.json', 'packages/radar/test/' + key + '.test.ts'] });
    else if (isObj(trial) && stage && stage === top?.['name'] && share >= 0.2) {
      add('R4', 'bench', key, 'radar.json', { hash, costMs: num(top?.['ms'], 1000), verify: 'npm run radar -- --trial ' + key, paths: [str(trial['target'])] });
    } else held.push({ id, why: `not-bottleneck f=${(stage === top?.['name'] ? share : total ? num(steps.find(s => s['name'] === stage)?.['ms'], 0) / total : 0)
      .toFixed(3)}` });
  }
  const killed = new Set(arr(ledger?.['K']).map((k) => str(k)));
  const licensed = (mod: string): boolean => {
    const invs = invariants.filter((i) => i['module'] === mod);
    return invs.length > 0 && invs.every((i) => { const mine = rows.filter((r) => r['invariant'] === i['id']); return mine.length >= 3
      && mine.every((r) => killed.has(str(r['id']))); });
  };
  for (const f of arr(audit?.['findings']).filter((x) => isObj(x) && x['severity'] === 'soft') as Json[]) {
    const id = `${str(f['rule'])}:${str(f['file'])}`;
    if (licensed(str(f['module']))) add('R5', 'fix-soft', id, 'audit.json', { paths: [str(f['file'])], verify: SOURCES[2].producer });
    else held.push({ id: `R5:fix-soft:${id}`, why: 'no-licence' });
  }
  if (radar) {
    const busy = raw.some((i) => ['R1', 'R2', 'R3'].includes(i.class));
    if (untested.length <= 3 && !busy) add('R7', 'scout', str(top?.['name'], 'check'), 'radar.json', { paths: ['packages/radar/candidates.json'] });
    else held.push({ id: 'R7:scout', why: `scout-shut untested=${untested.length}${busy ? ' R1-R3 queued' : ''}` });
  }

  // 4. Holds: attempts (accepted drop out, 2 rejections park), the release batch.
  const tally = new Map<string, { rejected: number; accepted: boolean }>();
  if (o.attempts && existsSync(o.attempts)) {
    for (const line of readFileSync(o.attempts, 'utf8').split('\n').filter(Boolean)) {
      const a = parseJson(line);
      if (!isObj(a)) continue;
      const t = tally.get(str(a['key'])) ?? { rejected: 0, accepted: false };
      if (a['verdict'] === 'rejected') t.rejected++;
      if (a['verdict'] === 'accepted') t.accepted = true;
      tally.set(str(a['key']), t);
    }
  }
  const overCap = release !== null && release !== undefined && num(release['commitsAhead'], 0) > num(release['cap'], Infinity);
  const queue: Item[] = [];
  for (const it of raw) {
    const t = tally.get(it.key);
    it.attempts = t?.rejected ?? 0;
    if (t?.accepted) continue;
    if (it.attempts >= 2) held.push({ id: it.id, why: 'parked×2' });
    else if (overCap && it.merge === 'serial-Δ') held.push({ id: it.id, why: 'release-batch' });
    else queue.push(it);
  }
  return emit(o, inputs, queue, held, human, queue.length ? 'work' : 'idle');
}

// 5-7. Order, admit, print. M2: intake is never uncapped and what waits is held in sight; rho >= 1 is drain-only.
export const DEFAULT_BATCH = 5;
function emit(o: Opts, inputs: unknown[], items: Item[], held: Held[], human: unknown[], state: string): { out: Json; exit: number } {
  const rho = o.mu && o.lambda !== null ? o.lambda / o.mu : 0;
  const drain = state !== 'blocked' && o.mu !== null && o.lambda !== null && o.lambda > 0 && o.lambda >= o.mu;
  const rank = (c: Cls): number => (c === 'R4' && (rho >= 0.8 || drain) ? 0.5 : ORDER.indexOf(c));
  const dens = (i: Item): number => Math.floor((i.weight * 1000) / i.costMs);
  const sorted = items.filter((i) => i.class === 'R0' || !o.only || o.only.includes(i.class))
    .toSorted((a, b) => rank(a.class) - rank(b.class) || dens(b) - dens(a) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const cap = Math.min(o.limit, o.mu !== null ? Math.floor(o.share * o.mu) : o.batch ?? DEFAULT_BATCH);
  const open = drain ? sorted.filter((i) => i.merge === 'none') : sorted;
  const queue = open.slice(0, cap).map((i, n) => Object.assign({}, i, { rank: n + 1 }));
  const r = o.mu ? rho.toFixed(2) : 'inf';
  const waiting = [...(drain ? sorted.filter((i) => i.merge !== 'none').map((i) => ({ id: i.id, why: `drain-only rho=${r}` })) : []),
    ...open.slice(cap).map((i) => ({ id: i.id, why: 'intake-cap' }))];
  const counts: Record<string, number> = Object.fromEntries([...ORDER, 'H', 'held'].map((c) => [c, 0]));
  for (const i of items) counts[i.class] = (counts[i.class] ?? 0) + 1;
  counts['H'] = human.length;
  counts['held'] = held.length + waiting.length;
  const notes = [...(o.mu === null ? [`no --mu: intake capped at ${cap} (--batch); R4 promotion and drain-only need --mu and --lambda`] : []),
    ...(drain ? [`rho ${r} >= 1: drain-only, nothing that adds a merge is admitted`] : [])];
  if (state === 'idle' && (human.length > 0 || held.length > 0)) notes.push(`idle queue with ${human.length} human and ${held.length} held item(s) still open`);
  const out = { schema: 'siso.next-work/1', now: o.now, tree: o.tree, state: drain && waiting.length ? 'drain' : state, rho: o.mu ? rho : null, notes,
    inputs, counts, queue, held: [...held, ...waiting].toSorted((a, b) => (a.id < b.id ? -1 : 1)), human };
  return { out, exit: state === 'blocked' ? 1 : 0 };
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const usage = 'usage: siso-next-work.ts --tree SHA [--repo .] [--receipts DIR] [--now ISO] [--attempts F] [--mu N --lambda N] [--share R] '
    + '[--consumers N] [--limit N] [--batch N] [--only R0,R3] [--json]';
  const fail = (m: string): never => { console.error(`siso-next-work: ${m}\n${usage}`); process.exit(2); };
  const text = { type: 'string' } as const;
  try {
    const { values: v } = parseArgs({ options: { repo: { ...text, default: '.' }, receipts: text, tree: text, now: text, attempts: text, mu: text, lambda: text,
      share: { ...text, default: '0.25' }, consumers: { ...text, default: '1' }, limit: { ...text, default: '20' },
      batch: { ...text, default: String(DEFAULT_BATCH) }, only: text, json: { type: 'boolean', default: false } } });
    const n = (s: string | undefined): number | null => (s === undefined ? null : Number(s));
    const o: Opts = { repo: v.repo, receipts: v.receipts ?? join(v.repo, '.siso/receipts'), attempts: v.attempts ?? null,
      tree: v.tree ?? fail('--tree required: tree facts are fresh by hash'), now: v.now ?? new Date().toISOString(), mu: n(v.mu), lambda: n(v.lambda),
      share: Number(v.share), consumers: Number(v.consumers), limit: Number(v.limit), batch: Number(v.batch), only: v.only?.split(',') ?? null };
    if (v.receipts === undefined && existsSync(o.repo) && statSync(o.repo).isDirectory()) mkdirSync(o.receipts, { recursive: true }); // fresh checkout
    if (!existsSync(o.repo) || !statSync(o.repo).isDirectory() || !existsSync(o.receipts)) fail(`unreadable repo or receipts dir (${o.repo}, ${o.receipts})`);
    if (Number.isNaN(Date.parse(o.now)) || [o.mu, o.lambda, o.share, o.consumers, o.limit, o.batch ?? 0].some((x) => x !== null
      && !(x >= 0))) fail('bad --now or numeric flag');
    const { out, exit } = nextWork(o);
    const q = out['queue'] as Item[];
    console.log(v.json ? JSON.stringify(out, null, 2) : `${String(out['state'])}: ${q.map((i) => `${i.rank}. ${i.id} [${i.merge}] ${i.verify}`).join('\n  ')
      || 'nothing to do'}`);
    process.exit(exit);
  } catch (e) { fail(String(e instanceof Error ? e.message : e)); }
}
