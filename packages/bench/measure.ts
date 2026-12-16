import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, statfsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { canonicalJson } from '../compound/index.ts';
import { parseTombstones, TOMBSTONE_SCHEMA } from '../evolve/index.ts';
import { sourceFiles } from './auto-gen.ts';
import { count, list, number, object, parsed, percentage } from './categories.ts';
import type { Manifest, Probe, Reading, Recipe } from './categories.ts';

export const hash = (s: string): string => createHash('sha256').update(s).digest('hex');
const tokens = (s: string): number => Math.ceil(Buffer.byteLength(s) / 4);
const score = (v: unknown): number => {
  const n = number(v);
  if (n >= 0 && n <= 100) return n;
  throw new Error('expected 0 through 100');
};
class Missing extends Error {}
function needed(root: string, p: string) {
  const path = join(root, p);
  if (existsSync(path)) return path;
  throw new Missing('missing ' + p);
}
function record(v: unknown) {
  if (object(v)) return v;
  throw new Error('expected an object');
}
function iterations(root: string, paths: string[]) {
  const seen = new Map<string, Record<string, unknown>>();
  for (const path of paths) {
    const text = readFileSync(needed(root, path), 'utf8');
    const rows = path === 'EVOLVE-TOMBSTONES.jsonl' ? parseTombstones(text).map(record) : text.split('\n').filter(Boolean).map(s => record(parsed(s)));
    for (const e of rows) {
      const at = e['timestamp'] ?? e['at'] ?? e['tsUtc'];
      const tombstone = e['schema'] === TOMBSTONE_SCHEMA;
      const status = tombstone ? 'reverted' : e['status'] === 'PENDING_BENCH' ? 'pending' : e['status'];
      if (typeof at !== 'string' || !/^\d{4}-\d\d-\d\dT/.test(at) || !Number.isFinite(Date.parse(at))
        || !['verified', 'reverted', 'pending'].some(v => v === status)) throw new Error('invalid iteration timestamp or status');
      const sha = e['entrySha256'], goal = e['goalId'], hypothesis = e['hypothesisId'];
      const digest = typeof sha === 'string' && /^[a-f0-9]{64}$/.test(sha);
      const experiment = typeof goal === 'string' && goal.length > 0 && typeof hypothesis === 'string' && hypothesis.length > 0;
      if ((tombstone || e['schema'] === 'siso.improvement/1') && !experiment) throw new Error('missing experiment identity');
      if (e['status'] === 'PENDING_BENCH' && !digest) throw new Error('missing Compound identity');
      const key = digest ? sha : experiment ? JSON.stringify([goal, hypothesis]) : canonicalJson(e);
      const previous = seen.get(key)?.['status'];
      if (previous && status === 'pending') continue;
      if (previous && previous !== 'pending' && previous !== status) throw new Error('conflicting iteration outcomes');
      seen.set(key, { ...e, status });
    }
  }
  return [...seen.values()];
}
function logValue(entries: Record<string, unknown>[], metric: string, paths: string[]): Observation {
  if (metric !== 'net-delta') {
    const value = metric === 'iterations' ? entries.length : entries.filter(e => e['status'] === metric).length;
    return { value, samples: [], detail: paths.join(' + ') };
  }
  const groups = new Map<string, number[]>();
  for (const e of entries) {
    if (e['status'] === 'pending' || e['schema'] === TOMBSTONE_SCHEMA) continue;
    if (e['netDeltaPct'] === undefined) throw new Missing('completed iterations need netDeltaPct');
    const scope = JSON.stringify({ goal: e['goalId'], metric: e['metric'], unit: e['unit'] });
    const values = groups.get(scope) ?? [];
    values.push(number(e['netDeltaPct']));
    groups.set(scope, values);
  }
  const means = [...groups].map(([scope, values]) => ({ scope, value: values.reduce((a, b) => a + b) / values.length }));
  const detail = means.map(m => (m.scope === '{}' ? 'legacy' : m.scope) + ' ' + m.value + '%').join(', ');
  const first = means[0];
  if (!first || means.length > 1) throw new Missing(detail || 'no measured deltas');
  return { ...first, samples: [], detail };
}
function planted(root: string, paths: string[]): Observation {
  const cases: string[] = [];
  let kills = 0;
  for (const path of paths) {
    const proof = record(parsed(readFileSync(needed(root, path), 'utf8')));
    if (proof['schema'] === 'siso.proof/3') {
      const dir = path.slice(0, -5);
      const runs = list(proof['runs']).map(record);
      if (runs.length === 0) throw new Error('missing clean controls');
      for (const [index, run] of runs.entries()) {
        const tap = readFileSync(needed(root, dir + '/run-' + (index + 1) + '.tap'), 'utf8');
        if (run['exit'] === 0 && run['outputSha256'] === hash(tap)) continue;
        throw new Error('invalid control');
      }
      for (const item of list(proof['planted']).map(record)) {
        const id = item['id'];
        if (typeof id === 'string' && /^[a-zA-Z0-9._-]+$/.test(id)) {
          const tap = readFileSync(needed(root, dir + '/planted-' + id + '.tap'), 'utf8');
          if (item['outputSha256'] === hash(tap) && typeof item['killed'] === 'boolean') {
            if (item['killed'] && count(item['exit']) > 0) kills += 1;
            cases.push(basename(dir) + '/' + id);
            continue;
          }
        }
        throw new Error('invalid planted case');
      }
    }
  }
  if (cases.length === 0) throw new Missing('no planted proof outcomes');
  const detail = kills + '/' + cases.length + ' saved TAP outcomes';
  return { value: percentage(kills, cases.length), scope: hash(JSON.stringify(cases)), saved: true, samples: [], detail };
}
function fileValue(root: string, r: Extract<Recipe, { kind: 'file' }>) {
  const texts = r.paths.map(p => readFileSync(needed(root, p), 'utf8'));
  if (r.metric === 'tokens') return tokens(texts.join('\n'));
  const s = texts[0] ?? '';
  const doc = record(parsed(s));
  switch (r.metric) {
    case 'bugs': return list(doc['bugs']).length;
    case 'strikes': return list(doc['strikes']).length;
    case 'shape': return count(doc['sourceLines']);
    default: throw new Error('unsupported file metric');
  }
}

