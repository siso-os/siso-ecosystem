// siso-test, proved on throwaway repos: a cold run is green and the warm run is served from the cache >= 10x faster;
// an edit re-runs exactly the files that read it (traced and graph mode); a planted red exits 1, is never stored and
// re-runs red; every child runs with TZ=UTC and without an inherited NODE_TEST_CONTEXT. Each gate is shown biting.
import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  attribute, childEnv, classify, editedDuringRun, globRx, invoke, keygenCiSigner, loadMemory, lpt, makeGraph, nestedTracer, parseEvents, parseMemory,
  prepareTracer, runSuite, saltOf, saveMemory, signSigV4, COMPILE_CACHE, FAST_START, HOST, lookup, openHashes, store,
} from '../packages/testloop/index.ts';
import type { FileReport, SuiteOptions, SuiteResult } from '../packages/testloop/index.ts';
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

// Timed: cold vs warm wall clock. It runs first and alone (top-level suites run in order), before the concurrent groups
// below, so no neighbour's load skews the ratio: the position it held when the whole file ran serially.
describe('siso-test: the warm-cache speedup', () => {
  it('a cold run is green and the warm run is served from the cache at least 10x faster', async (t) => {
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
    assert.ok(ratio >= 10, `warm ${warm.wallMs} ms is not 10x under cold ${cold.wallMs} ms`);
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

    it('the node version, an env value the test reads and the isolation mode are all in the salt', () => {
      const parts = { file: 'test/a.test.ts', runner: 'r', isolation: 'none', timeoutMs: 1, manifests: 'm', env: ['CRUCIBLE_REPO'] };
      const host = { node: 'v22.23.5', arch: 'arm64', os: 'linux', envValues: (k: string): string | undefined => (k === 'CRUCIBLE_REPO' ? '/a' : undefined) };
      const base = saltOf(parts, host);
      assert.notEqual(saltOf(parts, { ...host, node: 'v22.23.6' }), base, 'a new node version must re-run every file');
      assert.notEqual(saltOf(parts, { ...host, envValues: () => '/b' }), base);
      assert.notEqual(saltOf({ ...parts, isolation: 'process' }, host), base);
      assert.equal(saltOf(parts, host), base, 'the salt is deterministic');
      const ctx = { ...parts, env: ['NODE_TEST_CONTEXT', 'TZ'] };
      assert.equal(saltOf(ctx), saltOf(ctx, { ...HOST, envValues: (k) => ({ TZ: 'UTC' } as Record<string, string>)[k] }),
        'the salt hashes the env the child gets (TZ=UTC, no NODE_TEST_CONTEXT), not the runner\'s own');
    });

    it('an input edited or deleted while its test ran blocks the store; a stat\'ed directory and generated output do not', () => {
      const root = fixture({ '.out/report.json': '{}', 'src/gone.ts': 'export {};\n' });
      const ctime = (p: string): number => statSync(join(root, p)).ctimeMs;
      const edited = (path: string, kind: 'O' | 'S' | 'D' | 'T', startedAt: number): string[] => editedDuringRun(root, [{ path, kind }], startedAt);
      assert.deepEqual(edited('src/a.ts', 'O', ctime('src/a.ts') - 1), ['src/a.ts'], 'a ctime after the spawn blocks the store');
      assert.deepEqual(edited('src/a.ts', 'O', ctime('src/a.ts') + 1), [], 'an edit saved before the spawn does not');
      assert.deepEqual(edited('.out/report.json', 'O', ctime('.out/report.json') - 1), [], 'generated output is exempt');
      assert.deepEqual(edited('.', 'T', 0), []);
      rmSync(join(root, 'src/gone.ts'));
      const moved = ctime('src') - 1;
      assert.deepEqual(edited('src/gone.ts', 'O', moved), ['src/gone.ts'], 'deleted mid-run: the run saw it, the state would say missing');
      assert.deepEqual(edited('src/gone.ts', 'O', ctime('src') + 1), [], 'missing before the spawn');
      assert.deepEqual(edited('src', 'S', moved), [], 'a stat\'ed directory\'s state is "a directory", not its entries');
      assert.deepEqual(edited('src', 'D', moved), ['src'], 'a listed directory\'s entries are its state');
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

    it('attribution: an unattributed failure or a silent non-zero exit turns every file of the shard red', () => {
      const inv = { files: ['t/a.test.ts', 't/b.test.ts'], isolation: 'none' as const };
      const ok = parseEvents(['{"t":"pass","file":"/r/t/a.test.ts","name":"a","nesting":0,"ms":2}',
        '{"t":"pass","file":"/r/t/b.test.ts","name":"b","nesting":0,"ms":3}'].join('\n'));
      assert.deepEqual(attribute(inv, '/r', ok, { code: 0, signal: null, timedOut: false }, 9).map((x) => x.ok), [true, true]);
      assert.deepEqual(attribute(inv, '/r', ok, { code: 1, signal: null, timedOut: false }, 9).map((x) => x.ok), [false, false]);
      const orphan = [...ok, ...parseEvents('{"t":"fail","file":"","name":"<root>","nesting":0,"ms":1,"msg":"uncaught"}')];
      assert.deepEqual(attribute(inv, '/r', orphan, { code: 1, signal: null, timedOut: false }, 9).map((x) => x.ok), [false, false]);
      assert.deepEqual(attribute(inv, '/r', ok, { code: null, signal: 'SIGKILL', timedOut: true }, 9).map((x) => x.ok), [false, false]);
      // A custom assertion message keeps node's diff: the red names what differed, not only the message.
      const msg = "cfg.json\n+ actual - expected\n\n+ [\n+   'import/no-cycle'\n+ ]\n- []\n";
      const diff = parseEvents(JSON.stringify({ t: 'fail', file: '/r/t/a.test.ts', name: 'live', nesting: 1, ms: 1, msg }));
      const shown = attribute(inv, '/r', [...ok, ...diff], { code: 1, signal: null, timedOut: false }, 9)[0]?.errors.join('') ?? '';
      assert.match(shown, /^live: cfg\.json \| \+ actual - expected \+ \[ \+ 'import\/no-cycle' \+ \] - \[\]$/);
    });
  });
}

function tracersDoNotNest(): void {
  describe('siso-test: tracers do not nest', () => {
    it('a nested traced run is void and falls back to the whole tree, including on the next run', async () => {
      const tracer = prepareTracer(FTRACE, ftraceDir, mkdtempSync(join(tmp, 'smoke-')));
      if (!('bin' in tracer)) {
        assert.notEqual(process.platform, 'linux', `ftrace must work on Linux: ${tracer.error}`);
        return;
      }
      const nest = unit('nest', "import { spawnSync } from 'node:child_process';\nimport { mkdtempSync, readFileSync, rmSync } from 'node:fs';\n"
          + "import { tmpdir } from 'node:os';\nimport { join } from 'node:path';",
        `  const dir = mkdtempSync(join(tmpdir(), 'speed-kb-nest-'));\n`
        + `  const r = spawnSync(${JSON.stringify(tracer.bin)}, [join(dir, 't'), process.execPath, '-e', '0']);\n`
        + "  const text = readFileSync(join(dir, 't'), 'utf8');\n  rmSync(dir, { recursive: true, force: true });\n"
          + "  assert.equal(r.status, 0);\n  assert.ok(text.includes(process.execPath));");
      const root = fixture({ 'test/nest.test.ts': nest });
      const planted = await invoke({ files: ['test/nest.test.ts'], isolation: 'process' },
        { root, reporter: REPORTER, timeoutMs: 60_000, tracer: tracer.bin, scratch: mkdtempSync(join(tmp, 'inv-')) });
      assert.equal(planted.results[0]?.ok, false, 'the same file is red when its tool runs under the outer tracer');
      assert.equal(nestedTracer(planted.trace ?? ''), tracer.bin);

      const first = await runSuite(opts(root));
      const row = (r: SuiteResult): FileReport | undefined => r.files.find((f) => f.file === 'test/nest.test.ts');
      assert.equal(first.ok, true, JSON.stringify(row(first)));
      assert.match(row(first)?.reason ?? '', /ran untraced: it execs \S+\/ftrace itself, and tracers do not nest/);
      assert.equal(loadMemory(join(root, '.out/test-cache')).untraced.get('test/nest.test.ts'), tracer.bin);
      writeFileSync(join(root, 'src/b.ts'), 'export const b = (n: number): number => 2 * n;\n');
      const second = await runSuite(opts(root));
      assert.match(row(second)?.reason ?? '', /^\S+ changed; untraced: it execs /, 'keyed on the whole tree, and run untraced at once');
      assert.equal(row(second)?.status, 'pass');
      assert.equal(second.files.find((f) => f.file === 'test/a.test.ts')?.status, 'cached', 'traced files keep their exact keys');
    });

    it('only an exec of the tracer counts, not of strace or gdb', () => {
      assert.equal(nestedTracer('O /r/a.ts\nX /usr/bin/strace\nX /usr/bin/gdb\nX /opt/tools/ftrace\n'), '/opt/tools/ftrace');
      assert.equal(nestedTracer('O /opt/ftrace\nX /opt/ftracer\nS /opt/ftrace\n'), null);
    });

    it('the run memory round-trips and a malformed file reads as empty, never as a verdict', () => {
      const dir = join(tmp, 'memory');
      saveMemory(dir, { timings: new Map([['b.test.ts', 2], ['a.test.ts', 1]]), untraced: new Map([['a.test.ts', '/x/ftrace']]) });
      const m = loadMemory(dir);
      assert.deepEqual([[...m.timings], [...m.untraced]], [[['a.test.ts', 1], ['b.test.ts', 2]], [['a.test.ts', '/x/ftrace']]]);
      assert.deepEqual(parseMemory({ schema: 'siso.test-memory/0', timings: { a: 1 } }).timings.size, 0);
      assert.deepEqual(parseMemory('nope').untraced.size, 0);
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
    it('isolation: @isolated, spawning and process-wide writes keep their own process; pure files share one', () => {
      const root = fixture({
        'test/marked.test.ts': `// @isolated: binds a port\n${unit('m', '', '  assert.ok(true);')}`,
        'test/spawn.test.ts': unit('s', "import { spawnSync } from 'node:child_process';", "  assert.equal(spawnSync('true').status, 0);"),
        'test/cwd.test.ts': unit('c', "import { helper } from '../src/helper.ts';", '  assert.ok(helper());'),
        'src/helper.ts': "export const helper = (): boolean => { process.chdir('/'); return true; };\n",
      });
      const g = makeGraph(root);
      assert.equal(classify(g, 'test/a.test.ts').isolation, 'none');
      assert.match(classify(g, 'test/marked.test.ts').why.join(), /marked @isolated/);
      assert.match(classify(g, 'test/spawn.test.ts').why.join(), /spawns processes/);
      assert.match(classify(g, 'test/cwd.test.ts').why.join(), /src\/helper\.ts:1 changes process\.cwd\(\)/);
    });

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

    it('globs keep node --test semantics: ** crosses directories, never into dot directories it does not name', () => {
      const rx = globRx('packages/**/*.test.ts');
      assert.ok(rx.test('packages/a/b/c.test.ts') && rx.test('packages/c.test.ts'));
      assert.ok(!rx.test('packages/.hidden/c.test.ts') && !rx.test('packages/a/c.test.tsx'));
      assert.ok(globRx('.agents/**/*.test.ts').test('.agents/hooks/hooks.test.ts'));
      assert.ok(!globRx('test/*.test.ts').test('test/crucible/acme.test.ts'));
    });

    it('LPT packs the longest file first into the lightest shard', () => {
      const w: Record<string, number> = { a: 9, b: 5, c: 4, d: 3, e: 1 };
      assert.deepEqual(lpt(Object.keys(w), (k) => w[k] ?? 0, 2), [['a', 'd'], ['b', 'c', 'e']],
        'a|b, c joins b (5 < 9), d breaks the 9-9 tie to the first shard, e to b+c');
    });

    it('export-aware barrel resolution: pure contract.api.ts importers stay pure while readJsonFile/readJsonOrNull importers stay tainted', () => {
      const repo = makeGraph(bedrock());
      assert.equal(repo.closure('packages/contract/parse.test.ts').io, null, 'pure parseActorId importer from contract.api.ts stays pure');
      assert.equal(repo.closure('packages/think/locator.test.ts').io, null, 'pure parseJson importer from contract.api.ts stays pure');
      const root = fixture({
        'src/pure.ts': 'export const double = (n: number): number => n * 2;\n',
        'src/io-mod.ts': "import { readFileSync } from 'node:fs';\nexport const slurp = (p: string): string => readFileSync(p, 'utf8');\n",
        'src/barrel.ts': "export { double } from './pure.ts';\nexport { slurp } from './io-mod.ts';\n",
        'test/pure-barrel.test.ts': unit('pb', "import { double } from '../src/barrel.ts';", '  assert.equal(double(3), 6);'),
        'test/io-barrel.test.ts': unit('ib', "import { slurp } from '../src/barrel.ts';", "  assert.ok(slurp('src/pure.ts'));"),
        'test/ns-barrel.test.ts': unit('nb', "import * as b from '../src/barrel.ts';", '  assert.equal(b.double(3), 6);'),
      });
      const g = makeGraph(root);
      const pure = g.closure('test/pure-barrel.test.ts');
      assert.equal(pure.io, null, 'importing only pure symbol from barrel must not inherit sibling node:fs taint');
      assert.ok(pure.files.includes('src/io-mod.ts'), 'runtime load closure keeps barrel siblings for sound cache invalidation');
      assert.match(g.closure('test/io-barrel.test.ts').io ?? '', /src\/io-mod\.ts:1 imports node:fs/);
      assert.match(g.closure('test/ns-barrel.test.ts').io ?? '', /src\/io-mod\.ts:1 imports node:fs/);
    });

    it('usage errors exit 2 and print the usage line', async () => {
      const bad = [['--mode=warm'], ['--concurrency=0'], ['--repo', join(tmp, 'missing')], ['--isolation=threads']];
      const runs = await mapBounded(bad, INNER_JOBS, (args) => nodeRun([CLI, ...args], { env: childEnv(process.env) }));
      for (const [i, r] of runs.entries()) assert.equal(r.code, 2, `${(bad[i] ?? []).join(' ')}: ${r.stderr}`);
    });
  });
}

function saltByValue(): void {
  describe('T1 boundary: the cache salt is compared by value', () => {
    it('an entry stored under salt aaaa misses for bbbb (same length) and hits for aaaa', () => {
      const root = mkdtempSync(join(tmpdir(), 'siso-test-salt-'));
      try {
        writeFileSync(join(root, 'a.test.ts'), 'export {};\n');
        const cacheDir = join(root, '.out', 'test-cache');
        const hashes = openHashes(root, join(cacheDir, 'stamps.json'));
        store(cacheDir, root, { file: 'a.test.ts', salt: 'aaaa', mode: 'graph', inputs: [{ path: 'a.test.ts', kind: 'O' }], ms: 1, tests: 1 }, hashes);
        assert.equal(lookup(cacheDir, root, 'a.test.ts', 'aaaa', hashes).hit, true);
        const miss = lookup(cacheDir, root, 'a.test.ts', 'bbbb', hashes);
        assert.equal(miss.hit, false);
        assert.match(miss.hit ? '' : miss.reason, /node, runner, flags, manifests or env changed/);
        assert.equal(lookup(cacheDir, root, 'a.test.ts', 'aaaaa', hashes).hit, false);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  });
}

function barrelIsolation(): void {
  describe("siso-test: barrel isolation and lazy service-daemon", () => {
    it("barrel-pruned isolation: pure import through a mixed barrel stays isolation=none while spawner import stays isolation=process", () => {
      const root = fixture({
        "src/pure.ts": "export const add = (x: number): number => x + 1;\n",
        "src/spawner.ts": "import { spawnSync } from \x27node:child_process\x27;\nexport const run = (): number => spawnSync(\x27true\x27).status ?? 1;\n",
        "src/barrel.ts": "export { add } from \x27./pure.ts\x27;\nexport { run } from \x27./spawner.ts\x27;\n",
        "test/pure-barrel.test.ts": unit("pb", "import { add } from \x27../src/barrel.ts\x27;", "  assert.equal(add(1), 2);"),
        "test/spawn-barrel.test.ts": unit("sb", "import { run } from \x27../src/barrel.ts\x27;", "  assert.equal(typeof run, \x27function\x27);"),
      });
      const g = makeGraph(root);
      assert.equal(classify(g, "test/pure-barrel.test.ts").isolation, "none");
      assert.equal(classify(g, "test/spawn-barrel.test.ts").isolation, "process");
    });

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
  tracersDoNotNest();
  theEnvironment();
  selection();
  saltByValue();
  barrelIsolation();
});
