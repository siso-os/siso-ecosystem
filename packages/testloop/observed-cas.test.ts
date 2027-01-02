import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { makeTmp, put } from '../../test-support/harness.ts';
import { main as observedTest } from './bin/siso-observed-test.ts';
import {
  aggregate, envDigest, lookupReceipt, manifestHolds, OBSERVE_HOOK, observerEnv, parseManifest, parseObsLog, prekeyOf, readObsLogs,
  recordReceipt,
} from './observed-cas.ts';
import type { Manifest, ObsLog } from './observed-cas.ts';
import { digestOf, OBS_DIR_ENV, realIo, sha256 } from './observed-digest.ts';

const envMap = (env: NodeJS.ProcessEnv): Map<string, string> =>
  new Map(Object.entries(env).filter((e): e is [string, string] => typeof e[1] === 'string'));

/** Runs `file` in `root` under the recorder the way a cached run does, and returns its logs and the env it ran with. */
function observe(t: TestContext, root: string, file: string, extraEnv: NodeJS.ProcessEnv = {}, viaExecArgv = false) {
  const obsDir = makeTmp(t, 'obs-logs');
  const base = { PATH: process.env['PATH'] ?? '', ...extraEnv };
  const env = viaExecArgv ? { ...base, [OBS_DIR_ENV]: obsDir } : observerEnv({ obsDir, base });
  const args = viaExecArgv ? [`--import=${pathToFileURL(OBSERVE_HOOK).href}`, file] : [file];
  const r = spawnSync(process.execPath, args, { cwd: root, env, encoding: 'utf8', timeout: 30_000 });
  assert.equal(r.status, 0, `${file} failed: ${r.stderr}`);
  const { logs, unreadable } = readObsLogs(obsDir);
  assert.deepEqual(unreadable, []);
  return { logs, env: envMap(env) };
}

const READER = `import { readFileSync, readdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
readFileSync('src/data.txt', 'utf8');
readdirSync('src');
void process.env.SISO_FIXTURE_FLAG;
const scratch = mkdtempSync(join(tmpdir(), 'obs-own-'));
writeFileSync(join(scratch, 'out.txt'), 'x');
execFileSync(process.execPath, ['-e', "require('node:fs').readFileSync('src/child.txt')"]);
`;

test('a real test process tree (node child included) yields a manifest of exactly what it read, verified byte for byte', (t) => {
  const root = makeTmp(t, 'obs-repo');
  put(root, { 'src/data.txt': 'one', 'src/child.txt': 'kid', 'src/unread.txt': 'never', 'a.test.ts': READER });
  const { logs, env } = observe(t, root, 'a.test.ts', { SISO_FIXTURE_FLAG: 'on' });
  assert.equal(logs.length, 2, 'the test process and its node child each leave a log');
  const got = aggregate(logs, { root, file: 'a.test.ts', env });
  assert.ok(got.ok, got.ok ? '' : got.reason);
  const keys = got.manifest.inputs.map(([k]) => k);
  for (const want of ['f @/a.test.ts', 'f @/src/data.txt', 'f @/src/child.txt', 'l @/src']) assert.ok(keys.includes(want), `${want} is an input`);
  assert.ok(!keys.includes('f @/src/unread.txt'), 'a file nobody read is no input');
  assert.ok(!keys.some((k) => k.includes('obs-own-')), 'its own mkdtemp scratch is never keyed');
  assert.deepEqual(got.manifest.env.find(([n]) => n === 'SISO_FIXTURE_FLAG'), ['SISO_FIXTURE_FLAG', 'on']);
  assert.ok(!got.manifest.env.some(([n]) => n === OBS_DIR_ENV), 'runner variables are never inputs');

  const holds = (e = env) => manifestHolds(got.manifest, { root, env: e, cur: new Map() });
  assert.equal(holds(), true);
  writeFileSync(join(root, 'src/child.txt'), 'changed'); // read only by the child process
  assert.equal(holds(), false, "a byte the child read changed: the pass is stale");
  writeFileSync(join(root, 'src/child.txt'), 'kid');
  assert.equal(holds(), true);
  writeFileSync(join(root, 'src/extra.txt'), 'new entry');
  assert.equal(holds(), false, 'the listed folder gained an entry');
  writeFileSync(join(root, 'src/unread.txt'), 'edited');
  assert.equal(holds(new Map([...env, ['SISO_FIXTURE_FLAG', 'off']])), false, 'an env value it read changed');
});

