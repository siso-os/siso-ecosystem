import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, appendFileSync, existsSync, lstatSync, readlinkSync, readFileSync, writeFileSync, renameSync, rmSync } from 'node:fs';
import { arch, cpus, hostname, platform } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { lower, higher, isCategory, units, object, parsed } from './categories.ts';
import type { Reading } from './categories.ts';
import { hash } from './measure.ts';

export interface Context {
  repo: string; sha: string | null; checkout: string | null; version: string | null; tag: string | null; dirty: boolean | null;
  arch: string; platform: string; node: string; host: string;
}
export interface Snapshot extends Context {
  schema: 'siso.bench-snapshot/2'; timestamp: string; results: Reading[];
}
export function context(root: string): Context {
  function git(...args: string[]) {
    const r = spawnSync('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-C', root, ...args], { encoding: 'utf8', maxBuffer: 32e6 });
    return r.status === 0 ? r.stdout.replace(/\n$/, '') : null;
  }
  const sha = git('rev-parse', '--verify', 'HEAD');
  const tag = git('describe', '--tags', '--exact-match');
  const packageFile = join(root, 'package.json');
  const pkg = existsSync(packageFile) ? parsed(readFileSync(packageFile, 'utf8')) : null;
  const version = object(pkg) && typeof pkg['version'] === 'string' ? pkg['version'] : tag;
  const modified = git('diff', '--no-ext-diff', '--name-only', '--relative', '-z', 'HEAD', '--', '.');
  const untracked = git('ls-files', '--others', '--exclude-standard', '-z', '--', '.');
  let checkout: string | null = null, dirty: boolean | null = null;
  if (sha && typeof modified === 'string' && typeof untracked === 'string') {
    const changed = [...new Set((modified + untracked).split('\0').filter(Boolean))].toSorted();
    dirty = changed.length > 0;
    const state = createHash('sha256').update(sha);
    for (const path of changed) {
      const file = join(root, path), stat = lstatSync(file, { throwIfNoEntry: false });
      state.update('\0' + path + '\0' + (stat?.mode ?? 'deleted') + '\0');
      if (stat?.isSymbolicLink()) state.update(readlinkSync(file));
      else if (stat?.isFile()) state.update(createHash('sha256').update(readFileSync(file)).digest());
    }
    checkout = state.digest('hex');
  }
  const common = git('rev-parse', '--path-format=absolute', '--git-common-dir');
  const origin = git('config', '--get', 'remote.origin.url');
  const prefix = git('rev-parse', '--show-prefix');
  return { repo: hash(JSON.stringify([origin || common || resolve(root), prefix])), sha, checkout, tag, version, dirty,
    arch: arch(), platform: platform(), node: process.version, host: hash(JSON.stringify([hostname(), cpus()[0]?.model, cpus().length])) };
}
const exact = (v: Record<string, unknown>, names: string) => Object.keys(v).toSorted().join(' ') === names.split(' ').toSorted().join(' ');
const finite = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);
const string = (x: unknown): x is string => typeof x === 'string' && x.length > 0;
const digest = (x: unknown): x is string => string(x) && /^[a-f0-9]{64}$/.test(x);
const commit = (x: unknown): x is string => string(x) && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(x);
function reading(v: unknown): v is Reading {
  if (object(v) === false || exact(v, 'id category unit polarity scope status value exitCode detail samples') === false) return false;
  const code = v['exitCode'], n = v['value'];
  if (string(v['id']) && isCategory(v['category']) && units.some(u => u === v['unit']) && [lower, higher].some(p => p === v['polarity'])
    && string(v['scope']) && string(v['detail']) && Array.isArray(v['samples']) && v['samples'].every(s => finite(s) && s >= 0)) {
    if (v['status'] === 'MEASURED') {
      const expectedRed = v['id'] === 'red-test-output' && v['unit'] === 'tokens' && code === 1;
      if ((code === 0 || expectedRed) && finite(n)) {
        if (v['id'] === 'net-delta') return true;
        return n >= 0 && (v['unit'] === '%' || v['unit'] === 'score/100' ? n <= 100 : true);
      }
      return false;
    }
    if (n === null && v['samples'].length === 0) {
      return (v['status'] === 'FAILED' && finite(code) && Number.isInteger(code) && code > 0) || (v['status'] === 'UNMEASURED' && code === null);
    }
  }
  return false;
}
function validate(v: unknown): asserts v is Snapshot {
  if (object(v) && exact(v, 'schema timestamp repo sha checkout tag version dirty arch platform node host results') && v['schema'] === 'siso.bench-snapshot/2'
    && commit(v['sha']) && digest(v['checkout']) && string(v['version']) && (v['tag'] === null || string(v['tag'])) && typeof v['dirty'] === 'boolean'
    && digest(v['repo']) && digest(v['host']) && string(v['arch']) && string(v['platform']) && string(v['node'])
    && string(v['timestamp']) && /^\d{4}-\d\d-\d\dT/.test(v['timestamp']) && Number.isFinite(Date.parse(v['timestamp'])) && Array.isArray(v['results'])) {
    const rows: unknown[] = v['results'];
    if (rows.length > 0 && rows.every(reading) && new Set(rows.map(r => r.id)).size === rows.length) return;
  }
  throw new Error('invalid snapshot schema, provenance or readings');
}

