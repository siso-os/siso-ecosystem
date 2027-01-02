// The binary may stand in for six walls only while it is the right one, and only if it catches what they catch.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, chmodSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { onePassPlace, steps, type Step } from '../../bin/siso-check.ts';
import { KIT_ROOT, makeTmp, put } from '../../test-support/support.ts';
import { differences, fetchOnePass, makePin, onePass, PIN_FILE, pointsAt, ready, sameAsPinned, SIX, sourceHash, withOnePass,
  type OnePass, type Ways } from './index.ts';
import { liveBin } from './live.api.ts';

const today = steps(KIT_ROOT);
const names = (l: readonly { readonly name: string }[]): string[] => l.map((s) => s.name);

/** Today's tools, by hand: each one that changes has to make the binary stale. */
const TOOLS = ['packages/lint/mock-ratchet.ts', 'bin/siso-format-check.ts', 'bin/siso-cache-lint.ts', 'packages/fleet/bin/wiring-audit.ts',
  'packages/fleet/bin/wiring-audit-modules.ts', 'packages/lint/ast-grep/ast-grep-bin.ts', 'packages/lint/ast-grep/opt-in/sgconfig.yml', 'sgconfig.yml'];

/** A small repo with a One Pass of its own: its "binary" is a shell script, its pin is right, and `fetched` counts the downloads. */
function small(t: TestContext): { repo: string; ways: Ways; fetched: string[]; bytes: { now: Uint8Array } } {
  const repo = makeTmp(t, 'one-pass'), out = makeTmp(t, 'one-pass-builds'), bytes = { now: Buffer.from('#!/bin/sh\necho "one-pass 1"\n') };
  put(repo, {
    'package.json': '{"devDependencies":{"@ast-grep/cli":"1.0.0"}}', 'packages/engine/blood/main.blood': 'one', 'packages/engine/gitleaks.toml': 'rules',
    'packages/bench/cachelint/index.ts': 'cache', ...Object.fromEntries(TOOLS.map((f) => [f, f])),
  });
  writeFileSync(join(out, 'onepass-toy'), bytes.now);
  writeFileSync(join(repo, PIN_FILE), JSON.stringify(makePin(repo, 'one-pass-toy', out, today)));
  const fetched: string[] = [], get = (url: string): Promise<Uint8Array> => { fetched.push(url); return Promise.resolve(bytes.now); };
  return { repo, fetched, bytes, ways: { machine: 'toy', cache: makeTmp(t, 'one-pass-cache'), get, env: { PATH: process.env['PATH'] } } };
}

test('the right binary is fetched once, then used in place of the six, or beside them', async (t) => {
  const { repo, ways, fetched } = small(t);
  const one = await withOnePass(repo, today, today, 'instead', ways);
  assert.equal(one.line, null);
  assert.deepEqual(names(one.list), ['one-pass', ...names(today).filter((n) => !SIX.has(n))]);
  assert.deepEqual(one.list[0]?.cmd.slice(1), ['live', 'check', '--secrets=packages/engine/gitleaks.toml']);
  assert.deepEqual(names((await withOnePass(repo, today, today, 'beside', ways)).list), ['one-pass', ...names(today)]);
  assert.deepEqual(fetched, ['https://github.com/siso-os/siso-ecosystem/releases/download/one-pass-toy/onepass-toy']);
  for (const n of SIX) assert.ok(names(today).includes(n), `${n} is a step of siso-check`);
});

