// siso-test, proved on throwaway repos: a cold run is green and the warm run starts nothing and is served from the cache;
// an edit re-runs exactly the files that read it (traced and graph mode); a planted red exits 1, is never stored and
// re-runs red; every child runs with TZ=UTC and without an inherited NODE_TEST_CONTEXT. Each gate is shown biting.
import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { childEnv, keygenCiSigner, parseEvents, runSuite, signSigV4, COMPILE_CACHE, FAST_START } from '../packages/testloop/index.ts';
import type { SuiteOptions, SuiteResult } from '../packages/testloop/index.ts';
import { mapBounded } from '../packages/contract/contract.api.ts';

const CLI = join(import.meta.dirname, '..', 'bin', 'siso-test.ts');
const REPORTER = join(import.meta.dirname, '..', 'packages', 'testloop', 'reporter.ts');
const bedrock = (): string => {
  const here = join(import.meta.dirname, '..');
  return here; // this repo: the tests run against the tree they sit in
};
const FTRACE = join(bedrock(), 'packages', 'deploy', 'ftrace.c');
const tmp = mkdtempSync(join(tmpdir(), 'speed-kb-test-'));
after(() => rmSync(tmp, { recursive: true, force: true }));
const ftraceDir = join(tmp, 'ftrace-build');

const WORK = "import { createHash } from 'node:crypto';\n"
  + "export function work(rounds: number): string {\n  let h = 'seed';\n"
        + "  for (let i = 0; i < rounds; i++) h = createHash('sha256').update(h).digest('hex');\n  return h;\n}\n";
const unit = (name: string, imports: string, body: string): string =>
  `import { test } from 'node:test';\nimport assert from 'node:assert/strict';\n${imports}\ntest('${name}', () => {\n${body}\n});\n`;
const BASE: Record<string, string> = {
  'package.json': JSON.stringify({ type: 'module', scripts: { test: 'node --test "test/*.test.ts"' } }),
  'src/a.ts': 'export const a = (n: number): number => n + 1;\n',
  'src/b.ts': 'export const b = (n: number): number => n * 2;\n',
  'src/work.ts': WORK,
  'test/a.test.ts': unit('a', "import { a } from '../src/a.ts';", '  assert.equal(a(1), 2);'),
  'test/b.test.ts': unit('b', "import { b } from '../src/b.ts';", '  assert.equal(b(2), 4);'),
  'test/ab.test.ts': unit('ab', "import { a } from '../src/a.ts';\nimport { b } from '../src/b.ts';", '  assert.equal(a(b(1)), 3);'),
  'test/env.test.ts': unit('env', '', "  assert.equal(process.env['TZ'], 'UTC');\n"
        + "  assert.equal(new Date(2026, 0, 1).getTimezoneOffset(), 0);\n  assert.equal(process.env['NODE_TEST_CONTEXT'], undefined);"),
};
let n = 0;
function fixture(edits: Record<string, string> = {}): string {
  const root = join(tmp, `repo${n++}`);
  for (const [p, s] of Object.entries({ ...BASE, ...edits })) {
    mkdirSync(dirname(join(root, p)), { recursive: true });
    writeFileSync(join(root, p), s);
  }
  return root;
}
const opts = (root: string, over: Partial<SuiteOptions> = {}): SuiteOptions => ({
  root, mode: 'cached', isolation: 'none', concurrency: 4, changed: false, base: 'HEAD',
    timeoutMs: 600_000, trace: 'auto', ftraceSrc: FTRACE, ftraceDir, ...over,
});
const status = (r: SuiteResult, s: string): string[] => r.files.filter((f) => f.status === s).map((f) => f.file);
type Ran = { code: number; stdout: string; stderr: string };
/** A child node process that never blocks the loop: the in-process store server of a neighbouring test keeps answering. */
const nodeRun = (args: readonly string[], o: { env: NodeJS.ProcessEnv; cwd?: string }): Promise<Ran> => new Promise((done) => {
  execFile(process.execPath, [...args], { encoding: 'utf8', env: o.env, maxBuffer: 64 << 20, ...(o.cwd === undefined ? {} : { cwd: o.cwd }) },
    (error, stdout, stderr) => done({ code: error === null ? 0 : typeof error.code === 'number' ? error.code : -1, stdout, stderr }));
});
const cli = async (root: string, args: string[] = [], env: NodeJS.ProcessEnv = childEnv(process.env)):
  Promise<{ code: number; json: SuiteResult & { processMs: number } }> => {
  const r = await nodeRun([CLI, '--repo', root, '--json', '--ftrace-src', FTRACE, '--ftrace-dir', ftraceDir, ...args], { env });
  return { code: r.code, json: JSON.parse(r.stdout || '{}') as SuiteResult & { processMs: number } };
};
const entries = (root: string): string[] => {
  const dir = join(root, '.out/test-cache/entries');
  return existsSync(dir) ? readdirSync(dir).map((f) => (JSON.parse(readFileSync(join(dir, f), 'utf8')) as { file: string }).file).toSorted() : [];
};

