// One process owns one set of stdio descriptors. Four independent processes
// accept from the same Unix socket inherited as fd 3 from the benchmark.
import { createHash } from 'node:crypto';
import { appendFileSync, readFileSync, realpathSync } from 'node:fs';
import { createRequire, registerHooks, stripTypeScriptTypes } from 'node:module';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

const require = createRequire(import.meta.url);
const io = require('./fd_swap.node');
const listener = io.createServer();
const cwd = process.cwd(), argv = process.argv, exit = process.exit;
const originalEnv = { ...process.env };
const record = (event) => appendFileSync(originalEnv.GHOST_STATS, event + '\n');
const compiled = new Map();
let sequence = 0, main, hits, invalidations;
const stamp = '__ghost_job';

// Each job gets fresh module state, including mutable transitive exports.
// Reuse only the type-stripped source, keyed on *every* loaded file's bytes.
registerHooks({
  resolve(specifier, context, next) {
    const result = next(specifier, context);
    if (!result.url.startsWith('file:')) return result;
    const url = new URL(result.url);
    if (!/\.(ts|mjs)$/.test(url.pathname)) return result;
    url.searchParams.set(stamp, String(sequence));
    return { ...result, url: url.href };
  },
  load(url, context, next) {
    if (!url.startsWith('file:')) return next(url, context);
    const clean = new URL(url);
    if (!clean.searchParams.has(stamp)) return next(url, context);
    clean.searchParams.delete(stamp);
    const path = fileURLToPath(clean);
    const bytes = readFileSync(path);
    const hash = createHash('sha256').update(bytes).digest('hex');
    let cached = compiled.get(path);
    if (cached?.hash === hash) hits++;
    else {
      if (cached) invalidations++;
      let source = bytes.toString('utf8').replace(/^#![^\n]*/, '');
      if (path.endsWith('.ts')) source = stripTypeScriptTypes(source);
      cached = { hash, source };
      compiled.set(path, cached);
    }
    const meta = 'import.meta.main=' + (clean.href === main) +
      ';import.meta.url=' + JSON.stringify(clean.href) + ';\n';
    return { format: 'module', shortCircuit: true, source: meta + cached.source };
  },
});

const watched = [globalThis, Object.prototype, Array.prototype, String.prototype,
  Function.prototype, RegExp.prototype, Map.prototype, Set.prototype, Promise.prototype];
const snapshot = () => watched.map(o => [Object.getPrototypeOf(o), Object.getOwnPropertyDescriptors(o)]);
function drifted(before) {
  return watched.some((o, i) => {
    const [proto, descriptors] = before[i];
    const now = Object.getOwnPropertyDescriptors(o);
    const keys = Reflect.ownKeys(now);
    const changed = keys.filter(k => !Object.hasOwn(descriptors,k) ||
      ['value','get','set','writable','enumerable','configurable']
        .some(field => !Object.is(descriptors[k][field],now[k][field])));
    const drift = proto !== Object.getPrototypeOf(o) ||
      keys.length !== Reflect.ownKeys(descriptors).length || changed.length > 0;
    if (drift) record('drift ' + i + ' ' + changed.map(String).join(','));
    return drift;
  });
}
function apply(env) {
  for (const key of Object.keys(process.env)) if (!Object.hasOwn(env,key)) delete process.env[key];
  for (const [key,value] of Object.entries(env)) if (process.env[key] !== value) process.env[key] = value;
}

// Start with synchronous /dev/null streams. dup2 redirects writes to the
// passed pipe without retaining a stream object bound to a previous client.
void process.stdout;
void process.stderr;
// Materialize Node's lazy URL and TypeScript machinery before the first
// snapshot. The baseline must never include code from a client.
stripTypeScriptTypes('const a: number = 0');
const warm = pathToFileURL(import.meta.filename);
fileURLToPath(new URL(warm));
createHash('sha256').update('warm').digest('hex');
console.log('ready');
await new Promise(resolve => setImmediate(resolve));
process.execArgv = [];
record('ready ' + process.pid);
for (;;) {
  const job = io.acceptJob(listener);
  if (!job) continue;
  const before = snapshot();
  const resources = process.getActiveResourcesInfo();
  const listeners = process.eventNames().map(name => [name, ...process.rawListeners(name)]);
  const modules = Object.keys(require.cache);
  sequence++;
  let finished = false;
  hits = invalidations = 0;
  function finish(code, force) {
    if (finished) exit(125);
    finished = true;
    process.exit = exit;
    process.exitCode = undefined;
    process.argv = argv;
    process.chdir(cwd);
    apply(originalEnv);
    const drift = drifted(before);
    const restart = force || drift || sequence >= 100 ||
      !isDeepStrictEqual(process.getActiveResourcesInfo(), resources) ||
      !isDeepStrictEqual(process.eventNames().map(n => [n, ...process.rawListeners(n)]),listeners) ||
      !isDeepStrictEqual(Object.keys(require.cache),modules);
    record(['job', process.pid, hits, invalidations, Number(drift), Number(restart)].join(' '));
    io.finishJob(job.clientFd, Number(code));
    if (restart) io.recycle();
  }
  try {
    const req = JSON.parse(job.payload);
    const script = realpathSync(resolve(req.cwd, req.argv[1]));
    main = pathToFileURL(script).href;
    const env = Object.create(null);
    for (const row of req.env) {
      const sep = row.indexOf('=');
      if (sep > 0 && !row.startsWith('GHOST_') && !row.startsWith('LD_PRELOAD=')) {
        env[row.slice(0,sep)] = row.slice(sep+1);
      }
    }
    process.chdir(req.cwd);
    apply(env);
    process.argv = [process.execPath, script, ...req.argv.slice(2)];
    process.exit = (code = process.exitCode ?? 0) => finish(code, true);
    await import(main + '?' + stamp + '=' + sequence);
    await new Promise(r => setImmediate(r));
    finish(process.exitCode ?? 0, false);
  } catch (e) {
    console.error(e);
    finish(1, true);
  }
}
