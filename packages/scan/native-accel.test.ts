import assert from 'node:assert/strict';
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { basename, delimiter, dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { isRecord, parseJson, sha256 } from '../contract/contract.api.ts';
import { nativeTools, resolveNativeBinary } from '../host/native-bin.api.ts';
import { fakeBin, makeTmp, must, put, runTs } from '../../test-support/harness.ts';
import {
  benchmarkNativeParity, NATIVE_ACCEL_TOOLS, NativeToolError, probeNativeCapabilities, resolveNativeTool, runNativeOrFallback,
  type NativeAccelTool, type NativeFound, type NativeResolution, type NativeRun, type NativeTelemetry,
} from './index.ts';

const TOOLS = Object.keys(NATIVE_ACCEL_TOOLS) as NativeAccelTool[], HERE = `-${process.platform}-${process.arch}`;
/** A script that answers --version as the crates do: siso-seam-xray says it, the others refuse the option in their own name, exit 2. */
const crateLike = (tool: string, body: string, version?: string): string => `if [ "$1" = --version ]; then ${version === undefined
  ? `echo "${tool}: unknown option --version" >&2; exit 2` : `echo "${tool} ${version}"; exit 0`}; fi\n${body}`;
const SAYS = 'printf \'{"files":3,"findings":[]}\'';

/** A machine of its own: a home, a checkout with the crate's source, a PATH that has only sh's folders. */
function machine(t: TestContext) {
  const dir = makeTmp(t, 'native-accel'), home = join(dir, 'home'), repoRoot = join(dir, 'repo');
  const env: NodeJS.ProcessEnv = { PATH: '/usr/bin:/bin' };
  for (const tool of TOOLS) {
    put(join(repoRoot, 'crates', tool), { 'Cargo.toml': `[package]\nname = "${tool}"\nversion = "0.1.0"\n`, 'src/main.rs': 'fn main() {}\n' });
  }
  const pin = (path: string): void => { appendFileSync(join(dirname(path), 'checksums.sha256'), `${sha256(readFileSync(path))}  ${basename(path)}\n`); };
  return { dir, home, repoRoot, env, pin, at: { home, repoRoot, env } };
}
const found = (r: NativeResolution): NativeFound => { assert.ok(r.found, r.found ? '' : r.reason); return r; };
const broken = (what: RegExp) => (e: unknown): boolean => { assert.ok(e instanceof NativeToolError, String(e)); assert.match(e.message, what); return true; };
const count = (stdout: string): number => {
  const v = parseJson(stdout);
  if (!isRecord(v) || typeof v['files'] !== 'number') throw new Error('no files in it');
  return v['files'];
};

test('every tool is found in each place, in this order: named, variable, folder, caches, cargo, PATH', (t) => {
  const m = machine(t), tool = 'siso-sqlcheck', script = crateLike(tool, SAYS), onPath = join(m.dir, 'path');
  const env = { ...m.env, PATH: [onPath, '/usr/bin', '/bin'].join(delimiter) }, at = { ...m.at, env };
  const path = fakeBin(onPath, tool, script);
  m.pin(path);
  assert.deepEqual([found(resolveNativeTool(tool, at)).path, found(resolveNativeTool(tool, at)).trust], [path, 'pinned']);
  const cargo = fakeBin(join(m.repoRoot, 'crates', tool, 'target/release'), tool, script);
  assert.deepEqual([found(resolveNativeTool(tool, at)).path, found(resolveNativeTool(tool, at)).trust], [cargo, 'built']);
  for (const cache of ['siso-ecosystem/bin', 'siso/native']) {
    const kept = fakeBin(join(m.home, '.cache', cache), tool + HERE, script);
    m.pin(kept);
    assert.equal(found(resolveNativeTool(tool, at)).path, kept);
  }
  const folder = fakeBin(join(m.dir, 'folder'), tool, script);
  m.pin(folder);
  assert.equal(found(resolveNativeTool(tool, { ...at, env: { ...env, SISO_NATIVE_BIN_DIR: dirname(folder) } })).path, folder);
  const chosen = fakeBin(join(m.dir, 'chosen'), 'mine', script), first = fakeBin(join(m.dir, 'first'), 'mine', script);
  const byName = { ...env, SISO_NATIVE_BIN_DIR: dirname(folder), [NATIVE_ACCEL_TOOLS[tool]]: chosen };
  const mine = found(resolveNativeTool(tool, { ...at, env: byName }));
  assert.deepEqual([mine.path, mine.trust], [chosen, 'named']);
  assert.equal(found(resolveNativeTool(tool, { ...at, env: byName, binary: first })).path, first);
});

test('a folder that is named stands in for the caches; without the tool in it cargo and PATH are asked', (t) => {
  const m = machine(t), tool = 'siso-leak-scan', empty = join(m.dir, 'empty');
  mkdirSync(empty);
  m.pin(fakeBin(join(m.home, '.cache/siso/native'), tool, crateLike(tool, SAYS)));
  const r = resolveNativeTool(tool, { ...m.at, env: { ...m.env, SISO_NATIVE_BIN_DIR: empty } });
  assert.ok(!r.found);
  assert.match(r.reason, /no binary in .*empty, crates\/siso-leak-scan\/target\/release or PATH/);
});

test('it agrees with the resolver of packages/host: the same variables, the same list of digests, the same refusal', (t) => {
  for (const tool of TOOLS) {
    assert.ok(nativeTools.includes(tool), tool);
    const m = machine(t), named = fakeBin(join(m.dir, 'named'), tool, crateLike(tool, SAYS)), env = { ...m.env, [NATIVE_ACCEL_TOOLS[tool]]: named };
    assert.deepEqual([resolveNativeBinary(tool, { env }), found(resolveNativeTool(tool, { ...m.at, env })).path], [named, named]);
    const cacheDir = join(m.home, '.cache/siso-ecosystem/bin'), kept = fakeBin(cacheDir, tool + HERE, crateLike(tool, SAYS));
    m.pin(kept);
    const host = { env: m.env, cacheDir, repoRoot: m.repoRoot };
    assert.deepEqual([resolveNativeBinary(tool, host), found(resolveNativeTool(tool, m.at)).path], [kept, kept]);
    appendFileSync(kept, '# one byte more\n');
    assert.throws(() => resolveNativeBinary(tool, host), /SHA-256 mismatch/);
    assert.throws(() => resolveNativeTool(tool, m.at), broken(/SHA-256 mismatch/));
    const off = { ...m.env, SISO_NATIVE_OFF: '1' };
    assert.deepEqual([resolveNativeBinary(tool, { ...host, env: off }), resolveNativeTool(tool, { ...m.at, env: off })],
      [null, { found: false, tool, reason: 'SISO_NATIVE_OFF is 1' }]);
  }
});

test('PLANTED: a binary that is there and wrong throws, and no later place is tried in its stead', (t) => {
  const tool = 'siso-seam-xray', good = crateLike(tool, SAYS, '0.1.0');
  const cases: readonly (readonly [string, RegExp, (kept: string, m: ReturnType<typeof machine>) => void])[] = [
    ['not executable', /is not executable/, (kept) => { chmodSync(kept, 0o644); }],
    ['bytes cut off', /SHA-256 mismatch/, (kept) => { writeFileSync(kept, readFileSync(kept).subarray(0, 40)); }],
    ['the list does not name it', /names siso-seam-xray\S* 0 times/, (kept) => { writeFileSync(join(dirname(kept), 'checksums.sha256'), '# none\n'); }],
    ['the list names it twice', /names siso-seam-xray\S* 2 times/, (kept, m) => { m.pin(kept); }],
    ['the list is damaged', /no digest/, (kept) => { appendFileSync(join(dirname(kept), 'checksums.sha256'), 'nonsense\n'); }],
  ];
  for (const [what, says, plant] of cases) {
    const m = machine(t), kept = fakeBin(join(m.home, '.cache/siso/native'), tool + HERE, good);
    m.pin(kept);
    fakeBin(join(m.repoRoot, 'crates', tool, 'target/release'), tool, good);
    assert.equal(found(resolveNativeTool(tool, m.at)).path, kept, `${what}: right before the fault`);
    plant(kept, m);
    assert.throws(() => resolveNativeTool(tool, m.at), broken(says), what);
  }
  const m = machine(t);
  mkdirSync(join(m.home, '.cache/siso/native', tool), { recursive: true });
  assert.throws(() => resolveNativeTool(tool, m.at), broken(/is not a file/));
  assert.throws(() => resolveNativeTool(tool, { ...m.at, binary: join(m.dir, 'nowhere') }), broken(/is not a file/), 'a named one that is missing is a fault');
  const named = fakeBin(m.dir, 'named', good);
  assert.throws(() => resolveNativeTool(tool, { ...m.at, binary: named, expectedSha256: '0'.repeat(64) }), broken(/SHA-256 mismatch/));
  assert.equal(found(resolveNativeTool(tool, { ...m.at, binary: named, expectedSha256: sha256(readFileSync(named)).toUpperCase() })).trust, 'pinned');
});

test('PLANTED: another version, another program and one older than its source are refused', (t) => {
  const tool = 'siso-seam-xray', m = machine(t), release = join(m.repoRoot, 'crates', tool, 'target/release');
  const built = fakeBin(release, tool, crateLike(tool, SAYS, '0.1.0'));
  assert.deepEqual([found(resolveNativeTool(tool, m.at)).version, found(resolveNativeTool(tool, m.at)).trust], ['0.1.0', 'built']);
  utimesSync(join(m.repoRoot, 'crates', tool, 'src/main.rs'), new Date(), new Date(Date.now() + 60_000));
  assert.throws(() => resolveNativeTool(tool, m.at), broken(/older than its source/));
  utimesSync(built, new Date(), new Date(Date.now() + 120_000));
  assert.ok(resolveNativeTool(tool, m.at).found);
  put(m.repoRoot, { [`crates/${tool}/Cargo.toml`]: '[package]\nversion = "0.2.0"\n' });
  assert.throws(() => resolveNativeTool(tool, m.at), broken(/is version 0\.1\.0, the crate is 0\.2\.0/));
  // `true`, `false`, one that says another name, and one that says its name and no version.
  for (const body of ['exit 0', 'exit 1', 'echo "siso-sqlcheck: unknown option" >&2; exit 2', `echo "${tool}"`, 'kill -9 $$']) {
    const binary = fakeBin(join(m.dir, sha256(body)), 'x', body);
    assert.throws(() => resolveNativeTool(tool, { ...m.at, binary }), broken(/does not answer --version as siso-seam-xray/), body);
  }
  const noProgram = join(m.dir, 'no-program');
  writeFileSync(noProgram, '#!/nowhere/sh\n', { mode: 0o755 });
  assert.throws(() => resolveNativeTool(tool, { ...m.at, binary: noProgram }), broken(/does not start/));
});

test('PLANTED: on PATH or in a cache, one that nothing vouches for is refused; a version that is the crate\'s own vouches', (t) => {
  const m = machine(t), dir = join(m.dir, 'path'), at = { ...m.at, env: { PATH: `${dir}${delimiter}${m.env['PATH'] ?? ''}` } };
  fakeBin(dir, 'siso-sqlcheck', crateLike('siso-sqlcheck', SAYS));
  assert.throws(() => resolveNativeTool('siso-sqlcheck', at), broken(/nothing vouches for .*checksums\.sha256/));
  fakeBin(dir, 'siso-seam-xray', crateLike('siso-seam-xray', SAYS, '0.1.0'));
  assert.equal(found(resolveNativeTool('siso-seam-xray', at)).trust, 'version');
  assert.throws(() => resolveNativeTool('siso-seam-xray', { ...at, repoRoot: join(m.dir, 'no-source') }), broken(/nothing vouches for/));
});

test('the capabilities name what is ready, missing and broken, and throw for none', (t) => {
  const m = machine(t), dir = join(m.home, '.cache/siso/native');
  m.pin(fakeBin(dir, 'siso-fast-cas', crateLike('siso-fast-cas', SAYS)));
  const bad = fakeBin(dir, 'siso-fast-gates', crateLike('siso-fast-gates', SAYS));
  m.pin(bad);
  appendFileSync(bad, 'x');
  const all = probeNativeCapabilities(m.at), state = (tool: string) => must(all.find((c) => c.tool === tool)).state;
  assert.deepEqual(all.map((c) => c.tool), TOOLS);
  assert.deepEqual(TOOLS.map(state), ['broken', 'ready', 'missing', 'missing', 'missing']);
  assert.ok(all.every((c) => c.state === 'ready' || c.reason !== ''));
});

test('siso hydrate-native --status says what this machine would run, and is red when one is broken', (t) => {
  const dir = makeTmp(t, 'native-accel-status'), tool = 'siso-fast-cas', path = fakeBin(dir, tool, crateLike(tool, SAYS));
  writeFileSync(join(dir, 'checksums.sha256'), `${sha256(readFileSync(path))}  ${tool}\n`);
  const env = Object.fromEntries([...Object.values(NATIVE_ACCEL_TOOLS), 'SISO_NATIVE_OFF'].map((k) => [k, undefined]));
  const status = () => runTs('bin/siso.ts', ['hydrate-native', '--status', '--dir', dir], { env });
  const good = status();
  assert.equal(good.status, 0, good.stdout + good.stderr);
  assert.ok(good.stdout.includes(`ready ${tool}: ${path} (pinned, version not told)\n`), good.stdout);
  assert.equal(good.stdout.trim().split('\n').length, TOOLS.length);
  appendFileSync(path, '# one more\n');
  const red = status();
  assert.deepEqual([red.status, /^broken siso-fast-cas: .*SHA-256 mismatch/m.test(red.stdout)], [1, true], red.stdout);
});

test('a missing binary: the fallback answers, once, and the telemetry says why', async (t) => {
  const m = machine(t), told: NativeTelemetry[] = [];
  let asked = 0;
  const job = { ...m.at, tool: 'siso-sqlcheck', args: [], parse: count, fallback: () => { asked++; return 7; },
    onTelemetry: (x: NativeTelemetry) => { told.push(x); } } as const;
  const { value, telemetry } = await runNativeOrFallback(job);
  assert.deepEqual([value, asked, telemetry.engine, telemetry.tool, told], [7, 1, 'js-fallback', 'siso-sqlcheck', [telemetry]]);
  assert.match(telemetry.fallbackReason ?? '', /^no binary in /);
  assert.ok(telemetry.durationMs >= 0);
  const off = await runNativeOrFallback({ ...job, env: { ...m.env, SISO_NATIVE_OFF: '1' } });
  assert.equal(off.telemetry.fallbackReason, 'SISO_NATIVE_OFF is 1');
  await assert.rejects(runNativeOrFallback({ ...job, fallback: () => { throw new Error('the js engine is red'); } }), /the js engine is red/);
});

test('a binary that is there answers alone, with its folder and its words, and exit 1 only where findings are read', async (t) => {
  const m = machine(t), tool = 'siso-sqlcheck', never = (): number => { throw new Error('the fallback was asked'); };
  const run = (body: string, more: Partial<NativeRun<unknown>> = {}) => runNativeOrFallback<unknown>({
    ...m.at, tool, args: ['--', 'a b.sql'], parse: count, fallback: never,
    binary: fakeBin(join(m.dir, sha256(body)), tool, crateLike(tool, body)), ...more });
  const good = await run(SAYS);
  assert.deepEqual([good.value, good.telemetry.engine, good.telemetry.fallbackReason], [3, 'rust', null]);
  const words = await run('printf "%s|" "$PWD" "$TZ" "$@"', { cwd: m.repoRoot, parse: (s: string) => s });
  assert.equal(words.value, `${m.repoRoot}|UTC|--|a b.sql|`);
  const both = (stdout: string, exit: 0 | 1): unknown => [count(stdout), exit];
  assert.deepEqual((await run(`${SAYS}; exit 1`, { findings: true, parse: both })).value, [3, 1]);
  assert.deepEqual((await run(SAYS, { findings: true, parse: both })).value, [3, 0]);

  // PLANTED: none of these may become an answer, and none may be handed to the fallback, whose throw would show here.
  await assert.rejects(run(`${SAYS}; echo found >&2; exit 1`), broken(/failed, exit 1: found/));
  await assert.rejects(run(`${SAYS}; exit 2`, { findings: true }), broken(/failed, exit 2: it said nothing/));
  await assert.rejects(run('exit 101', { findings: true }), broken(/exit 101/));
  await assert.rejects(run('kill -9 $$', { findings: true }), broken(/SIGKILL/));
  await assert.rejects(run('exit 0'), broken(/its answer cannot be read/));
  await assert.rejects(run('echo "{}"'), broken(/its answer cannot be read: no files in it/));
  await assert.rejects(run('exec tail -f /dev/null', { timeoutMs: 200 }), broken(/stopped/));
  await assert.rejects(run(SAYS, { expectedSha256: '1'.repeat(64) }), broken(/SHA-256 mismatch/));
});

test('parity: both engines are asked each round, a difference is shown, and no binary is not parity', async (t) => {
  const m = machine(t), tool = 'siso-fast-gates', log = join(m.dir, 'log');
  const binary = fakeBin(join(m.dir, 'bin'), tool, crateLike(tool, `echo r >> "${log}"; ${SAYS}`));
  const js = (n: number) => () => { appendFileSync(log, 'j\n'); return n; };
  const job = { ...m.at, tool, args: [], parse: count, binary, rounds: 4 } as const;
  const same = await benchmarkNativeParity({ ...job, fallback: js(3) });
  assert.ok(same.state === 'same');
  assert.deepEqual([same.rounds, readFileSync(log, 'utf8').split('\n').join('')], [4, 'rjjrrjjr'], 'each goes first in turn');
  assert.ok(same.rustMs > 0 && same.jsMs >= 0 && Number.isFinite(same.speedup));
  const other = await benchmarkNativeParity({ ...job, fallback: js(4) });
  assert.ok(other.state === 'different');
  assert.deepEqual(other.difference, { round: 1, rust: 3, js: 4 });
  assert.equal((await benchmarkNativeParity({ ...job, fallback: js(5), compare: (n) => n % 2 })).state, 'same');
  const none = await benchmarkNativeParity({ ...m.at, tool, args: [], parse: count, fallback: js(3) });
  assert.ok(none.state === 'not-measured');
  assert.match(none.reason, /^no binary in/);
  const bad = fakeBin(join(m.dir, 'bad'), tool, crateLike(tool, 'exit 3'));
  await assert.rejects(benchmarkNativeParity({ ...job, binary: bad, fallback: js(3) }), broken(/exit 3/));
  assert.ok(existsSync(binary));
});