// What ran is counted, never timed: a busy machine once made the warm run only 5x faster and stopped a change that had nothing to do
// with it. The times are printed. It runs first and alone (top-level suites run in order), so that they mean something.
describe('siso-test: the warm-cache speedup', () => {
  it('a cold run is green and the warm run runs nothing and is served from the cache', async (t) => {
    const root = fixture({
      'test/a.test.ts': unit('a', "import { a } from '../src/a.ts';\nimport { work } from '../src/work.ts';",
        '  assert.equal(work(40_000).length, 64);\n  assert.equal(a(1), 2);'),
      'test/b.test.ts': unit('b', "import { b } from '../src/b.ts';\nimport { work } from '../src/work.ts';",
        '  assert.equal(work(40_000).length, 64);\n  assert.equal(b(2), 4);'),
      'test/ab.test.ts': unit('ab', "import { a } from '../src/a.ts';\nimport { b } from '../src/b.ts';\nimport { work } from '../src/work.ts';",
        '  assert.equal(work(40_000).length, 64);\n  assert.equal(a(b(1)), 3);'),
    });
    const cold = await runSuite(opts(root));
    assert.equal(cold.ok, true, JSON.stringify(cold.files, null, 1));
    assert.deepEqual([cold.counts.ran, cold.counts.cached, cold.counts.pass], [4, 0, 4]);
    assert.equal(cold.trace.mode, process.platform === 'linux' ? 'ftrace' : 'js-trace', cold.trace.why);
    const warm = await runSuite(opts(root));
    assert.deepEqual([warm.counts.ran, warm.counts.cached], [0, 4]);
    const ratio = cold.wallMs / Math.max(1, warm.wallMs);
    const cliWarm = await cli(root);
    t.diagnostic(`engine cold ${cold.wallMs} ms, warm ${warm.wallMs} ms (${ratio.toFixed(1)}x); CLI warm ${cliWarm.json.processMs} ms process wall`);
    assert.equal(cliWarm.code, 0);
    assert.equal(cliWarm.json.counts.cached, 4, 'the CLI serves the same verdicts');
  });
});