test('receipts hit only while every input holds, and a tampered, foreign or corrupt receipt is a miss', (t) => {
  const root = makeTmp(t, 'obs-receipt'), store = makeTmp(t, 'obs-store'), trunk = makeTmp(t, 'obs-trunk');
  put(root, { 'src/data.txt': 'one', 'src/child.txt': 'kid', 'a.test.ts': READER });
  const { logs, env } = observe(t, root, 'a.test.ts', { SISO_FIXTURE_FLAG: 'on' });
  const got = aggregate(logs, { root, file: 'a.test.ts', env });
  assert.ok(got.ok);
  const prekey = prekeyOf({ file: 'a.test.ts', harness: 'h1', flags: ['--strict'] });
  assert.notEqual(prekey, prekeyOf({ file: 'a.test.ts', harness: 'h2', flags: ['--strict'] }), 'a harness byte changes every verdict');
  const opts = () => ({ root, env, cur: new Map<string, string>() });
  assert.equal(lookupReceipt([store], prekey, 'a.test.ts', opts()), null, 'no receipt: the test runs');
  const digest = recordReceipt(trunk, prekey, got.manifest);
  assert.equal(lookupReceipt([store, trunk], prekey, 'a.test.ts', opts()), digest, 'a read-only trunk store serves a hit');
  assert.deepEqual(readdirSync(store), [], 'lookup never writes');
  assert.equal(lookupReceipt([trunk], prekey, 'b.test.ts', opts()), null, 'a receipt for another file is foreign');
  writeFileSync(join(root, 'src/data.txt'), 'two');
  assert.equal(lookupReceipt([trunk], prekey, 'a.test.ts', opts()), null, 'a changed input is a miss');
  writeFileSync(join(root, 'src/data.txt'), 'one');
  const path = join(trunk, 'v1', prekey, `${digest}.json`);
  const body = readFileSync(path, 'utf8');
  writeFileSync(path, body.replace('"file":"a.test.ts"', '"file":"a.test.ts" '));
  assert.equal(lookupReceipt([trunk], prekey, 'a.test.ts', opts()), null, 'bytes that no longer hash to the name are tampered');
  writeFileSync(path, '{');
  assert.equal(lookupReceipt([trunk], prekey, 'a.test.ts', opts()), null, 'a corrupt receipt is a miss, never a crash');
  for (let i = 0; i < 10; i++) recordReceipt(trunk, prekey, { ...got.manifest, env: [['N', String(i)]] });
  assert.equal(readdirSync(join(trunk, 'v1', prekey)).filter((n) => n.endsWith('.json')).length, 8, 'only the newest eight are kept');
});

test('fail closed: writes outside scratch, shells and an unobserved node child leave the test with no receipt', (t) => {
  const root = makeTmp(t, 'obs-taint');
  put(root, {
    'w.test.ts': "import { writeFileSync } from 'node:fs'; writeFileSync('shared.txt', 'x');",
    's.test.ts': "import { execSync } from 'node:child_process'; execSync('true');",
    'k.test.ts': "import { spawnSync } from 'node:child_process'; spawnSync(process.execPath, ['-e', '0']);",
    'p.test.ts': "import { spawnSync } from 'node:child_process'; spawnSync('git', ['--version']);",
  });
  const reason = (file: string, viaExecArgv = false): string => {
    const { logs, env } = observe(t, root, file, {}, viaExecArgv);
    const got = aggregate(logs, { root, file, env });
    return got.ok ? 'CACHED' : got.reason;
  };
  assert.match(reason('w.test.ts'), /writes @\/shared\.txt outside its own scratch/);
  assert.match(reason('s.test.ts'), /a shell command/);
  assert.match(reason('p.test.ts'), /spawns git/);
  assert.equal(reason('k.test.ts'), 'CACHED', 'a node child that inherits NODE_OPTIONS keeps the recorder');
  assert.match(reason('k.test.ts', true), /node child process without the observer/, 'loaded by --import alone, a child would go unseen');
});

const log = (over: Partial<ObsLog>): ObsLog => ({
  pid: 10, ppid: 1, files: ['/r/a.test.ts'], io: new Map(), env: [], envAll: false, taints: [], kids: 0, tmp: [], connects: [], listens: [], dns: [], ...over,
});

