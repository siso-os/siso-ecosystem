// Runs as a child of the collector. Only aggregate numbers cross the process boundary.
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { object, list, parsed, percentage } from './categories.ts';

const root = process.cwd();
const textField = (v: unknown): v is string => typeof v === 'string';
const cases = [
  ['exact integer decimal money', 'S1-002'],
  ['bounded concurrency fan-out', 'S1-006'],
  ['finite state machines lifecycle', 'S1-005'],
  ['zzyxqwplm', null],
  ['qqvxzjkk', null],
] as const;

async function api(file: string) {
  const mod: unknown = await import(pathToFileURL(join(root, file)).href);
  if (object(mod)) return mod;
  throw new Error('invalid module');
}

async function retrieval() {
  const lib = await api('packages/think/corpus-reasoner.ts');
  const compile = lib['compileCorpusBrief'];
  const slices = lib['buildCorpusSlices'];
  if (typeof compile === 'function' && typeof slices === 'function') {
    let hits = 0, positives = 0, abstentions = 0, negatives = 0, valid = 0, citations = 0, maxTokens = 0;
    const opts = { corpusDir: join(root, 'corpus'), maxPrinciples: 3, maxQuestions: 0, maxTombstones: 0, maxPavement: 0 };
    for (const [query, label] of cases) {
      const brief: unknown = compile(query, opts);
      if (object(brief) === false) throw new Error('invalid brief');
      const results = list(brief['principles']);
      const payload = list(slices(brief)).map(s => {
        if (object(s) && typeof s['text'] === 'string') return s['text'];
        throw new Error('invalid slice');
      }).join('\n');
      const tokens = Math.ceil(Buffer.byteLength(payload) / 4);
      maxTokens = Math.max(maxTokens, tokens);
      if (label === null) {
        negatives += 1;
        if (results.length === 0) abstentions += 1;
      } else {
        positives += 1;
        if (tokens < 500 && results.slice(0, 3).some(hit => object(hit) && hit['id'] === label)) hits += 1;
      }
      for (const item of results.slice(0, 3)) {
        citations += 1;
        if (object(item) === false || textField(item['source']) === false || textField(item['id']) === false) continue;
        const path = resolve(opts.corpusDir, item['source']);
        if (path.startsWith(opts.corpusDir + '/') === false) continue;
        const doc = parsed(readFileSync(path, 'utf8'));
        if (object(doc) && Object.values(doc).some(a => Array.isArray(a) && list(a).some(v => object(v) && v['id'] === item['id']))) valid += 1;
      }
    }
    return { tokens: maxTokens, top3: percentage(hits, positives), abstention: percentage(abstentions, negatives),
      citations: citations > 0 ? percentage(valid, citations) : null };
  }
  throw new Error('missing retrieval API');
}

async function adopt(tmp: string) {
  const lib = await api('packages/kit/adopt.ts');
  const add = lib['addGraftModule'], upgrade = lib['upgradeGraftModules'];
  if (typeof add === 'function' && typeof upgrade === 'function') {
    const consumer = join(tmp, 'consumer');
    mkdirSync(consumer);
    const result: unknown = add('vaccines', consumer);
    if (object(result) === false) throw new Error('invalid graft result');
    const file = list(result['filesWritten'])[0];
    if (textField(file) === false) throw new Error('missing graft file');
    const path = resolve(consumer, file);
    if (path.startsWith(consumer + '/') === false) throw new Error('invalid graft path');
    const edited = readFileSync(path, 'utf8') + '\n// consumer edit\n';
    writeFileSync(path, edited);
    upgrade(consumer);
    return { preserved: percentage(Number(readFileSync(path, 'utf8') === edited), 1) };
  }
  throw new Error('missing adoption API');
}

async function crater() {
  const run = (await api('packages/kit/crater.ts'))['runCrater'];
  if (typeof run === 'function') {
    const report: unknown = run(root);
    if (object(report) && report['ok'] === true) {
      const checks = list(report['checks']);
      const ids = checks.map(check => {
        if (object(check) && check['ok'] === true && textField(check['id'])) return check['id'];
        throw new Error('failed Crater check');
      });
      const required = ['greenfield-stamp', 'brownfield-adopt-preserve', 'dual-lock-plane', 'sync-safe-clean'];
      if (required.every(id => ids.includes(id)) && new Set(ids).size === ids.length) {
        return { 'crater-consumers': percentage(ids.length, checks.length),
          'dual-lock-invariance': percentage(ids.filter(id => id === 'dual-lock-plane').length, 1),
          'w7-clean': percentage(ids.filter(id => id === 'greenfield-stamp').length, 1) };
      }
    }
  }
  throw new Error('consumer compatibility checks failed or incomplete');
}

async function lease(tmp: string) {
  const lib = await api('packages/fleet/worktree-spawn.ts');
  const spawn = lib['spawnLeafWorktree'];
  if (typeof spawn === 'function') {
    const repoRoot = join(tmp, 'lease-clone');
    execFileSync('git', ['-c', 'core.hooksPath=/dev/null', 'clone', '--shared', '--no-checkout', '--quiet', root, repoRoot]);
    const start = performance.now();
    const scope: unknown = spawn({ repoRoot, worktreeRoot: tmp, lane: 'measure', ownedGlobs: ['packages/bench/**'] });
    const leaseMs = performance.now() - start;
    if (object(scope) && scope['lane'] === 'measure') return { leaseMs };
  }
  throw new Error('lease failed');
}

if (import.meta.main) {
  const [, , action, tmp] = process.argv;
  if (tmp === undefined) throw new Error('missing probe directory');
  const result = action === 'retrieval' ? await retrieval() : action === 'adopt' ? await adopt(tmp) :
    action === 'crater' ? await crater() : await lease(tmp);
  process.stdout.write(JSON.stringify(result));
}
