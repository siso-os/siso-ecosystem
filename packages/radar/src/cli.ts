import { existsSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs, isDeepStrictEqual } from 'node:util';
import { readJsonFile } from '../../contract/contract.api.ts';
import { DEFAULT_PROMOTION, judge } from './judge.ts';
import { checkRadar, loadRadar, type RetiredClaim, type Candidate } from './registry.ts';
import { compareInterleaved, timeCommand, type Runner, type Timed } from './run.ts';
import { median } from './stats.ts';
import { replay } from './trial.ts';

const USAGE = 'usage: siso-radar-bench --queue | --spike-queue | --trial <id> [--record] | --list [--json] | --check | --candidate <id> --baseline-cmd CMD --candidate-cmd CMD --expect REGEX [--runs 5]';
const numeric = ['runs', 'baseline-tokens', 'candidate-tokens', 'baseline-kill-rate', 'candidate-kill-rate', 'false-positives', 'timeout-ms'];
const strings = [...numeric, 'candidate', 'baseline-cmd', 'candidate-cmd', 'planted-cmd', 'planted-expect', 'expect', 'cwd', 'radar-dir', 'machine', 'trial'];
const flags = ['no-write', 'list', 'queue', 'spike-queue', 'check', 'help', 'record', 'json'];
const options = Object.fromEntries([...strings.map(k => [k, { type: 'string' }] as const), ...flags.map(k => [k, { type: 'boolean' }] as const)]);
const json = (data: unknown) => JSON.stringify(data, null, 2) + '\n';
const arm = (cmd: string, rows: Timed[]) => ({ cmd, wallMs: rows.map(r => r.ms), medianMs: median(rows.map(r => r.ms)), exitCodes: rows.map(r => r.code), outputTail: rows.at(-1)?.output.slice(-200) ?? '' });
export interface Sink { write(s: string): unknown }