test('the memory is asked only in place of the six, not in CI, not when it is off, and not when it does not start', async (t) => {
  const { repo, ways, bytes } = small(t), PATH = process.env['PATH'];
  const word = async (place: 'instead' | 'beside', env: NodeJS.ProcessEnv, w = ways): Promise<string | undefined> =>
    (await withOnePass(repo, today, today, place, { ...w, env: { PATH, ...env } })).list[0]?.cmd[1];
  assert.equal(await word('instead', {}), 'live');
  assert.equal(await word('beside', {}), 'check', 'a second opinion is worked out');
  assert.equal(await word('instead', { CI: 'true' }), 'check');
  assert.equal(await word('instead', { SISO_LIVE: '0' }), 'check');
  bytes.now = Buffer.from('#!/bin/sh\n[ "$1" = live ] && exit 1\necho "one-pass 1"\n');
  const out = makeTmp(t, 'one-pass-builds');
  writeFileSync(join(out, 'onepass-toy'), bytes.now);
  writeFileSync(join(repo, PIN_FILE), JSON.stringify(makePin(repo, 'one-pass-toy', out, today)));
  assert.equal(await word('instead', {}), 'check', 'one that does not start');
});

test('with SISO_LIVE=1 any tool gets the pinned program to ask, and nothing when there is none', async (t) => {
  const before = process.env['SISO_LIVE'], { repo, ways } = small(t);
  t.after(() => { if (before === undefined) delete process.env['SISO_LIVE']; else process.env['SISO_LIVE'] = before; });
  process.env['SISO_LIVE'] = '1';
  const got = await onePass(repo, null, ways);
  assert.equal(await liveBin(repo, ways), 'bin' in got ? got.bin : 'none');
  put(repo, { [PIN_FILE]: '{}' });
  assert.equal(await liveBin(repo, ways), null);
});