// Every test below builds its own fixture repo under `tmp` (or touches none), so the groups run side by side, at most
// SISO_INNER_JOBS at once; the long shared-store test overlaps the rest instead of preceding it.
const INNER_JOBS = Math.max(1, Math.floor(Number(process.env['SISO_INNER_JOBS'])) || Math.min(4, availableParallelism()));
function theCache(): void {
  describe('siso-test: the cache', { concurrency: Math.min(2, INNER_JOBS) }, () => {
    it('shares only verified greens across fresh machines and misses on each closure edit', async (t) => {
      const objects = new Map<string, Buffer>();
      const cfg = { endpoint: '', bucket: 'tests', accessKeyId: 'fixture-id', secretAccessKey: 'fixture-only' };
      let gets = 0, puts = 0, fault = '', edit = '';
      const server = createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', (chunk: Buffer) => chunks.push(chunk));
        req.on('end', () => {
          const path = req.url ?? '', bytes = Buffer.concat(chunks), stamp = String(req.headers['x-amz-date']);
          const at = new Date(stamp.replace(/^(....)(..)(..T..)(..)(..Z)$/, '$1-$2-$3:$4:$5'));
          assert.match(path, /^\/tests\/shared\/[\w/-]+\/[a-f0-9]{64}$/);
          const signed = signSigV4(cfg, req.method === 'PUT' ? 'PUT' : 'GET', path.slice('/tests/'.length), bytes, at);
          assert.equal(req.headers.authorization, signed.headers['authorization']);
          assert.equal(req.headers['x-amz-content-sha256'], signed.headers['x-amz-content-sha256']);
          if (req.method === 'PUT') {
            puts++;
            assert.ok(!bytes.includes(cfg.secretAccessKey) && !bytes.includes(cfg.accessKeyId) && !bytes.includes('test/'));
            objects.set(path, bytes);
            server.emit('stored');
            if (fault !== 'stall') res.end();
            return;
          }
          gets++;
          if (edit) writeFileSync(edit, 'b');
          const hit = objects.get(path);
          res.statusCode = fault === 'error' ? 503 : hit ? 200 : 404;
          if (fault === 'replay') { res.statusCode = 200; res.end(objects.values().next().value); }
          else res.end(fault === 'tamper' ? Buffer.from('corrupt') : hit);
        });
      });
      server.listen(0, '127.0.0.1');
      t.after(() => { server.close(); server.closeAllConnections(); });
      await once(server, 'listening');
      const address = server.address();
      assert.ok(address && typeof address !== 'string');
      cfg.endpoint = `http://127.0.0.1:${address.port}`;
      const signerDir = mkdtempSync(join(tmpdir(), 'siso-test-signer-'));
      t.after(() => rmSync(signerDir, { recursive: true, force: true }));
      const pair = keygenCiSigner('ci-1');
      const pubFile = join(signerDir, 'ci-signer.json');
      const privFile = join(signerDir, 'ci-signing-key.pem');
      writeFileSync(pubFile, pair.signerJson, 'utf8');
      writeFileSync(privFile, pair.privatePem, 'utf8');
      const env = { ...childEnv(process.env), SISO_R2_ENDPOINT: cfg.endpoint, SISO_R2_BUCKET: cfg.bucket, SISO_R2_PREFIX: 'shared',
        SISO_R2_ACCESS_KEY_ID: cfg.accessKeyId, SISO_R2_SECRET_ACCESS_KEY: cfg.secretAccessKey, SISO_R2_REGION: 'auto',
        SISO_CI_SIGNER_PUB_FILE: pubFile, SISO_CI_SIGNING_KEY_FILE: privFile, GITHUB_ACTIONS: 'true',
        GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/main' };
      const file = 'test/share.test.ts';
      const source = unit('share', "import { value } from '../src/value.ts';", 'assert.equal(value, 1);');
      const machine = (edits: Record<string, string> = {}): string => fixture({
        [file]: source, 'src/value.ts': "export { value } from './dep.ts';", 'src/dep.ts': 'export const value = 1;', ...edits,
      });
      const run = async (root: string, mode = 'cached', code = 0, extraEnv: NodeJS.ProcessEnv = {}): Promise<number> => {
        const args = [CLI, '--repo', root, '--json', '--ftrace-src', join(root, 'absent.c'), '--mode', mode, file];
        const before = puts;
        const runEnv = { ...env, ...extraEnv };
        const child = spawn(process.execPath, args, { env: runEnv, timeout: 10_000 });
        let out = '';
        child.stdout.on('data', (b: Buffer) => { out += b.toString(); });
        const [exit] = await once(child, 'close');
        assert.ok(!out.includes(cfg.secretAccessKey) && !out.includes(cfg.accessKeyId));
        assert.equal(exit, code, out);
        const cached = (JSON.parse(out) as SuiteResult).counts.cached;
        const expectsPublish = !code && !cached && puts === before && runEnv['GITHUB_EVENT_NAME'] !== 'pull_request';
        if (expectsPublish) await once(server, 'stored', { signal: AbortSignal.timeout(10_000) });
        return cached;
      };
      const b = machine();
      assert.equal(await run(machine()), 0);
      assert.equal(await run(b), 1, 'B reuses the green A published');
      assert.deepEqual([gets, puts], [2, 1]);
      assert.equal(await run(b), 1);
      assert.equal(gets, 2, 'a local hit needs no network');
      assert.equal(await run(b, 'cold'), 0);
      assert.equal(gets, 2, 'cold always executes');
      for (const path of [file, 'src/value.ts', 'src/dep.ts']) {
        const root = machine();
        writeFileSync(join(root, path), '\n// edited', { flag: 'a' });
        assert.equal(await run(root), 0, path);
      }
      const clean = unit(
        'env', '', "assert.equal(process.env['SISO_R2_SECRET_ACCESS_KEY'], undefined); assert.equal(process.env['SISO_CI_SIGNING_KEY_FILE'], undefined);",
      );
      assert.equal(await run(machine({ [file]: clean })), 0);
      const prPuts = puts;
      assert.equal(await run(machine({ 'src/dep.ts': 'export const value = 1; // pr-only' }), 'cached', 0, { GITHUB_EVENT_NAME: 'pull_request' }), 0);
      assert.equal(puts, prPuts, 'F05: pull_request runs must never publish to remote proof store');
      fault = 'replay';
      const greens = puts;
      assert.equal(await run(machine({ 'src/dep.ts': 'export const value = 2;' }), 'cached', 1), 0);
      assert.equal(puts, greens, 'a red must never be published');
      for (fault of ['tamper', 'error']) assert.equal(await run(machine()), 0, fault);
      fault = 'stall';
      assert.equal(await run(machine(), 'cold'), 0, 'CLI exits while the store withholds its PUT response');
      fault = '';
      const io = unit('io', "import { readFileSync } from 'node:fs';", "assert.equal(readFileSync('data', 'utf8'), 'a');");
      const traced = (data: string): string => machine({ [file]: io, data, '.git': `gitdir: ../worktrees/${n}` });
      assert.equal(await run(traced('a')), 0);
      assert.equal(await run(traced('a')), 1);
      assert.equal(await run(traced('b'), 'cached', 1), 0);
      const changing = traced('a');
      edit = join(changing, 'data');
      assert.equal(await run(changing, 'cached', 1), 0, 'tree changed while the GET was in flight');
    });
    it('cached and cold verdicts agree when an optional import appears and a file loses execute permission while an unchanged twin stays cached', async () => {
      const affected = ['test/optional.test.ts', 'test/mode.test.ts'];
      const files = [...affected, 'test/unchanged.test.ts'];
      const root = fixture({
        'test/optional.test.ts': unit('optional', "const n = await import('./maybe.ts').then(m => m.n, () => 1);", 'assert.equal(n, 1);'),
        'test/mode.test.ts': unit('mode', "import { statSync } from 'node:fs';", "assert.ok(statSync('run.sh').mode & 0o111);"),
        'test/unchanged.test.ts': unit('unchanged', '', 'assert.equal(1 + 1, 2);'),
        'run.sh': '#!/bin/sh\n',
      });
      const config = opts(root, { files, ftraceSrc: join(root, 'no-tracer.c') });
      chmodSync(join(root, 'run.sh'), 0o755);
      assert.equal((await runSuite(config)).ok, true);
      assert.equal((await runSuite(config)).counts.cached, 3);
      writeFileSync(join(root, 'test/maybe.ts'), 'export const n = 2;\n');
      chmodSync(join(root, 'run.sh'), 0o644);
      const cached = await runSuite(config), fresh = await runSuite({ ...config, mode: 'cold' });
      assert.deepEqual(status(fresh, 'fail').toSorted(), affected.toSorted());
      assert.deepEqual(status(cached, 'fail').toSorted(), affected.toSorted());
      assert.deepEqual(status(cached, 'cached'), ['test/unchanged.test.ts']);
    });
    it('the pure tier shares processes under ftrace: zero-I/O files run sharded, I/O files traced alone', async () => {
      const io = unit('io', "import { readFileSync } from 'node:fs';", "  assert.ok(readFileSync('src/a.ts', 'utf8'));");
      const root = fixture({ 'test/io.test.ts': io });
      const r = await runSuite(opts(root, { mode: 'cold', concurrency: 2 }));
      assert.equal(r.ok, true, JSON.stringify(r.files, null, 1));
      assert.equal(r.trace.mode, process.platform === 'linux' ? 'ftrace' : 'js-trace', r.trace.why);
      const dir = join(root, '.out/test-cache/entries');
      type Entry = { file: string; mode: string };
      const entry = (f: string): Entry => JSON.parse(readFileSync(join(dir, f), 'utf8')) as Entry;
      const modes = Object.fromEntries(readdirSync(dir).map(entry).map((e) => [e.file, e.mode]));
      const traced = 'trace';
      const pure = Object.fromEntries(['a', 'ab', 'b', 'env'].map((f) => [`test/${f}.test.ts`, 'graph']));
      assert.deepEqual(modes, { ...pure, 'test/io.test.ts': traced });
    });

    for (const trace of ['auto', 'off'] as const) {
      it(`an edit to src/a.ts re-runs exactly the two files that read it (trace=${trace})`, async () => {
        const root = fixture();
        assert.equal((await runSuite(opts(root, { trace }))).ok, true);
        writeFileSync(join(root, 'src/a.ts'), 'export const a = (n: number): number => 1 + n;\n');
        const r = await runSuite(opts(root, { trace }));
        assert.deepEqual(status(r, 'pass'), ['test/a.test.ts', 'test/ab.test.ts']);
        assert.deepEqual(status(r, 'cached'), ['test/b.test.ts', 'test/env.test.ts']);
        for (const f of r.files.filter((x) => x.status === 'pass')) assert.match(f.reason, /src\/a\.ts changed/);
      });
    }

    it('js-trace tracks exact node:fs reads without ftrace, stripComments survives // /* globs, and root before() isolates', async () => {
      const io = [
        "// routes /v3/* to app before /* block */",
        "import assert from 'node:assert/strict';",
        "import { readFileSync } from 'node:fs';",
        "import { test } from 'node:test';",
        "import { a } from '../src/a.ts';",
        "test('reads only a', () => { assert.ok(readFileSync('src/a.ts', 'utf8')); assert.equal(a(1), 2); });",
      ].join('\n') + '\n';
      const hooked = [
        "import assert from 'node:assert/strict';",
        "import { before, test } from 'node:test';",
        "let ok = false; before(() => { ok = true; });",
        "test('hooked', () => assert.equal(ok, true));",
      ].join('\n') + '\n';
      const root = fixture({ 'test/io.test.ts': io, 'test/hooked.test.ts': hooked });
      const cold = await runSuite(opts(root, { ftraceSrc: join(root, 'missing-ftrace.c') }));
      assert.equal(cold.ok, true, JSON.stringify(cold.files, null, 1));
      assert.equal(cold.trace.mode, 'js-trace');
      assert.equal(cold.files.find((f) => f.file === 'test/hooked.test.ts')?.isolation, 'process');
      writeFileSync(join(root, 'src/b.ts'), 'export const b = (n: number): number => n * 2;\n');
      const afterB = await runSuite(opts(root, { ftraceSrc: join(root, 'missing-ftrace.c') }));
      assert.equal(afterB.files.find((f) => f.file === 'test/io.test.ts')?.status, 'cached', 'editing unread src/b.ts must not bust js-traced test/io.test.ts');
      writeFileSync(join(root, 'src/a.ts'), 'export const a = (n: number): number => 1 + n;\n');
      const afterA = await runSuite(opts(root, { ftraceSrc: join(root, 'missing-ftrace.c') }));
      assert.equal(afterA.files.find((f) => f.file === 'test/io.test.ts')?.status, 'pass', 'editing read src/a.ts must re-run js-traced test/io.test.ts');
    });

    it('a planted failing assertion exits 1, is never stored, and re-runs red', async () => {
      const root = fixture();
      assert.equal((await cli(root)).code, 0);
      writeFileSync(join(root, 'test/b.test.ts'), BASE['test/b.test.ts']?.replace('b(2), 4', 'b(2), 5') ?? '');
      const red = await cli(root);
      assert.equal(red.code, 1);
      assert.deepEqual(red.json.files.filter((f) => f.status === 'fail').map((f) => f.file), ['test/b.test.ts']);
      assert.ok(!entries(root).includes('test/b.test.ts'), 'a red verdict reached the cache');
      const again = await cli(root);
      assert.equal(again.code, 1, 'the second run served a cached red as green');
      assert.equal(again.json.files.find((f) => f.file === 'test/b.test.ts')?.status, 'fail');
      assert.equal(again.json.counts.cached, 3);
    });
  });
}