export function main(argv: string[], stdout: Sink = process.stdout, stderr: Sink = process.stderr, run: Runner = timeCommand): number {
  const fail = (msg: string): number => { stderr.write('siso-radar-bench: ' + msg + '\n'); return 2; };
  try {
    const o: Record<string, unknown> = parseArgs({ args: argv, options }).values;
    const str = (k: string) => typeof o[k] === 'string' ? o[k] : undefined;
    const num = (k: string) => o[k] === undefined ? undefined : Number(o[k]);
    if (o['help']) { stdout.write(USAGE + '\n'); return 0; }
    const dir = resolve(str('radar-dir') ?? join(import.meta.dirname, '..'));
    if (o['check']) {
      const p = join(import.meta.dirname, '../../../corpus/RETIRED-CLAIMS.json');
      const errors = checkRadar(dir, existsSync(p) ? (readJsonFile(p) as { claims: RetiredClaim[] }).claims : []);
      for (const e of errors) stderr.write('siso-radar-bench: ' + e + '\nCheck candidates.json, benchmarks.json and floors.json. Replay changed trials with --trial <id>.\n');
      if (!errors.length) stdout.write('siso-radar-bench: ok, registry is consistent\n');
      return errors.length ? 1 : 0;
    }
    const { candidates, floors, benchmarks } = loadRadar(dir);
    if (o['spike-queue']) {
      const adoptedBottlenecks = new Set(candidates.filter((x) => x.status === 'ADOPT' && x.bottleneck).map((x) => x.bottleneck));
      const parked = candidates.filter((x) => (x.status === 'CANDIDATE' || x.status === 'RADAR') && x.receipt === null);
      const items = parked.map((x) => {
        const hasIncumbent = x.bottleneck !== null && adoptedBottlenecks.has(x.bottleneck);
        const track = hasIncumbent || x.replaces ? 'bench' : 'spike';
        const next = track === 'spike' ? 'run 15-min live spike -> SPIKE-PASS -> ADOPT' : 'run 5-run interleaved bench vs incumbent';
        return { id: x.id, status: x.status, dimension: x.dimension, track, repo: x.repo ?? null, parkedAt: x.parkedAt ?? null, next, name: x.name };
      }).toSorted((a, b) => Number(a.track !== 'spike') - Number(b.track !== 'spike') || Number(a.status !== 'CANDIDATE') - Number(b.status !== 'CANDIDATE'));
      if (o['json']) stdout.write(json({ schema: 'siso.radar.spike-queue/1', total: items.length, candidates: items }));
      else for (const it of items) stdout.write(`${it.track.padEnd(5)}\t${it.status.padEnd(9)}\t${it.id.padEnd(28)}\t${it.next}\n`);
      return 0;
    }
    if (o['queue']) {
      const open = candidates.filter(c => c.status === 'CANDIDATE' || c.status === 'RADAR');
      const queue = open.map(c => {
        const verdict = benchmarks.receipts[c.receipt ?? '']?.verdict ?? null;
        const next = !c.trial ? 'design test' : !verdict ? 'run trial' : verdict === 'PROMOTE' ? 'review' : verdict === 'REJECT' ? 'retire' : 'revisit scope';
        return Object.assign({}, c, { stage: c.trial?.stage ?? c.bottleneck, verdict, next, replay: c.trial && /^[a-z0-9-]+$/.test(c.id) ? 'npm run radar -- --trial ' + c.id : null });
      });
      stdout.write(json({ candidates: queue.toSorted((a, b) => Number(Boolean(b.trial)) - Number(Boolean(a.trial))) }));
      return 0;
    }
    if (o['list']) {
      if (o['json']) {
        const rows = candidates.map((c) => {
          const rc = c.receipt ? benchmarks.receipts[c.receipt] : undefined;
          const runVerdict = benchmarks.runs?.[c.id]?.verdict ?? null;
          return {
            id: c.id,
            status: c.status,
            grade: c.grade,
            dimension: c.dimension,
            bottleneck: c.bottleneck,
            stage: c.trial?.stage ?? c.bottleneck,
            receipt: c.receipt,
            verdict: rc?.verdict ?? runVerdict,
            measuredAt: rc ? 'measured' : null,
            ttlDays: 30,
            repo: c.repo ?? null,
            falsifier: c.falsifier,
            name: c.name,
          };
        });
        stdout.write(json({ schema: 'siso.radar.list/1', candidates: rows }));
        return 0;
      }
      for (const c of candidates) stdout.write([c.id, c.status, c.dimension, c.receipt ?? '-', c.name].join('\t') + '\n');
      return 0;
    }
    const trial = str('trial'), c = candidates.find(x => x.id === (trial ?? str('candidate')));
    if (!c) return fail(`unknown candidate "${trial ?? str('candidate') ?? ''}". Use --list for registered ids and --queue for the next action on each open research question.`);
    if (o['record'] && (!trial || o['no-write'])) return fail(USAGE);
    const emit = <T extends { verdict: string }>(result: T, record: boolean) => {
      if (record && result.verdict !== 'INVALID') {
        const save = (file: string, data: unknown) => {
          const path = join(dir, file), tmp = path + '.' + process.pid + '.tmp';
          writeFileSync(tmp, json(data)); renameSync(tmp, path);
        };
        const db = loadRadar(dir).benchmarks;
        if (trial) {
          const doc = readJsonFile(join(dir, 'candidates.json')) as { candidates: Candidate[] };
          const current = doc.candidates.find(x => x.id === trial);
          if (!current || !isDeepStrictEqual(c, current)) return fail('candidate changed during measurement');
          current.receipt = 'trial-' + trial;
          current.grade = 'MEASURED';
          Object.assign(db.receipts, { [current.receipt]: result });
          save('benchmarks.json', db);
          if (!isDeepStrictEqual(current, c)) save('candidates.json', doc);
        } else save('benchmarks.json', { ...db, runs: { ...db.runs, [c.id]: result } });
      }
      stdout.write(json(trial ? { ...result, repo: c.repo, trial: c.trial, falsifier: c.falsifier, replay: 'npm run radar -- --trial ' + trial } : result));
      return result.verdict === 'INVALID' ? 2 : result.verdict === 'REJECT' ? 1 : 0;
    };
    if (trial) {
      const invalid = Object.keys(o).filter(k => !['trial', 'radar-dir', 'record', 'no-write'].includes(k));
      if (invalid.length) return fail('trial inputs come from the registry. Remove ' + invalid.join(', '));
      return emit(replay(c), Boolean(o['record']));
    }
    const b = str('baseline-cmd'), a = str('candidate-cmd'), bug = str('planted-cmd');
    if (!a || !b) return fail(USAGE);
    for (const k of numeric) if (o[k] !== undefined && !Number.isFinite(num(k))) return fail('--' + k + ' must be a number');
    const promotion = { ...DEFAULT_PROMOTION, ...floors.promotion }, runs = num('runs') ?? promotion.minRuns;
    if (!Number.isInteger(runs) || runs < promotion.minRuns || runs > 100) return fail(`--runs must be an integer between ${promotion.minRuns} and 100 for an interleaved comparison`);
    const expect = new RegExp(str('expect') ?? '', 'u'), plantedExpect = new RegExp(str('planted-expect') ?? '', 'u');
    const opts = { cwd: resolve(str('cwd') ?? '.'), timeoutMs: num('timeout-ms') ?? 120_000 };
    const pair = compareInterleaved(b, a, runs, opts, run), baseline = arm(b, pair.baseline), candidateRun = arm(a, pair.candidate);
    const planted = bug ? Array.from({ length: runs }, () => run(bug, opts)) : undefined;
    const j = judge({ baselineMs: baseline.wallMs, candidateMs: candidateRun.wallMs, baselineCodes: baseline.exitCodes, candidateCodes: candidateRun.exitCodes,
      baselineTokens: num('baseline-tokens'), candidateTokens: num('candidate-tokens'), baselineKillRate: num('baseline-kill-rate'), candidateKillRate: num('candidate-kill-rate'),
      falsePositives: num('false-positives'), planted, plantedExpect, promotion });
    const noWork = [...pair.baseline, ...pair.candidate].some(r => r.code === 0 && (!r.output.trim() || !expect.test(r.output)));
    const unsupported = j.verdict === 'PROMOTE' && (!j.gain.speed || !str('expect') || (bug && !str('planted-expect')));
    const floor = floors.bottlenecks.find(f => f.id === c.bottleneck), floorMs = floor?.floorMs ?? null;
    return emit({ schema: 'siso.radar.run/2', candidate: c.id, name: c.name, bottleneck: c.bottleneck, physicalFloor: floor?.physicalFloor ?? null,
      machine: str('machine') ?? process.platform + '/' + process.arch + ', node ' + process.version, runs, interleaved: true, baseline, candidateRun,
      ...(bug && planted ? { plantedRun: arm(bug, planted) } : {}), atPhysicalFloor: floorMs === null ? null : candidateRun.medianMs <= floorMs,
      ...j, ...(noWork || unsupported ? { verdict: 'INVALID', reasons: ['Both arms must show work matching --expect. Promotion requires a measured speed gain and --planted-expect for a planted command.'] } : {}),
    }, !o['no-write']);
  } catch (e) { return fail(e instanceof Error ? e.message : String(e)); }
}