interface Shot { code: number; ms: number; stdout: string; stderr: string }
class Red extends Error { readonly code: number; constructor(code: number) { super('command exit ' + code); this.code = code; } }
function shoot(root: string, tmp: string, argv: string[]): Shot {
  const [head, ...args] = argv;
  if (head === undefined) throw new Error('empty command');
  const exe = head === 'node' ? process.execPath : needed(root, head);
  const start = performance.now();
  const env = { ...process.env };
  delete env['NODE_TEST_CONTEXT'];
  Object.assign(env, { TZ: 'UTC', TMPDIR: tmp, TMP: tmp, TEMP: tmp, GIT_OPTIONAL_LOCKS: '0', GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'core.hooksPath', GIT_CONFIG_VALUE_0: '/dev/null' });
  const r = spawnSync(exe, args, { cwd: root, encoding: 'utf8', timeout: 60000, maxBuffer: 32e6, env });
  return { code: r.error ? 127 : r.status ?? 128, ms: performance.now() - start, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}
function testReport(s: Shot, red: boolean) {
  const match = (key: string) => Number(new RegExp('^# ' + key + ' (\\d+)$', 'm').exec(s.stdout)?.[1] ?? NaN);
  if (red && s.code === 1 && match('tests') === 1 && match('fail') === 1 && s.stdout.includes('matrix expected assertion')) return;
  if (red === false && s.code === 0 && match('tests') > 0 && match('pass') === match('tests')) return;
  throw new Red(s.code || 1);
}
function grade(doc: Record<string, unknown>, metric: string) {
  if (doc['schema'] === 'siso.grade-100/1' && list(doc['signals']).length === 100) {
    if (metric === 'grade-caps') return list(doc['caps']).length;
    if (metric === 'grade-vault') {
      const layer = list(doc['layers']).map(record).find(l => l['layer'] === 7);
      if (layer === undefined || count(layer['applicable']) === 0) throw new Missing('no applicable layer 7 signals');
      return score(layer['score']);
    }
    return score(doc[metric.slice(6)]);
  }
  throw new Error('invalid grade-100 report');
}

interface Observation { value: number; samples: number[]; detail: string; scope?: string; saved?: boolean; exitCode?: number }
function command(root: string, tmp: string, r: Extract<Recipe, { kind: 'command' }>, cache: Map<string, Shot[]>): Observation {
  const { argv, metric } = r;
  const adapter = argv.includes('{adapter}');
  if (adapter) {
    const sources: Record<string, string> = { adopt: 'kit/adopt.ts', crater: 'kit/crater.ts',
      lease: 'fleet/worktree-spawn.ts', retrieval: 'think/corpus-reasoner.ts' };
    const file = sources[argv[2] ?? ''];
    if (file === undefined) throw new Error('unknown adapter');
    needed(root, 'packages/' + file);
    if (argv[2] === 'retrieval') needed(root, 'corpus/corpus-index.json');
  }
  for (const arg of argv) {
    if ((arg.startsWith('packages/') || arg === 'tsconfig.json') && arg.includes('{') === false) needed(root, arg);
  }
  const args = argv.map(a => a.replace('{tmp}', tmp).replace('{adapter}', join(import.meta.dirname, 'live-adapter.ts')));
  const timed = metric === 'warm-ms' || metric === 'tap-ms';
  const key = JSON.stringify([args, timed]);
  let shots = cache.get(key);
  if (shots === undefined) {
    if (timed) {
      const warm = shoot(root, tmp, args);
      if (warm.code) throw new Red(warm.code);
      if (metric === 'tap-ms') testReport(warm, false);
    }
    shots = Array.from({ length: timed ? 3 : 1 }, () => shoot(root, tmp, args));
    cache.set(key, shots);
  }
  for (const shot of shots) {
    if (metric === 'expected-red-tokens') testReport(shot, true);
    else if (shot.code) throw new Red(shot.code);
    if (metric.startsWith('tap-')) testReport(shot, false);
  }
  const first = shots[0];
  if (first === undefined) throw new Error('missing sample');
  const samples = shots.map(s => s.ms);
  if (timed) return { value: number(samples.toSorted((a, b) => a - b)[1]), samples, detail: 'warm p50 ms, 1 prime + 3 samples' };
  if (metric.endsWith('tokens') && adapter === false) {
    const detail = metric === 'expected-red-tokens' ? 'verified TAP exit 1 payload' : 'TAP exit 0';
    return { value: tokens(first.stdout + first.stderr), samples: [], detail, exitCode: first.code };
  }
  let value: number;
  if (metric === 'rules') {
    const m = /test result: (?:ok|FAILED)\.\s+(\d+) passed;\s+(\d+) failed/i.exec(first.stdout);
    if (m === null) throw new Error('missing rule-test verdict');
    const passed = count(Number(m[1]));
    const failed = count(Number(m[2]));
    value = percentage(passed, passed + failed);
  } else {
    const doc = record(parsed(first.stdout));
    if (metric.startsWith('grade-')) value = grade(doc, metric);
    else if (metric === 'knip') value = list(doc['issues']).map(record).reduce((sum, i) => sum + list(i['exports'] ?? []).length, 0);
    else {
      if (doc[metric] === null) throw new Missing('no eligible observations');
      value = number(doc[metric]);
    }
  }
  return { value, samples: metric === 'leaseMs' ? [value] : [], detail: metric === 'leaseMs' ? 'materialize HEAD, clone setup excluded' : 'command exit 0' };
}

function receipt(root: string, sha: string | null, id: string, metric: string): Observation {
  const doc = record(parsed(readFileSync(needed(root, 'BENCH-EVIDENCE.json'), 'utf8')));
  if (doc['schema'] === 'siso.bench-evidence/1' && sha && doc['sha'] === sha) {
    const row = record(doc['probes'])[id];
    if (row === undefined) throw new Missing('no receipt for ' + id);
    const e = record(row);
    const code = count(e['exitCode']);
    if (code > 0) throw new Red(code);
    if (typeof e['scope'] === 'string' && e['scope'].length > 0) {
      const value = metric === 'rate' ? percentage(e['passed'], e['total']) : metric === 'count' ? count(e['value']) : number(e['value']);
      return { value, scope: e['scope'], samples: [], detail: 'SHA-bound evidence' };
    }
    throw new Error('missing receipt scope');
  }
  throw new Missing('no matching commit receipt');
}

export function measure(root: string, manifest: Manifest, sha: string | null): Reading[] {
  const tmp = mkdtempSync(join(tmpdir(), 'bench-matrix-'));
  const cache = new Map<string, Shot[]>();
  const logs = new Map<string, ReturnType<typeof iterations>>();
  function observe(p: Probe): Observation {
    const r = p.recipe;
    switch (r.kind) {
      case 'missing': throw new Missing(r.reason);
      case 'receipt': return receipt(root, sha, p.id, r.metric);
      case 'command': return command(root, tmp, r, cache);
      case 'file': {
        if (p.category === 'self-iteration') {
          const key = JSON.stringify(r.paths);
          const entries = logs.get(key) ?? iterations(root, r.paths);
          logs.set(key, entries);
          return logValue(entries, r.metric, r.paths);
        }
        if (r.metric === 'plant-recall') return planted(root, r.paths);
        if (r.metric === 'bypass-recall' || r.metric === 'bypass-caught') {
          const path = r.paths[0];
          if (path === undefined) throw new Error('missing bypass path');
          const doc = record(parsed(readFileSync(needed(root, path), 'utf8')));
          const exit = count(doc['exitCode'] ?? 0);
          if (exit > 0) throw new Red(exit);
          const rate = percentage(doc['caught'], doc['total']);
          const pinned = Boolean(sha && doc['sha'] === sha && doc['exitCode'] === 0 && typeof doc['scope'] === 'string' && doc['scope'].length > 0);
          return { value: r.metric === 'bypass-caught' ? count(doc['caught']) : rate, samples: [], detail: path,
            saved: pinned === false, scope: JSON.stringify([doc['total'], doc['scope'] ?? null]) };
        }
        return { value: fileValue(root, r), samples: [], detail: r.paths.join(' + ') };
      }
      case 'disk': {
        const s = statfsSync(root, { bigint: true });
        return { value: Number(s.bavail * s.bsize) / 2 ** 30, samples: [], detail: 'statfs available bytes / 2^30' };
      }
      case 'loc': {
        let value = 0;
        const paths = sourceFiles(root);
        if (paths.length === 0) throw new Missing('no TypeScript sources');
        for (const f of paths) {
          const path = resolve(root, f);
          if (existsSync(path) === false) continue;
          const text = readFileSync(path, 'utf8');
          value += text === '' ? 0 : text.split('\n').length - Number(text.endsWith('\n'));
        }
        return { value, samples: [], detail: 'non-test TypeScript source lines' };
      }
      default: {
        const never: never = r;
        throw new Error(`unknown recipe ${JSON.stringify(never)}`);
      }
    }
  }
  try {
    const body = "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('red', () => assert.fail('matrix expected assertion'));\n";
    writeFileSync(join(tmp, 'red.test.mjs'), body);
    return manifest.probes.map(p => {
      const { id, category, unit, polarity } = p;
      const scope = hash(JSON.stringify(['matrix-protocol/2.0', p])).slice(0, 24);
      const base = { id, category, unit, polarity, scope };
      try {
        const { value, samples, detail, scope: dataset, saved, exitCode = 0 } = observe(p);
        number(value);
        const signed = id === 'net-delta';
        if (unit === 'score/100' || (unit === '%' && signed === false)) score(value);
        if (signed === false && value < 0) throw new Error('unexpected negative metric');
        const comparisonScope = (saved ? 'saved/' : '') + (dataset ? hash(scope + dataset).slice(0, 24) : scope);
        return { ...base, scope: comparisonScope, status: 'MEASURED', value, samples, detail, exitCode };
      } catch (e) {
        if (e instanceof Missing) return { ...base, status: 'UNMEASURED', value: null, samples: [], detail: e.message, exitCode: null };
        const code = e instanceof Red ? e.code : 1;
        const detail = e instanceof Red ? e.message : 'invalid evidence or I/O failure';
        return { ...base, status: 'FAILED', value: null, samples: [], detail, exitCode: code };
      }
    });
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}
