// A moved-in folder's held list (packages/gates/held.ts), through doctor and the real CLIs in real git clones.
//   TZ=UTC node --test packages/kit/held.test.ts
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, mock, test, type TestContext } from 'node:test';
import { field, isRecord, parseJson } from '../contract/contract.api.ts';
import { main as gatesMain } from '../gates/bin/siso-gates.ts';
import { applyHeld, heldMain, movedInProblem, tsconfigProblems, type V2Finding } from '../gates/index.ts';
import { makeTmp, put, type Ran, runTs, TMP_PREFIX } from '../../test-support/support.ts';
import { doctorReport, init, kitFiles, main as kitMain, readLock, sync } from './kit.ts';

// Hundreds of git calls: none of them reads this machine's settings or tidies up behind our back.
Object.assign(process.env, { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_COUNT: '2',
  GIT_CONFIG_KEY_0: 'gc.auto', GIT_CONFIG_VALUE_0: '0', GIT_CONFIG_KEY_1: 'maintenance.auto', GIT_CONFIG_VALUE_1: 'false' });

const HOST = 'live.example.com', LIST = 'gates.held.json', DIR = 'screens/', PAGE = 'screens/page.ts';
const movedIn = [{ dir: DIR, reason: 'the old app, written to looser rules' }];
const params = { name: 'held', role: 'client', liveHosts: [HOST], trunks: ['main'], owners: [] } as const;
const page = (n: number): string => Array.from({ length: n }, (_, i) => `export const at${i} = (xs: string[]): string => xs[${i}]!;\n`).join('');
const read = (dir: string, name: string): Record<string, unknown> => {
  const v = parseJson(readFileSync(join(dir, name), 'utf8'));
  assert.ok(isRecord(v));
  return v;
};
const ID = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false'];
const git = (dir: string, ...args: string[]): string =>
  execFileSync('git', [...ID, '-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
const commit = (dir: string, why: string): void => { git(dir, 'add', '.'); git(dir, 'commit', '-qm', why); };
const setLock = (dir: string, change: Record<string, unknown>): void => {
  const lock = read(dir, 'kit.lock'), was = lock['params'];
  assert.ok(isRecord(was));
  put(dir, { 'kit.lock': { ...lock, params: { ...was, ...change } } });
};
/** A command without a process of its own: its exit code and what it prints. The test runner writes bytes here, and those go on. */
async function here(main: (argv: readonly string[]) => Promise<number>, ...argv: readonly string[]): Promise<Ran> {
  const said = { stdout: '', stderr: '' }, mocks = (['stdout', 'stderr'] as const).map((name) => {
    const out = process[name], real = out.write.bind(out);
    return mock.method(out, 'write', (d: string | Uint8Array): boolean => { if (typeof d !== 'string') return real(d); said[name] += d; return true; });
  });
  try { return { status: await main(argv), ...said }; } finally { for (const m of mocks) m.mock.restore(); }
}
const HELD = 'bin/siso-kit.ts', GATES = 'packages/gates/bin/siso-gates.ts', FLOOR = ['--fail-below', 'T3'];
const held = (dir: string, mode: string): Promise<Ran> => here(kitMain, 'held', dir, mode);
const gates = (dir: string): Promise<Ran> => here(gatesMain, '--repo', dir, ...FLOOR);
const rules = (fs: readonly V2Finding[]): string[] => [...new Set(fs.map((f) => f.rule))].toSorted();
const doctorRules = async (dir: string): Promise<string[]> => rules((await doctorReport(dir)).findings);
const countOf = (dir: string, file: string, rule: string): unknown => field(field(field(read(dir, LIST)['gates'], DIR), file), rule);
/** One count on the list, changed by hand as someone would who wants a new fault through. */
const edit = (dir: string, file: string, rule: string, n: number): void => {
  const doc = read(dir, LIST), all = doc['gates'], files = field(all, DIR), rows = field(files, file);
  assert.ok(isRecord(all) && isRecord(files));
  put(dir, { [LIST]: { ...doc, gates: { ...all, [DIR]: { ...files, [file]: { ...(isRecord(rows) ? rows : {}), [rule]: n } } } } });
};

/** A clone of a clean trunk with the folder brought in on a branch, its list written and everything committed. Made once; each test has a copy. */
const MADE = mkdtempSync(join(tmpdir(), TMP_PREFIX));
after(() => { rmSync(MADE, { recursive: true, force: true }); });
const made = ((): { readonly at: string; readonly said: string } => {
  const seed = join(MADE, 'seed'), hub = join(MADE, 'hub'), dir = join(MADE, 'dir');
  init(seed, params);
  commit(seed, 'trunk');
  git(MADE, 'clone', '-q', '--bare', seed, hub);
  git(MADE, 'clone', '-q', hub, dir);
  git(dir, 'checkout', '-qb', 'move');
  put(dir, { [PAGE]: page(2), 'screens/tsconfig.json': { include: ['**/*.ts'] } });
  setLock(dir, { movedIn });
  const ts = read(dir, 'tsconfig.json'), exclude = ts['exclude'];
  assert.ok(Array.isArray(exclude));
  put(dir, { 'tsconfig.json': { ...ts, exclude: [...exclude, 'screens'] } });
  sync(dir);
  const r = runTs(HELD, ['held', dir, '--init']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  commit(dir, 'move the folder in');
  return { at: MADE, said: r.stdout };
})();
function moved(t: TestContext): { dir: string; hub: string; said: string } {
  const own = makeTmp(t, 'held'), hub = join(own, 'hub'), dir = join(own, 'dir'), config = join(dir, '.git/config');
  for (const name of ['hub', 'dir']) cpSync(join(made.at, name), join(own, name), { recursive: true, preserveTimestamps: true, verbatimSymlinks: true });
  writeFileSync(config, readFileSync(config, 'utf8').replace(join(made.at, 'hub'), hub));
  return { dir, hub, said: made.said };
}
/** The trunk after that branch landed, in a fresh clone on a new branch. */
function landed(t: TestContext): string {
  const { dir, hub } = moved(t), next = makeTmp(t, 'held-next');
  git(dir, 'push', '-q', 'origin', 'move:main');
  git(next, 'clone', '-q', hub, '.');
  git(next, 'checkout', '-qb', 'work');
  return next;
}

test('held findings pass doctor and siso-gates, counted beside the tier; one more is red, one fewer is red until lowered', async (t) => {
  const { dir, said } = moved(t);
  assert.match(said, /^held: \d+ finding\(s\) held in screens\/ \(gates\.held\.json\)\n$/);
  assert.equal(countOf(dir, PAGE, 'types/non-null'), 2);
  const r = await doctorReport(dir);
  assert.deepEqual(r.findings, []);
  assert.ok(r.held >= 4 && r.heldLines.length === 1 && r.heldLines[0]?.includes(`${r.held} old finding(s) in ${DIR}`), r.heldLines.join());
  const cli = runTs(GATES, ['--repo', dir, ...FLOOR]);
  assert.equal(cli.status, 0, cli.stdout);
  assert.match(cli.stdout, /^held: \d+ old finding\(s\) in screens\/, on gates\.held\.json, which only goes down$/m);
  assert.match(cli.stdout, /Trust Tier T3: 0 hard, 0 soft, \d+ held and not counted/);
  assert.equal((await here(gatesMain, '--repo', dir, '--out', join(dir, '.out/audit.json'))).status, 0);
  const receipt = read(dir, '.out/audit.json');
  assert.deepEqual([receipt['schema'], receipt['tier'], receipt['held']], ['siso.audit/1', 'T3', r.held]);

  put(dir, { [PAGE]: page(3) });
  const more = (await doctorReport(dir)).findings.filter((f) => f.rule === 'types/non-null');
  assert.deepEqual(more.map((f) => [f.file, f.line]), [[PAGE, 1], [PAGE, 2], [PAGE, 3]]);
  assert.equal(runTs(GATES, ['--repo', dir, ...FLOOR]).status, 1);
  assert.equal((await held(dir, '--lower')).status, 1, 'lowering refuses while something is new');

  put(dir, { [PAGE]: page(1) });
  const fewer = (await doctorReport(dir)).findings;
  assert.deepEqual(rules(fewer), ['held/lower']);
  assert.match(fewer[0]?.fix ?? '', /held \. --lower/);
  assert.equal((await gates(dir)).status, 1);
  assert.equal((await held(dir, '--lower')).status, 0);
  assert.equal(countOf(dir, PAGE, 'types/non-null'), 1);
  assert.deepEqual((await doctorReport(dir)).findings, []);
  assert.equal((await gates(dir)).status, 0);
});

test('doctor and siso-gates agree on one list, also for the slice budget, an error to doctor and a note to siso-gates', async (t) => {
  const { dir } = moved(t);
  put(dir, { 'gates.local.json': { layout: { slices: ['screens'] } }, 'screens/big.ts': 'void 0;\n'.repeat(12_100) });
  assert.ok((await doctorRules(dir)).includes('layout/slice-budget'));
  assert.equal((await held(dir, '--init')).status, 0);
  assert.deepEqual(await doctorRules(dir), []);
  const cli = await gates(dir);
  assert.equal(cli.status, 0, cli.stdout);
});

test('a raised list is red when already committed: on a branch, on the trunk, and in a clone too shallow to tell', async (t) => {
  const dir = landed(t);
  assert.deepEqual(await doctorRules(dir), [], 'the landed folder is green');
  assert.equal((await held(dir, '--init')).status, 1, 'the first list is written once');
  put(dir, { [PAGE]: page(3) });
  edit(dir, PAGE, 'types/non-null', 3);
  edit(dir, PAGE, 'dead/unused-export', 3);
  commit(dir, 'raise the list');
  assert.ok((await doctorRules(dir)).includes('held/raised'));
  const cli = await gates(dir);
  assert.equal(cli.status, 1);
  assert.match(cli.stdout, /types\/non-null: 2 -> 3/);

  git(dir, 'push', '-q', 'origin', 'work:main');
  const hub = git(dir, 'remote', 'get-url', 'origin'), onTrunk = makeTmp(t, 'held-trunk'), shallow = makeTmp(t, 'held-shallow');
  git(onTrunk, 'clone', '-q', hub, '.');
  assert.ok((await doctorRules(onTrunk)).includes('held/raised'));
  git(shallow, 'clone', '-q', '--depth', '1', `file://${hub}`, '.');
  assert.ok((await doctorRules(shallow)).includes('held/no-base'));
  git(onTrunk, 'update-ref', '-d', 'refs/remotes/origin/main');
  assert.ok((await doctorRules(onTrunk)).includes('held/no-base'), 'a local main is no stand-in for the remote one');
});

test('a name, a secret, a LIVE host or money in the folder is red even when listed', async (t) => {
  const { dir } = moved(t);
  const name = 'zzqqdrillname', salt = 'drill:', key = ['sk', 'live', 'a1B2c3D4e5F6g7H8i9J0k1L2'].join('_');
  put(dir, {
    'creators.json': { hashes: [createHash('sha256').update(salt + name).digest('hex')] },
    'gates.local.json': { secrets: { realCreators: { listFile: 'creators.json', salt } } },
    'screens/page.test.ts': "import assert from 'node:assert/strict';\nimport { test } from 'node:test';\n"
      + `test('x', () => { assert.equal('${name}', 'b'); });\n`,
    'screens/net.ts': `export const host = 'https://${HOST}/x';\nexport const key = '${key}';\n`
      + `export const priceCents = 5;\nexport const half = priceCents / 2;\n`,
  });
  const never = (await doctorReport(dir)).findings.filter((f) => /^(secret|live|money)\//.test(f.rule));
  for (const kind of ['live', 'money', 'secret']) assert.ok(never.some((f) => f.rule.startsWith(kind)), `${kind}: ${rules(never).join()}`);
  assert.ok(never.some((f) => f.rule === 'secret/real-creator'), rules(never).join());
  for (const f of never) edit(dir, f.file, f.rule, 1);
  const after = await doctorRules(dir);
  for (const rule of [...rules(never), 'held/never']) assert.ok(after.includes(rule), `${rule} is still red: ${after.join()}`);
  assert.equal((await gates(dir)).status, 1);
});

test('only a new folder named in movedIn can be held, and it brings its own tsconfig.json', async (t) => {
  const { dir } = moved(t);
  put(dir, { 'packages/app/old.ts': 'export const at = (xs: string[]): string => xs[0]!;\n' });
  edit(dir, 'packages/app/old.ts', 'types/non-null', 1);
  const found = await doctorRules(dir);
  assert.ok(found.includes('held/outside') && found.includes('types/non-null'), found.join());
  rmSync(join(dir, 'packages/app/old.ts'));
  assert.equal((await held(dir, '--init')).status, 0, 'the change that brings the folder may write its list again');

  setLock(dir, { movedIn: [...movedIn, { dir: 'packages/', reason: 'an attempt to excuse our own code' }] });
  assert.ok((await doctorRules(dir)).includes('held/not-new'));
  setLock(dir, { movedIn });
  put(dir, { 'screens/tsconfig.json': { include: ['src'] }, 'tsconfig.json': { include: ['**/*.ts'] } });
  const ts = await doctorRules(dir);
  assert.ok(ts.includes('held/tsconfig') && ts.includes('held/root-tsconfig'), ts.join());

  setLock(dir, { movedIn: undefined });
  const gone = await doctorRules(dir);
  assert.ok(gone.includes('held/no-folder') && gone.includes('types/non-null'), gone.join());
});

test('movedIn takes plain separate folders with a reason, and sync keeps it', (t) => {
  const reason = 'the old app, written to looser rules';
  for (const dir of ['', '.', './', '/', '../x/', 'a/../b/', '/a/', 'a', '.agents/', 'a//b/', '*/']) {
    assert.notEqual(movedInProblem([{ dir, reason }]), null, dir);
  }
  for (const bad of [{}, [], 'a/', [{ dir: 'a/' }], [{ dir: 'a/', reason: ' ' }], [{ dir: 'a/', reason }, { dir: 'a/b/', reason }],
    [{ dir: 'a/', reason }, { dir: 'A/', reason }]]) assert.notEqual(movedInProblem(bad), null, JSON.stringify(bad));
  assert.equal(movedInProblem([{ dir: 'a/', reason }, { dir: 'ab/c/', reason }]), null);
  const dir = makeTmp(t, 'held-params');
  init(dir, { ...params, movedIn }, { git: false });
  sync(dir);
  const lock = readLock(dir);
  assert.ok(typeof lock !== 'string');
  assert.deepEqual(lock.params.movedIn, movedIn);
  const exclude = field(read(dir, 'tsconfig.json'), 'exclude');
  assert.ok(Array.isArray(exclude) && exclude.includes('screens'));
  assert.match(readFileSync(join(dir, '.github/CODEOWNERS'), 'utf8'), /^\/gates\.held\.json /m);
  assert.match(readFileSync(join(dir, '.github/workflows/verify.yml'), 'utf8'), /fetch-depth: 0$/m);
  setLock(dir, { movedIn: [{ dir: '../x/', reason }] });
  const bad = readLock(dir);
  assert.ok(typeof bad === 'string' && bad.includes('movedIn'));
});

test('a repo without movedIn is stamped and checked as before', async (t) => {
  const dir = makeTmp(t, 'held-absent');
  init(dir, params);
  assert.equal(existsSync(join(dir, LIST)), false);
  for (const s of kitFiles(params, '')) assert.doesNotMatch(s.body, /gates\.held|movedIn|held \. --lower/, s.path);
  assert.match(readFileSync(join(dir, '.github/workflows/verify.yml'), 'utf8'), /fetch-depth: 2$/m);
  put(dir, { [PAGE]: page(1) });
  const r = await doctorReport(dir);
  assert.ok(rules(r.findings).includes('types/non-null') && r.held === 0 && r.heldLines.length === 0);
  assert.doesNotMatch((await gates(dir)).stdout, /held/);
});

const hit = (file: string, rule: string, line = 1): V2Finding =>
  ({ gate: 'g', rule, file, line, message: 'm', fix: 'f', see: 's', severity: 'error', kind: 'safety' });
/** A small repo whose trunk has nothing yet, with these folders and this list beside it. */
function small(t: TestContext, folders: unknown, list: string | Record<string, unknown>): string {
  const dir = makeTmp(t, 'held-small'), first = join(MADE, 'small');
  if (!existsSync(first)) {
    git(MADE, 'init', '-q', '-b', 'main', first);
    git(first, 'commit', '-q', '--allow-empty', '-m', 'trunk');
  }
  cpSync(first, dir, { recursive: true });
  put(dir, { 'kit.lock': { params: { movedIn: folders } }, [LIST]: list });
  return dir;
}

test('exactly these rules may be held: a rule joins them only together with this test', (t) => {
  const may = `layout/ cross-process deep-import layer-order outside-slice pure-ambient pure-imports-impure pure-io-import slice-budget unresolved-import
    imports/ cycle
    layers/ inversion
    dead/ unused-export
    types/ banned-type double-cast explicit-any json-parse-cast non-null switch-no-default
    suppress/ as-any
    async/ executor-return fetch-alias fetch-no-timeout floating-promise poll-recursion retry-loop retry-recursion then-without-catch unbounded-promise
    errors/ swallowed-catch swallowed-promise-catch
    react/ raw-use-effect
    flaky/ fixed-sleep retry
    tests/ early-return no-assertion
    ast-grep/ ban-empty-catch ban-floating-json-parse-unvalidated ban-handrolled-retry-loop ban-unbounded-fetch-no-timeout ban-unbounded-promise-all
      v2-double-cast v2-fetch-alias v2-fetch-init-unseen v2-fetch-no-signal v2-json-parse-cast v2-raw-use-effect-ts v2-raw-use-effect-tsx
      v2-swallowed-promise-catch v2-unbounded-promise-combinator v2-void-catch v3-mutating-array-sort v3-symlink-main-guard`;
  let family = '';
  const wanted = may.split(/\s+/).flatMap((w) => { if (w.endsWith('/')) { family = w; return []; } return [family + w]; });
  const never = ['secret/real-creator', 'secret/generic', 'live/host-literal', 'money/division', 'role-check', 'migrations/gap', 'exemptions/legacy-marker',
    'suppress/lint-disable', 'suppress/skipped-test', 'security/plain-http', 'scars/missing-guard', 'ci-physics/pr-write-creds', 'config/exclude-grew',
    'law/blob-size', 'source/tracked-ignored', 'kit/drift', 'tool/failed', 'types/a-rule-added-later'];
  const folders = [...movedIn, { dir: 'old/', reason: 'a second folder that moved in' }], ones = Object.fromEntries([...wanted, ...never].map((r) => [r, 1]));
  const dir = small(t, folders, { version: 1, gates: { [DIR]: { [PAGE]: ones }, 'old/': { 'old/a.ts': { 'types/non-null': 1 } } } });
  // The repeat of one finding is one finding, as in the report.
  const found = [...[...wanted, ...never].map((r) => hit(PAGE, r)),
    hit(PAGE, 'types/non-null'), hit('old/a.ts', 'types/non-null'), hit('src/a.ts', 'types/non-null')];
  const r = applyHeld(dir, found);
  assert.deepEqual(r.findings.map((f) => `${f.file} ${f.rule}`), [...never.map((x) => `${PAGE} ${x}`), 'src/a.ts types/non-null']);
  assert.deepEqual(rules(r.problems), ['held/never']);
  assert.equal(r.held, wanted.length + 1);
  assert.deepEqual(r.lines.map((l) => l.replace(/, on.*/, '')), [`held: ${wanted.length} old finding(s) in screens/`, 'held: 1 old finding(s) in old/']);
});

test('a list or folder that cannot be read holds nothing and is red', (t) => {
  const found = [hit(PAGE, 'types/non-null')];
  const one = (n: unknown): Record<string, unknown> => ({ version: 1, gates: { [DIR]: { [PAGE]: { 'types/non-null': n } } } });
  for (const list of ['{', '[]', { version: 2, gates: {} }, { version: 1 }, one(0), one(1.5), one('1'), { version: 1, gates: { [DIR]: 1 } },
    { version: 1, gates: { [DIR]: { [PAGE]: 1 } } }]) {
    const r = applyHeld(small(t, movedIn, list), found);
    assert.deepEqual([r.findings, r.held, r.problems.map((p) => [p.rule, p.file])], [found, 0, [['held/bad-list', LIST]]], JSON.stringify(list));
  }
  const r = applyHeld(small(t, [{ dir: '../x/', reason: 'long enough to count' }], one(1)), found);
  assert.deepEqual([r.findings, r.held, r.problems.map((p) => [p.rule, p.file])], [found, 0, [['held/bad-folder', 'kit.lock']]]);
});

test('held --init names what it can never hold in the folder, and refuses when a check did not run', async (t) => {
  const dir = small(t, movedIn, { version: 1, gates: {} }), said: string[] = [];
  t.mock.method(process.stdout, 'write', (text: string) => { said.push(text); return true; });
  const run = (...found: V2Finding[]): Promise<number> => { said.length = 0; return heldMain(dir, '--init', () => Promise.resolve(found)); };
  const first = await run(hit(PAGE, 'types/non-null'),
    hit(PAGE, 'money/division'), hit(PAGE, 'money/division', 2), hit(PAGE, 'live/host-literal'), hit('src/a.ts', 'role-check'));
  const lines = said.join('');
  const second = await run(hit(PAGE, 'tool/failed'));
  const refused = said.join('');
  t.mock.restoreAll();
  assert.deepEqual([first, second], [0, 1]);
  assert.equal(lines, 'held: 1 finding(s) held in screens/ (gates.held.json)\nheld: never held, fix these: live/host-literal 1, money/division 2\n');
  assert.match(refused, /refused: a check did not run/);
  assert.equal(runTs(HELD, ['held', dir, '--raise']).status, 2);
});

test('a tsconfig.json covers what its files, include and exclude say', (t) => {
  const dir = small(t, movedIn, { version: 1, gates: {} }), code = ['screens/a.ts', 'screens/lib/b.tsx', 'screens/c.d.mts'];
  const bare = (own: Record<string, unknown>, root: Record<string, unknown> = { include: ['src'] }): string[] => {
    put(dir, { 'screens/tsconfig.json': own, 'tsconfig.json': root });
    return tsconfigProblems(dir, [...code, 'screens/tsconfig.json', 'screens/x.css', 'src/a.ts'])
      .map((p) => `${p.rule} ${p.file} ${/(\d+) file/.exec(p.message)?.[1] ?? ''}`);
  };
  assert.deepEqual(bare({}), []);
  assert.deepEqual(bare({ files: ['./a.ts', 'c.d.mts'], include: ['lib'] }), []);
  assert.deepEqual(bare({ files: ['a.ts'] }), ['held/tsconfig screens/tsconfig.json 2']);
  assert.deepEqual(bare({ exclude: ['lib/'] }), ['held/tsconfig screens/tsconfig.json 1']);
  assert.deepEqual(bare({}, {}), ['held/root-tsconfig tsconfig.json 3']);
});