function onlyGreenIsGreen(): void {
  describe('siso-test: only green is green', () => {
    it('a skipped test and a file with no test are red and never cached', async () => {
      const root = fixture({
        'test/skip.test.ts': "import { test } from 'node:test';\ntest('later', { skip: 'planted' }, () => {});\ntest('now', () => {});\n",
        'test/empty.test.ts': 'export const nothing = 0;\n',
      });
      const r = await runSuite(opts(root, { trace: 'off' }));
      assert.equal(r.ok, false);
      assert.deepEqual(status(r, 'fail'), ['test/empty.test.ts', 'test/skip.test.ts']);
      assert.match(r.files.find((f) => f.file === 'test/skip.test.ts')?.errors.join(' ') ?? '', /1 skipped/);
      assert.match(r.files.find((f) => f.file === 'test/empty.test.ts')?.errors.join(' ') ?? '', /vacuous green/);
      assert.deepEqual(entries(root), ['test/a.test.ts', 'test/ab.test.ts', 'test/b.test.ts', 'test/env.test.ts']);
    });
  });
}

function theEnvironment(): void {
  describe('siso-test: the environment', () => {
    it('pins TZ=UTC and strips an inherited NODE_TEST_CONTEXT in every child', async () => {
      const root = fixture();
      const r = await cli(root, ['--trace=off'], { ...childEnv(process.env), TZ: 'America/New_York', NODE_TEST_CONTEXT: 'child-v8' });
      assert.equal(r.code, 0, JSON.stringify(r.json.files?.filter((f) => f.status === 'fail')));
      assert.equal(r.json.files.find((f) => f.file === 'test/env.test.ts')?.counts?.pass, 1, 'env.test.ts asserts TZ and the missing context itself');
      const git = { GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'maintenance.auto', GIT_CONFIG_VALUE_0: 'false',
        GIT_CONFIG_KEY_1: 'gc.auto', GIT_CONFIG_VALUE_1: '0' };
      assert.deepEqual(childEnv({ TZ: 'Asia/Tokyo', NODE_TEST_CONTEXT: 'child-v8', KEEP: '1' }),
        { TZ: 'UTC', KEEP: '1', ...(FAST_START ? { NODE_OPTIONS: FAST_START } : {}), NODE_COMPILE_CACHE: COMPILE_CACHE, ...git });
      assert.equal(childEnv(childEnv({ NODE_OPTIONS: '--no-warnings' }))['NODE_OPTIONS'], `--no-warnings ${FAST_START}`.trim(), 'kept, appended once');
      assert.equal(childEnv({ NODE_COMPILE_CACHE: '/own' })['NODE_COMPILE_CACHE'], '/own', 'a caller\'s own compile cache wins');
      assert.equal(FAST_START === '', Number(process.versions.node.split('.')[0]) >= 24, 'Liftoff-only start on Node 22 alone');
      assert.equal(childEnv(childEnv({}))['GIT_CONFIG_COUNT'], '2', 'git config added once');
      const own = childEnv({ GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.pager', GIT_CONFIG_VALUE_0: 'cat' });
      assert.deepEqual([own['GIT_CONFIG_COUNT'], own['GIT_CONFIG_KEY_0'], own['GIT_CONFIG_KEY_2']], ['3', 'core.pager', 'gc.auto'],
        'a caller\'s own git config is kept');
      const env = childEnv({ PATH: process.env['PATH'] ?? '' });
      const read = spawnSync('git', ['config', '--get', 'maintenance.auto'], { encoding: 'utf8', env });
      assert.equal(read.stdout.trim(), 'false', 'the git a test runs sees it: a commit leaves no detached maintenance behind');
    });

    it('planted: without the strip, node --test inherits the context, exits 0 and reports nothing (the vacuous green it prevents)', async () => {
      const root = fixture();
      const events = join(root, 'events.ndjson');
      const r = await nodeRun(['--test', `--test-reporter=${REPORTER}`, `--test-reporter-destination=${events}`, 'test/env.test.ts'],
        { cwd: root, env: { ...process.env, NODE_TEST_CONTEXT: 'child-v8' } });
      assert.equal(r.code, 0);
      assert.equal(existsSync(events) ? parseEvents(readFileSync(events, 'utf8')).length : 0, 0);
    });
  });
}

function selection(): void {
  describe('siso-test: selection', () => {

    it('--changed runs only the files a git change reaches', async () => {
      const root = fixture();
      const git = (...args: string[]): void => {
        const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd: root, encoding: 'utf8' });
        assert.equal(r.status, 0, r.stderr);
      };
      git('init', '-q');
      git('add', '-A');
      git('commit', '-qm', 'base');
      writeFileSync(join(root, 'src/b.ts'), 'export const b = (n: number): number => n + n;\n');
      const r = await cli(root, ['--changed', '--trace=off']);
      assert.equal(r.code, 0);
      assert.deepEqual(r.json.files.filter((f) => f.status === 'pass').map((f) => f.file), ['test/ab.test.ts', 'test/b.test.ts']);
      assert.equal(r.json.counts.unaffected, 2);
      git('add', '-A');
      git('commit', '-qm', 'b');
      const base = JSON.parse(BASE['package.json'] ?? '{}') as Record<string, unknown>;
      const pkg = (extra: Record<string, unknown>): void => writeFileSync(join(root, 'package.json'), JSON.stringify({ ...base, ...extra }));
      pkg({ version: '9.9.9', scripts: { test: 'node --test "test/*.test.ts"', other: 'true' } });
      assert.equal((await cli(root, ['--changed', '--trace=off'])).json.counts.ran, 0, 'a version or script edit re-runs nothing');
      pkg({ devDependencies: { x: '1.0.0' } });
      assert.equal((await cli(root, ['--changed', '--trace=off'])).json.counts.ran, 4, 'a dependency edit re-runs every file');
    });

    it('usage errors exit 2 and print the usage line', async () => {
      const bad = [['--mode=warm'], ['--concurrency=0'], ['--repo', join(tmp, 'missing')], ['--isolation=threads']];
      const runs = await mapBounded(bad, INNER_JOBS, (args) => nodeRun([CLI, ...args], { env: childEnv(process.env) }));
      for (const [i, r] of runs.entries()) assert.equal(r.code, 2, `${(bad[i] ?? []).join(' ')}: ${r.stderr}`);
    });
  });
}