export function atomic(path: string, data: string) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = path + '.' + randomUUID();
  try {
    writeFileSync(tmp, data, { flag: 'wx' });
    renameSync(tmp, path);
  } finally {
    rmSync(tmp, { force: true });
  }
}
export const json = (v: unknown): string => JSON.stringify(v, null, 2) + '\n';
const reference = (s: string) => Buffer.from(hash(s), 'hex').toString('base64url');

export function readHistory(path: string): Snapshot[] {
  if (existsSync(path) === false) return [];
  const lines = readFileSync(path, 'utf8').split('\n');
  const end = lines.pop();
  if (end === undefined || end.length > 0) throw new Error('incomplete history line');
  return lines.map(line => {
    const row = parsed(line);
    if (object(row) && exact(row, 'schema sha version ref') && row['schema'] === 'siso.bench-snapshot/2'
      && string(row['ref']) && /^[\w-]{43}$/.test(row['ref'])) {
      const data = readFileSync(join(path + '.d', row['ref'] + '.json'), 'utf8');
      if (reference(data) === row['ref']) {
        const snap = parsed(data);
        validate(snap);
        if (snap.sha === row['sha'] && snap.version === row['version']) return snap;
      }
    }
    throw new Error('invalid history envelope or digest');
  });
}

export function appendSnapshot(path: string, snap: Snapshot) {
  validate(snap);
  const data = json(snap), ref = reference(data);
  atomic(join(path + '.d', ref + '.json'), data);
  const line = JSON.stringify({ schema: snap.schema, sha: snap.sha, version: snap.version, ref });
  appendFileSync(path, line + '\n', { flush: true });
}

export function comparable(a: Context, b: Context) {
  return Boolean(a.sha && b.sha && a.version && b.version && a.repo === b.repo && a.arch === b.arch
    && a.platform === b.platform && a.node === b.node && a.host === b.host);
}
export function sameMetric(a: Reading, b: Reading) {
  if (a.scope.startsWith('saved/') || b.scope.startsWith('saved/')) return false;
  return a.id === b.id && a.category === b.category && a.scope === b.scope && a.unit === b.unit && a.polarity === b.polarity;
}
export function multiplier(prev: Snapshot | undefined, current: Snapshot, row: Reading): number | null {
  const old = prev?.results.find(r => r.id === row.id);
  if (prev && comparable(prev, current) && old && sameMetric(old, row) && old.status === 'MEASURED' && row.status === 'MEASURED'
    && old.exitCode === 0 && row.exitCode === 0 && finite(old.value) && finite(row.value) && old.value >= 0 && row.value >= 0) {
    const [a, b] = row.polarity === lower ? [old.value, row.value] : [row.value, old.value];
    if (b > 0 && Number.isFinite(a / b)) return a / b;
  }
  return null;
}