test('aggregate refuses lost children, changed inputs, foreign peers and DNS, and keeps the test\'s own servers', () => {
  const o = { root: '/r', file: 'a.test.ts', env: new Map<string, string>() };
  const why = (logs: readonly ObsLog[]): string => { const got = aggregate(logs, o); return got.ok ? 'CACHED' : got.reason; };
  assert.match(why([]), /no observation log/);
  assert.match(why([log({ files: ['/r/b.test.ts'] })]), /no observation log/);
  assert.match(why([log({ kids: 1 })]), /node child left no log/);
  assert.equal(why([log({ kids: 1 }), log({ pid: 11, ppid: 10 })]), 'CACHED');
  assert.match(why([log({ io: new Map([['f\0/r/x.txt', 'CHANGED']]) })]), /@\/x\.txt changed during the run/);
  assert.match(why([log({ io: new Map([['f\0/r/x.txt', 'file:1']]) }), log({ pid: 11, io: new Map([['f\0/r/x.txt', 'file:2']]) })]), /changed during the run/,
    'two processes that saw two versions');
  assert.match(why([log({ connects: ['tcp:db.example.com:5432'] })]), /not its own server/);
  assert.match(why([log({ connects: ['tcp:127.0.0.1:5432'] })]), /not its own server/, 'a loopback port the tree did not open is shared state');
  assert.equal(why([log({ connects: ['tcp:127.0.0.1:4100'], listens: ['tcp:4100'] })]), 'CACHED');
  assert.equal(why([log({ connects: ['tcp:::1:4100'], listens: ['tcp:4100'] })]), 'CACHED');
  assert.match(why([log({ connects: ['unix:/run/shared.sock'] })]), /not its own socket/);
  assert.equal(why([log({ tmp: ['/tmp/own'], connects: ['unix:/tmp/own/s.sock'] })]), 'CACHED');
  assert.match(why([log({ dns: ['localhost', 'api.example.com'] })]), /looks up api\.example\.com/);
  assert.match(why([log({ taints: ['a worker thread'] })]), /worker thread/);
  const io = new Map([['g\0/r/src\0"*.ts"', 'glob:abc'], ['f\0/etc/hosts', 'file:h']]);
  const all = aggregate([log({ envAll: true, io })], { ...o, env: new Map([['A', '1']]) });
  assert.ok(all.ok);
  assert.equal(all.manifest.envAll, envDigest(new Map([['A', '1']])), 'an enumerated environment is keyed whole');
  assert.deepEqual(all.manifest.inputs.map(([k]) => k), ['f /etc/hosts', 'g @/src\0"*.ts"'], 'repo paths are portable, host paths absolute');
});

test('observation logs survive a kill mid-line and reject anything else that is not a fact', () => {
  const head = JSON.stringify({ h: { pid: 5, ppid: 4, files: ['/r/a.test.ts'] } });
  const good = parseObsLog(`${head}\n${JSON.stringify({ io: ['f\0/r/x', 'file:1'] })}\n{"e":"HOME"}\n{"io":["f\\u0000/r/y","fi`);
  assert.ok(good !== null);
  assert.deepEqual([...good.io.keys()], ['f\0/r/x'], 'the torn last line is a fact no code saw yet');
  assert.deepEqual(good.env, ['HOME']);
  assert.equal(parseObsLog(`${head}\nnot json\n{"e":"HOME"}\n`), null, 'a bad line in the middle voids the log');
  assert.equal(parseObsLog('{"e":"HOME"}\n'), null, 'a log without its header is no log');
});

test('manifestHolds fails fast: a known mismatch costs no disk read, and the test file is checked before the rest', () => {
  const m: Manifest = {
    file: 't.test.ts', inputs: [['f @/a.ts', 'file:a'], ['f @/b.ts', 'file:b'], ['f @/t.test.ts', 'file:t']], env: [['CI', '1']], envAll: null,
  };
  let reads = 0;
  const digest = (key: string): string => { reads++; return key === 'f @/t.test.ts' ? 'file:CHANGED' : `file:${key.slice(4, 5)}`; };
  const env = new Map([['CI', '1']]);
  assert.equal(manifestHolds(m, { root: '/r', env: new Map([['CI', '0']]), cur: new Map(), digest }), false);
  assert.equal(reads, 0, 'an env mismatch ends it before any disk read');
  assert.equal(manifestHolds(m, { root: '/r', env, cur: new Map([['f @/b.ts', 'file:other']]), digest }), false);
  assert.equal(reads, 0, 'an input this lookup already digested, and differs, ends it in memory');
  assert.equal(manifestHolds(m, { root: '/r', env, cur: new Map(), digest }), false);
  assert.equal(reads, 1, 'the edited test file is found first: the other inputs are never hashed');
  const cur = new Map<string, string>();
  const same = (key: string): string => { reads++; return `file:${key.slice(4, 5)}`; };
  reads = 0;
  const fresh: Manifest = { ...m, inputs: [['f @/a.ts', 'file:a'], ['f @/b.ts', 'file:b']] };
  assert.equal(manifestHolds(fresh, { root: '/r', env, cur, digest: same }), true);
  assert.equal(manifestHolds({ ...fresh, file: 'u.test.ts' }, { root: '/r', env, cur, digest: same }), true);
  assert.equal(reads, 2, 'one lookup pass hashes each shared input once');
});