function barrelIsolation(): void {
  describe("siso-test: barrel isolation and lazy service-daemon", () => {

    it("--service-daemon boots lazily on cold run, injects env, stops cleanly on SIGTERM, and skips boot on warm cache hits", async () => {
      const root = fixture({
        "daemon.ts": [
          "import { appendFileSync } from \x27node:fs\x27;",
          "import { join } from \x27node:path\x27;",
          "const log = join(process.cwd(), \x27daemon.log\x27);",
          "appendFileSync(log, \x27boot\\n\x27);",
          "process.stdout.write(JSON.stringify({ socket: \x27/tmp/fake-pool-\x27 + process.pid + \x27.sock\x27 }) + \x27\\n\x27);",
          "process.once(\x27SIGTERM\x27, () => { appendFileSync(log, \x27stop\\n\x27); process.exit(0); });",
          "setInterval(() => {}, 10_000);",
        ].join("\n") + "\n",
        "test/a.test.ts": unit("a", "", "  assert.match(process.env[\x27DEMO_POOL_SOCK\x27] ?? \x27\x27, /fake-pool-/);"),
      });
      const cold = await runSuite(opts(root, { files: ["test/a.test.ts"], trace: "off", serviceDaemon: "daemon.ts", serviceEnv: "DEMO_POOL_SOCK" }));
      assert.equal(cold.ok, true, JSON.stringify(cold.files));
      assert.equal(readFileSync(join(root, "daemon.log"), "utf8"), "boot\nstop\n");
      const warm = await runSuite(opts(root, { files: ["test/a.test.ts"], trace: "off", serviceDaemon: "daemon.ts", serviceEnv: "DEMO_POOL_SOCK" }));
      assert.equal(warm.ok, true);
      assert.equal(warm.counts.cached, 1);
      assert.equal(readFileSync(join(root, "daemon.log"), "utf8"), "boot\nstop\n", "warm cache hit must not boot service daemon");
    });
  });
}

describe('siso-test', { concurrency: INNER_JOBS }, () => {
  theCache();
  onlyGreenIsGreen();
  theEnvironment();
  selection();
  barrelIsolation();
});