test('a STALE binary is not used: a rule, a tool it stands in for, or the way a tool is called has changed since', async (t) => {
  const changes: [string, (repo: string) => void, RegExp][] = [
    ['a line of its source', (r) => { appendFileSync(join(r, 'packages/engine/blood/main.blood'), 'x'); }, /Blood source changed/],
    ['a new source file', (r) => { put(r, { 'packages/engine/blood/new.blood': '' }); }, /Blood source changed/],
    ['a rule for secrets', (r) => { appendFileSync(join(r, 'packages/engine/gitleaks.toml'), 'x'); }, /Blood source changed/],
    ...TOOLS.map((f): [string, (repo: string) => void, RegExp] => [f, (r) => { appendFileSync(join(r, f), 'x'); }, /a tool it stands in for changed/]),
    ['the cache check', (r) => { appendFileSync(join(r, 'packages/bench/cachelint/index.ts'), 'x'); }, /a tool it stands in for changed/],
    ['a new ast-grep', (r) => { put(r, { 'package.json': '{"devDependencies":{"@ast-grep/cli":"1.0.1"}}' }); }, /a tool it stands in for changed/],
    ['no pin', (r) => { put(r, { [PIN_FILE]: '{}' }); }, /not a pin/],
  ];
  for (const [what, change, why] of changes) {
    const { repo, ways, fetched } = small(t);
    assert.ok('bin' in await onePass(repo, today, ways), `${what}: used before`);
    fetched.length = 0;
    change(repo);
    for (const place of ['instead', 'beside'] as const) {
      const one = await withOnePass(repo, today, today, place, ways);
      assert.deepEqual(names(one.list), names(today), `${what}: today's tools, all of them`);
      assert.match(one.line ?? '', why, what);
      assert.match(one.line ?? '', /^one-pass is not used: [^\n]+ Today's tools run instead\.$/);
    }
    assert.deepEqual(fetched, [], `${what}: nothing is even asked for`);
  }
  const { repo, ways } = small(t);
  put(repo, { 'packages/engine/blood/.blood/db/1': 'what a build leaves behind' });
  assert.ok('bin' in await onePass(repo, today, ways), 'a build on this machine changes nothing');
  const called = today.map((s): Step => (s.name === 'wiring-audit' ? { name: s.name, cmd: [...s.cmd, '--new-flag'] } : s));
  assert.match((await withOnePass(repo, called, called, 'instead', ways)).line ?? '', /a tool it stands in for changed/);
});

test('a changed tool stops only the word that stands in for it; a changed source stops every word', async (t) => {
  const { repo, ways } = small(t);
  appendFileSync(join(repo, 'bin/siso-cache-lint.ts'), 'x');
  assert.ok('why' in await onePass(repo, today, ways));
  assert.ok('bin' in await onePass(repo, null, ways));
  appendFileSync(join(repo, 'packages/engine/blood/main.blood'), 'x');
  assert.ok('why' in await onePass(repo, null, ways));
});

test('the fingerprint covers the files of every platform, and none that a build puts in place', (t) => {
  const { repo } = small(t), blood = 'packages/engine/blood', on = 'packages/engine/on', before = sourceHash(repo);
  put(repo, { [`${on}/linux/look.blood`]: 'linux', [`${on}/darwin/look.blood`]: 'mac' });
  const both = sourceHash(repo);
  assert.notEqual(both, before);
  const said = ready(repo, 'linux-x64');
  assert.equal(said, `${both}-linux`);
  assert.equal(readFileSync(join(repo, blood, 'look.blood'), 'utf8'), 'linux');
  assert.ok(readFileSync(join(repo, blood, 'version.blood'), 'utf8').includes(`"${said}"`));
  assert.equal(sourceHash(repo), both, 'making them changes nothing');
  assert.equal(ready(repo, 'darwin-arm64'), `${both}-darwin`);
  assert.equal(readFileSync(join(repo, blood, 'look.blood'), 'utf8'), 'mac');
  for (const system of ['linux', 'darwin']) {
    appendFileSync(join(repo, on, system, 'look.blood'), 'x');
    assert.notEqual(sourceHash(repo), both, `a change for ${system} alone counts`);
  }
});

test('a binary that is not the pinned one, is not there or does not start is never used, and never green', async (t) => {
  const broken: [string, (s: ReturnType<typeof small>) => Ways, RegExp][] = [
    ['another file in the release', (s) => { s.bytes.now = Buffer.from('#!/bin/sh\necho "one-pass 1" # not me\n'); return s.ways; }, /not the pinned one/],
    ['no release', (s) => ({ ...s.ways, get: () => Promise.reject(new Error('HTTP 404')) }), /could not be fetched \(HTTP 404\)/],
  ];
  for (const [what, breakIt, why] of broken) {
    const s = small(t), ways = breakIt(s);
    const instead = await withOnePass(s.repo, today, today, 'instead', ways);
    assert.deepEqual(names(instead.list), names(today), what);
    assert.match(instead.line ?? '', why, what);
    const beside = await withOnePass(s.repo, today, today, 'beside', ways), [first] = beside.list;
    assert.deepEqual(names(beside.list), ['one-pass', ...names(today)], what);
    const r = spawnSync(first?.cmd[0] ?? '', first?.cmd.slice(1) ?? [], { encoding: 'utf8' });
    assert.equal(r.status, 1, `${what}: a second opinion that could not be had is red`);
    assert.match(r.stderr, why);
  }
  const s = small(t), got = await onePass(s.repo, today, s.ways);
  assert.ok('bin' in got);
  writeFileSync(got.bin, '#!/bin/sh\necho "one-pass 1"; exit 0 # swapped in the cache\n');
  assert.ok('bin' in await onePass(s.repo, today, s.ways));
  assert.equal(s.fetched.length, 2, 'a binary changed in the cache is fetched again');
  assert.equal(readFileSync(got.bin, 'utf8'), Buffer.from(s.bytes.now).toString());
  const none = await onePass(s.repo, today, { ...s.ways, machine: 'amiga' });
  assert.match('why' in none ? none.why : '', /no build for amiga/);
});

test('fetch leaves the binary in the kit: whoever has the kit needs no network and no cache', async (t) => {
  const s = small(t), away = (): Promise<never> => Promise.reject(new Error('no network'));
  const there = (cache: string): Promise<OnePass> => onePass(s.repo, null, { ...s.ways, cache: makeTmp(t, cache), get: away });
  assert.ok('bin' in await fetchOnePass(s.repo, s.ways), 'a checkout without packages keeps it in the cache of the machine');
  assert.match(JSON.stringify(await there('one-pass-none')), /could not be fetched \(no network\)/);
  mkdirSync(join(s.repo, 'node_modules'));
  const got = await fetchOnePass(s.repo, s.ways);
  assert.ok('bin' in got && got.bin.startsWith(join(s.repo, 'node_modules')), JSON.stringify(got));
  assert.deepEqual(await there('one-pass-empty'), got);
  writeFileSync(got.bin, '#!/bin/sh\necho "one-pass 1"; exit 0 # swapped in the kit\n');
  assert.ok('why' in await there('one-pass-empty-too'), 'its bytes are checked there too');
  const again = await fetchOnePass(s.repo, s.ways);
  assert.deepEqual([again, readFileSync(got.bin, 'utf8')], [got, Buffer.from(s.bytes.now).toString()], 'and fetch puts it right');
  rmSync(join(s.repo, 'node_modules'), { recursive: true }); writeFileSync(join(s.repo, 'node_modules'), ''); // nothing can be written in there
  const kept = await fetchOnePass(s.repo, s.ways);
  assert.ok('bin' in kept && kept.bin.startsWith(s.ways.cache ?? '?'), `packages that cannot be written to: the cache's own is used: ${JSON.stringify(kept)}`);
});

test('a pinned binary that does not start here is not used', async (t) => {
  const s = small(t);
  s.bytes.now = Buffer.from('#!/bin/sh\nexit 3\n');
  const out = makeTmp(t, 'one-pass-dead');
  writeFileSync(join(out, 'onepass-toy'), s.bytes.now);
  writeFileSync(join(s.repo, PIN_FILE), JSON.stringify(makePin(s.repo, 'one-pass-toy', out, today)));
  assert.deepEqual(await onePass(s.repo, today, s.ways), { why: 'its binary does not start on this machine (exit 3)', stale: false });
});

test('the download itself: the bytes, or the answer that is not one', async (t) => {
  const s = small(t), { get: _get, ...ways } = s.ways;
  const answer = t.mock.method(globalThis, 'fetch', () => Promise.resolve(new Response('no', { status: 404 })));
  assert.match(JSON.stringify(await onePass(s.repo, today, ways)), /could not be fetched \(HTTP 404\)/);
  assert.equal(answer.mock.callCount(), 3, 'three tries');
  answer.mock.mockImplementation(() => Promise.resolve(new Response(Buffer.from(s.bytes.now))));
  assert.ok('bin' in await onePass(s.repo, today, ways));
});

/** The small repo again, its own steps in the pin, its binary for this very machine and already fetched. */
interface Ran { status: number | null; out: string; err: string }
type Runs = (tool: string, args: readonly string[], more?: NodeJS.ProcessEnv) => Ran;
function here(t: TestContext, script: string): { repo: string; run: Runs } {
  const { repo } = small(t), out = makeTmp(t, 'one-pass-here'), cache = makeTmp(t, 'one-pass-home');
  const file = join(out, `onepass-${process.platform}-${process.arch}`);
  writeFileSync(file, `#!/bin/sh\nif [ "$1" = version ]; then echo "one-pass 1"; exit 0; fi\n${script}\n`);
  const sum = createHash('sha256').update(readFileSync(file)).digest('hex'), bin = join(cache, 'siso-one-pass', sum, 'onepass');
  mkdirSync(dirname(bin), { recursive: true });
  cpSync(file, bin);
  chmodSync(bin, 0o755);
  spawnSync('git', ['init', '-q'], { cwd: repo });
  const run = (tool: string, args: readonly string[], more: NodeJS.ProcessEnv = {}): Ran => {
    const { GITHUB_EVENT_NAME: _event, ...env } = process.env;
    const r = spawnSync(process.execPath, [join(KIT_ROOT, tool), ...args], { cwd: repo, encoding: 'utf8', env: { ...env, XDG_CACHE_HOME: cache, ...more } });
    return { status: r.status, out: r.stdout, err: r.stderr };
  };
  assert.deepEqual(run(PIN_TOOL, ['pin', 'one-pass-here', out]), { status: 0, out: `wrote ${PIN_FILE}\n`, err: '' });
  return { repo, run };
}
const PIN_TOOL = 'bin/siso-one-pass.ts';

test('the pin tool: says why, moves the twins, compares a build, and knows its words', (t) => {
  const { repo, run } = here(t, 'exit 0'), pin = (): string => readFileSync(join(repo, PIN_FILE), 'utf8'), was = pin();
  assert.match(was, /"release": "one-pass-here"/);
  assert.match(run(PIN_TOOL, ['why']).out, /^used: .*onepass\n$/);
  appendFileSync(join(repo, 'sgconfig.yml'), 'x');
  const why = run(PIN_TOOL, ['why']);
  assert.equal(why.status, 1);
  assert.match(why.out, /^not used: a tool it stands in for changed/);
  assert.deepEqual(run(PIN_TOOL, ['twins']), { status: 0, out: `moved the twins in ${PIN_FILE}\n`, err: '' });
  assert.notEqual(pin(), was);
  assert.equal(run(PIN_TOOL, ['why']).status, 0);
  put(repo, { other: 'x' });
  const other = run(PIN_TOOL, ['same', 'other', `${process.platform}-${process.arch}`]);
  assert.equal(other.status, 1);
  assert.match(other.out, /is NOT a build of this source/);
  for (const bad of [[], ['same'], ['pin', 'x'], ['what', 'a', 'b']]) {
    const r = run(PIN_TOOL, bad);
    assert.equal(r.status, 2, bad.join(' '));
    assert.match(r.err, /^usage: siso-one-pass\.ts why/);
  }
  put(repo, { [PIN_FILE]: '{}' });
  assert.deepEqual(run(PIN_TOOL, ['twins']), { status: 1, out: `${PIN_FILE} is not a pin\n`, err: '' });
  assert.equal(pin(), '{}', 'and leaves the file as it was');
});

test('siso-check, whole: in place of the six, then the tool it points at; beside them in the queue; the six when stale', (t) => {
  const { repo, run } = here(t, 'echo "shape a.ts:1 line-length 1 lines"; exit 1');
  const got = (args: readonly string[], more?: NodeJS.ProcessEnv): { names: string[]; err: string } => {
    const r = run('bin/siso-check.ts', [...args, '--json', '--no-cache'], more);
    assert.equal(r.status, 1, r.err);
    const body = JSON.parse(r.out) as { runs: { steps: { name: string }[] }[] };
    return { names: (body.runs[0]?.steps ?? []).map((s) => s.name), err: r.err };
  };
  const six = (l: readonly string[]): string[] => l.filter((n) => n === 'one-pass' || SIX.has(n));
  const pr = got(['--pr'], { GITHUB_EVENT_NAME: 'pull_request' });
  assert.deepEqual(six(pr.names), ['one-pass', 'shape'], 'the tool it points at says the rest');
  assert.equal(pr.names.at(-1), 'shape');
  assert.ok(!pr.names.includes('typecheck'), 'the job has its own line for it');
  assert.equal(pr.err, '');
  const queue = got(['--pr'], { GITHUB_EVENT_NAME: 'merge_group' });
  assert.deepEqual(six(queue.names).toSorted(), ['ast-grep-scan', 'cache-lint', 'mock-ratchet', 'one-pass', 'shape', 'wiring-audit']);
  assert.match(queue.err, /one-pass and cache-lint DIFFER: only cache-lint objects/);
  appendFileSync(join(repo, 'packages/engine/blood/main.blood'), 'x');
  const stale = got(['--pr'], { GITHUB_EVENT_NAME: 'pull_request' });
  assert.deepEqual(six(stale.names).toSorted(), ['ast-grep-scan', 'cache-lint', 'mock-ratchet', 'shape', 'wiring-audit']);
  assert.match(stale.err, /^siso-check: one-pass is not used: its Blood source changed [^\n]+ Today's tools run instead\.\n$/);
});

test('a release that is not a build of the source is told apart', (t) => {
  const { repo, bytes } = small(t);
  assert.equal(sameAsPinned(repo, bytes.now, 'toy').ok, true);
  assert.equal(sameAsPinned(repo, Buffer.from('other'), 'toy').ok, false);
  appendFileSync(join(repo, 'packages/engine/blood/main.blood'), 'x');
  assert.match(sameAsPinned(repo, Buffer.from('other'), 'toy').line, /ahead of the pin/);
});

test('ship and a pull request take its word; the merge queue, certification and main ask today\'s tools too', () => {
  assert.equal(onePassPlace({ push: true }, undefined), 'instead');
  assert.equal(onePassPlace({ pr: true }, 'pull_request'), 'instead');
  assert.equal(onePassPlace({ pr: true }, 'merge_group'), 'beside');
  assert.equal(onePassPlace({ cert: true }, 'merge_group'), 'beside');
  assert.equal(onePassPlace({ ci: true }, 'push'), 'beside');
  assert.equal(onePassPlace({}, undefined), null);
});

test('where the two opinions differ, the check is named', () => {
  const r = (name: string, ok: boolean, tail = ''): { name: string; ok: boolean; tail: string } => ({ name, ok, tail });
  const own = r('one-pass', false, 'shape a.ts:1 line-length 1 line\ngitleaks b.ts:2 jwt \n');
  assert.deepEqual([...pointsAt(own.tail)].toSorted(), ['gitleaks', 'shape']);
  assert.deepEqual(differences([own, r('shape', false), r('gitleaks', false), r('cache-lint', true), r('knip', false)]), []);
  assert.match(differences([own, r('shape', true), r('gitleaks', false)]).join(), /^one-pass and shape DIFFER: only one-pass objects/);
  assert.match(differences([r('one-pass', true), r('wiring-audit', false)]).join(), /^one-pass and wiring-audit DIFFER: only wiring-audit objects/);
  assert.deepEqual(differences([r('shape', false)]), []);
  assert.deepEqual(differences([r('one-pass', false, 'shape a.ts:1 x\n'.repeat(24)), r('gitleaks', false)]), [], 'a tail that was cut names too few');
});

/** The mistakes, by the step that has to name the file. Each is one that today's tool for that step catches. */
const PLANTED: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  'ast-grep-scan': {
    'packages/fleet/planted-catch.ts': 'try { JSON.stringify(1); } catch {}\n',
    'packages/fleet/planted-hash.ts': "import { createHash } from 'node:crypto';\nexport const h = createHash('md5');\n",
    'packages/fleet/planted-token.ts': 'export const token = Math.random().toString(36);\n',
    'packages/fleet/planted-fetch.ts': 'declare const url: string;\nawait fetch(url);\n',
    'packages/fleet/planted-new-function.ts': "export const f = new Function('a', 'return a');\n",
    'packages/fleet/planted-effect.tsx':
      "import { useEffect } from 'react';\nexport const V = () => { useEffect(() => { document.title = 'x'; }, []); "
      + "return <p>a</p>; };\n",
  },
  'mock-ratchet': {
    'packages/kit/planted-vi.test.ts': "import { vi } from 'vitest';\nvi.mock('../../bin/siso.ts');\n",
    'packages/kit/planted-jest.test.ts': "jest\n  .doMock('y', () => ({}));\n",
  },
  shape: {
    'packages/kit/planted-long.ts': `// ${'x'.repeat(170)}\nexport {};\n`,
    // The release before it has no tag, as when #245 landed: a new allowance is red all the same.
    'packages/kit/planted-raise.test.ts': `// ${'x'.repeat(170)}\n`,
    'shape-budget.json': readFileSync(join(KIT_ROOT, 'shape-budget.json'), 'utf8')
      .replace('"overLong": {', '"overLong": {\n    "packages/kit/planted-raise.test.ts": 1,'),
  },
  'cache-lint': {
    'packages/kit/planted-prompt.ts': 'export const systemPrompt = (): string => `Today is ${new Date().toISOString()}`;\n',
    'skills/planted/SKILL.md': 'line\n'.repeat(121),
  },
  // Two packages that only have each other: neither runs. And a module that nothing asks for, in a package that is wired.
  'wiring-audit': {
    'packages/planted-orphan/index.ts': "export { b } from '../planted-friend/index.ts';\n",
    'packages/planted-friend/index.ts': "import '../planted-orphan/index.ts';\nexport const b = 1;\n",
    'packages/kit/planted-module.ts': 'export const plantedModule = 1;\n',
  },
  gitleaks: {
    'packages/kit/planted-secret.ts': `export const k = '${['ghp', createHash('sha256').update('planted').digest('hex').slice(0, 36)].join('_')}';\n`,
  },
};
/** gitleaks 8.30.1 takes a name with .br, .zip or .tar in it for an archive and never opens it: only One Pass reads these. */
const HIDDEN = ['packages/kit/planted.bridge.ts', 'packages/kit/planted.zipper.ts', 'packages/kit/planted.target.ts'];

test('every planted mistake that today\'s tools catch, the pinned binary catches', { timeout: 120_000 }, async (t) => {
  const got = await onePass(KIT_ROOT, today);
  if (!('bin' in got)) {
    // Ahead of its pin it is used nowhere (the tests above), so there is nothing to compare. A pin that holds must give a binary.
    assert.ok(got.stale, got.why);
    assert.deepEqual(names((await withOnePass(KIT_ROOT, today, today, 'instead')).list), names(today));
    return;
  }
  const repo = makeTmp(t, 'planted');
  const git = (...a: string[]): string => {
    const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@localhost.invalid', '-c', 'commit.gpgsign=false', ...a],
      { cwd: a[0] === 'ls-files' ? KIT_ROOT : repo, encoding: 'utf8', maxBuffer: 1 << 26 });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  };
  for (const f of git('ls-files', '-z').split('\0')) {
    if (f === '' || !existsSync(join(KIT_ROOT, f))) continue;
    mkdirSync(dirname(join(repo, f)), { recursive: true });
    cpSync(join(KIT_ROOT, f), join(repo, f));
  }
  symlinkSync(join(KIT_ROOT, 'node_modules'), join(repo, 'node_modules'));
  git('init', '-q', '-b', 'main');
  git('add', '--all');
  git('commit', '-q', '-m', 'as it was');
  git('remote', 'add', 'origin', '.');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  git('checkout', '-q', '-b', 'work');
  for (const files of Object.values(PLANTED)) put(repo, files);
  for (const f of HIDDEN) put(repo, { [f]: PLANTED['gitleaks']?.['packages/kit/planted-secret.ts'] ?? '' });
  git('add', '--all');
  git('commit', '-q', '-m', 'planted');
  const run = (cmd: readonly string[]): { status: number | null; out: string } => {
    const r = spawnSync(cmd[0] ?? '', cmd.slice(1), { cwd: repo, encoding: 'utf8', maxBuffer: 1 << 26 });
    return { status: r.status, out: `${r.stdout}${r.stderr}` };
  };
  const one = run([got.bin, 'check', '--secrets=packages/engine/gitleaks.toml']);
  assert.equal(one.status, 1, one.out);
  const said = one.out.split('\n').filter((l) => l.includes('planted'));
  for (const [name, files] of Object.entries(PLANTED)) {
    const old = name === 'gitleaks' ? null : run(steps(repo).find((s) => s.name === name)?.cmd ?? []);
    if (old) assert.equal(old.status, 1, old.out);
    for (const f of Object.keys(files)) {
      const it = f.endsWith('/index.ts') ? dirname(f) : f;
      if (old) assert.ok(old.out.includes(it), `today's ${name} does not catch ${f}: not a planted mistake\n${old.out.slice(0, 2000)}`);
      assert.ok(said.some((l) => pointsAt(l).has(name) && l.includes(it)), `one-pass misses ${name} ${f}\n${said.join('\n')}`);
    }
  }
  for (const f of HIDDEN) assert.ok(said.some((l) => l.startsWith(`gitleaks ${f}:1 `)), `a secret in ${f}`);
});