test('digests are plain node:fs, identical on every platform, and receipts round-trip through the manifest parser', (t) => {
  const root = makeTmp(t, 'obs-digest');
  mkdirSync(join(root, 'd'));
  put(root, { 'd/x.txt': 'x' });
  assert.match(digestOf({ statSync: () => undefined, readFileSync: () => '', readdirSync: () => [] }, 'f', '/nope'), /^absent$/);
  assert.match(digestOf({ statSync: () => { throw new Error('EACCES'); }, readFileSync: () => '', readdirSync: () => [] }, 'f', '/x'), /^denied$/);
  const real = {
    statSync: (p: string) => ({ isFile: () => p.endsWith('.txt'), isDirectory: () => !p.endsWith('.txt'), isSocket: () => false, isFIFO: () => false }),
    readFileSync: () => 'x', readdirSync: () => [],
  };
  const elsewhere = digestOf({ ...real, readFileSync: () => Buffer.from('x') }, 'f', '/elsewhere/x.txt');
  assert.equal(digestOf(real, 'f', join(root, 'd/x.txt')), elsewhere, 'content, not path');
  assert.equal(digestOf(real, 'f', join(root, 'd')), 'dir');
  assert.equal(digestOf(real, 'l', join(root, 'd/x.txt')), 'notdir');
  const m: Manifest = { file: 'a.test.ts', inputs: [['f @/a', 'file:1']], env: [['X', null]], envAll: null };
  assert.deepEqual(parseManifest(JSON.parse(JSON.stringify(m))), m);
  assert.equal(parseManifest({ ...m, inputs: [['f @/a', null]] }), null, 'an input digest is never null');
  assert.equal(parseManifest({ ...m, envAll: 3 }), null);
});

test('siso observed-test skips a pass whose inputs hold, reruns on a changed byte, and the shadow audit catches a false skip', (t) => {
  const root = makeTmp(t, 'obs-cli'), store = join(root, '.out/observed-cas');
  put(root, {
    'src/data.txt': 'one',
    'a.test.ts': "import { readFileSync } from 'node:fs';\nif (readFileSync('src/data.txt', 'utf8') !== 'one') throw new Error('data changed');\n",
    'b.test.ts': "throw new Error('b is red');\n",
  });
  const run = (...argv: string[]): readonly [number, string] => {
    const out: string[] = [];
    return [observedTest(argv, root, (s) => { out.push(s); }), out.join('\n')];
  };
  const [first, said] = run('a.test.ts');
  assert.equal(first, 0, said);
  assert.match(said, /^ok a\.test\.ts: pass, receipt [0-9a-f]{12}$/m);
  assert.match(run('a.test.ts')[1], /^cached a\.test\.ts \(receipt [0-9a-f]{12}\)$/m, 'nothing it read changed: skipped');
  writeFileSync(join(root, 'src/data.txt'), 'two');
  const [red, why] = run('a.test.ts');
  assert.equal(red, 1, 'a byte it read changed: it runs, and fails');
  assert.match(why, /^FAIL a\.test\.ts: exit 1$/m);
  writeFileSync(join(root, 'src/data.txt'), 'one');
  assert.match(run('a.test.ts', '--shadow', 'head-sha', '--shadow-bps', '10000')[1], /shadow: 1 of 1 cached files ran fresh, all green/);

  // Planted false skip: a receipt that holds (it names only b's own bytes) for a test that is red when it really runs.
  const harness = sha256([OBSERVE_HOOK, join(import.meta.dirname, 'observed-cas.ts'), join(import.meta.dirname, 'observed-digest.ts')]
    .map((f) => sha256(readFileSync(f))).join('\n'));
  const own = digestOf(realIo, 'f', join(root, 'b.test.ts'));
  recordReceipt(store, prekeyOf({ file: 'b.test.ts', harness, flags: [] }), { file: 'b.test.ts', inputs: [['f @/b.test.ts', own]], env: [], envAll: null });
  assert.equal(run('b.test.ts')[0], 0, 'the cache alone trusts the receipt');
  const [audited, report] = run('b.test.ts', '--shadow', 'head-sha', '--shadow-bps', '10000');
  assert.equal(audited, 1, 'the shadow audit runs the sampled file fresh and turns the run red');
  assert.match(report, /shadow-canary: b\.test\.ts holds a verified receipt but fails fresh/);
  assert.equal(run('b.test.ts', '--shadow', 'head-sha', '--shadow-bps', '0')[0], 0, 'a 0 bps audit samples nothing');

  const bare = makeTmp(t, 'obs-cli-none');
  put(bare, { 'c.test.ts': "import { readFileSync } from 'node:fs'; readFileSync('c.test.ts');\n" });
  assert.equal(observedTest(['--no-record', '--store', 's', 'c.test.ts'], bare, () => undefined), 0);
  assert.deepEqual(readdirSync(bare), ['c.test.ts'], '--no-record writes no receipt');
  assert.equal(run()[0], 2, 'no files');
  assert.equal(run('a.test.ts', '--shadow-bps', '20000')[0], 2, 'bps past 10000');
  assert.equal(run('a.test.ts', '--bogus')[0], 2, 'an unknown flag');
});
