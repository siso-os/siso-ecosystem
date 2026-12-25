// siso-test's rules, each called by itself: what a verdict is keyed by, which files may share a process, what turns a run red. No process starts
// here; siso-test-runs.test.ts proves the whole runner on throwaway repos.
import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  attribute, classify, editedDuringRun, globRx, invoke, loadMemory, lpt, makeGraph, nestedTracer, parseEvents,
  parseMemory, prepareTracer, runSuite, saltOf, saveMemory, sharesProcess, HOST, lookup, openHashes, store,
} from '../packages/testloop/index.ts';
import type { FileReport, SuiteOptions, SuiteResult } from '../packages/testloop/index.ts';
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

// Every test below builds its own fixture repo under `tmp` (or touches none), so the groups run side by side, at most
// SISO_INNER_JOBS at once; the long shared-store test overlaps the rest instead of preceding it.
const INNER_JOBS = Math.max(1, Math.floor(Number(process.env['SISO_INNER_JOBS'])) || Math.min(4, availableParallelism()));
function theCache(): void {
  describe('siso-test: the cache', { concurrency: Math.min(2, INNER_JOBS) }, () => {
    it('the pure tier: a traced file shares a process only when it is shareable and reads nothing', () => {
      const shares = (['none', 'process'] as const).flatMap((kind) => [null, 'src/a.ts:1 reads']
        .map((io) => [true, false].map((traced) => sharesProcess(kind, io, traced))));
      assert.deepEqual(shares, [[true, true], [false, true], [false, true], [false, true]]);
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

    it('a skipped or todo test, a file with none and a file that never reported are red, whatever node says', () => {
      const inv = { files: ['t/a.test.ts', 't/b.test.ts'], isolation: 'none' as const }, clean = { code: 0, signal: null, timedOut: false };
      const pass = (f: string): string => JSON.stringify({ t: 'pass', file: `/r/t/${f}.test.ts`, name: f, nesting: 0, ms: 1 });
      const second = (name: string, mark = 'plain'): string => JSON.stringify({ t: 'pass', file: '/r/t/b.test.ts', name, nesting: 0, ms: 1, [mark]: true });
      const errors = (...lines: string[]): (readonly string[])[] => attribute(inv, '/r', parseEvents(lines.join('\n')), clean, 9).map((x) => x.errors);
      assert.deepEqual(errors(pass('a'), pass('b'), second('later', 'skip')), [[], ['1 skipped, 0 todo: not a clean green']]);
      assert.deepEqual(errors(pass('a'), pass('b'), second('later', 'todo')), [[], ['0 skipped, 1 todo: not a clean green']]);
      assert.deepEqual(errors(pass('a')), [[], ['no result reported for this file']]);
      assert.deepEqual(errors(pass('a'), second('t/b.test.ts')), [[], ['no test registered: a vacuous green is red']]);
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
  });
}

describe('siso-test', { concurrency: INNER_JOBS }, () => {
  theCache();
  onlyGreenIsGreen();
  tracersDoNotNest();
  selection();
  saltByValue();
  barrelIsolation();
});
