import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { inspect } from 'node:util';
import { isRecord, parseJson } from '../contract/contract.api.ts';
import { ConfigError, DEFAULTS, loadConfig, loadRepoConfig, parseConfig } from './config.ts';
import type { EngineConfig } from './config.ts';
import { check, GATE_IDS, runGates } from './engine.ts';
import { docLinks } from './gates/doc-links.ts';
import { sliceLayout } from './gates/slice-layout.ts';
import { ENGINE_ROOT, formatText } from './report.ts';
import { readClaims } from './prepare.ts';
import { trustTier } from './tier.ts';
import { deadExportFindings } from './v2/layer-order.ts';
import { graphOfFiles } from './v2/pass.fixture.ts';

const TODAY = '2026-12-09';
const temps: string[] = [];
const repo = (files: Record<string, string>): string => {
  const root = mkdtempSync(join(tmpdir(), 'siso-gates-gates-'));
  temps.push(root);
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  return root;
};
after(() => { for (const t of temps) rmSync(t, { recursive: true, force: true }); });

test('the claims file is read in either shape, and a configured file that would check nothing throws', () => {
  const claims = (list: unknown): string => repo({ 'c.json': JSON.stringify(list) });
  const shapes = readClaims(claims({ claims: [
    { id: 'a', wrong: 'box has 12 ?gb', truth: 'The box has 32 GB.', allowed: { 'docs/x.md': 1 } },
    { id: 'b', pattern: 'kettle boils in 1 ?s', reason: 'Measured at 90 s.' },
  ] }), 'c.json');
  assert.deepEqual(shapes, [
    { id: 'a', wrong: 'box has 12 ?gb', truth: 'The box has 32 GB.', allowed: { 'docs/x.md': 1 } },
    { id: 'b', wrong: 'kettle boils in 1 ?s', truth: 'Measured at 90 s.', allowed: {} },
  ]);
  assert.deepEqual(readClaims(repo({}), null), []);
  assert.throws(() => readClaims(repo({}), 'c.json'), /claims\.file c\.json does not exist/);
  assert.throws(() => readClaims(claims({ claims: [] }), 'c.json'), /lists no claims/);
  for (const shape of [{}, { claims: 'not a list' }, { claims: { a: 1 } }]) {
    assert.throws(() => readClaims(claims(shape), 'c.json'), /lists no claims/, JSON.stringify(shape));
  }
  assert.throws(() => readClaims(claims({ claims: [{ id: 'a', wording: 'x' }] }), 'c.json'), /claim 1: no id or no wrong\/pattern/);
  const own = JSON.parse(readFileSync(join(ENGINE_ROOT, 'corpus/RETIRED-CLAIMS.json'), 'utf8')) as { claims: unknown[] };
  assert.ok(own.claims.length > 0);
  assert.equal(readClaims(ENGINE_ROOT, 'corpus/RETIRED-CLAIMS.json').length, own.claims.length);
});

test('runGates loads claims.file only when retired-claims is selected, and rejects unknown gates first', async () => {
  const cfg = parseConfig({ claims: { file: 'missing-claims.json' } });
  const root = repo({ 'src/ok.ts': 'export const x = 1;\n' });
  assert.deepEqual((await runGates(root, cfg, { today: TODAY, only: [] })).gates, []);
  const { timings } = await runGates(root, cfg, { today: TODAY, only: [] });
  assert.ok(Math.abs(timings.scanMs + timings.gatesMs - timings.totalMs) <= 2, 'the scan and the gates are the whole');
  assert.deepEqual((await runGates(root, cfg, { today: TODAY, only: ['float-money'] })).gates, ['float-money']);
  await assert.rejects(() => runGates(root, cfg, { today: TODAY, only: ['retired-claims'] }), /claims\.file missing-claims\.json does not exist/);
  await assert.rejects(() => runGates(root, cfg, { today: TODAY }), /claims\.file missing-claims\.json does not exist/);
  await assert.rejects(() => runGates(root, cfg, { today: TODAY, only: ['bogus-gate'] }), /unknown gate\(s\): bogus-gate/);
});

test('the engine on itself is green, and teeth RUNS every rules.json row on its fixture: every one bites', async () => {
  const r = await check(ENGINE_ROOT, loadConfig(join(ENGINE_ROOT, 'gates.config.json')), { today: TODAY });
  assert.deepEqual(r.comparison.regressions.map((f) => `${f.file}:${f.line} ${f.rule}`), []);
  assert.equal(r.exitCode, 0);
  assert.match(formatText(r, ENGINE_ROOT), /^PASS: \d+ files scanned in \d+ ms, gates \d+ ms, total \d+ ms$/m);
  const rows = (JSON.parse(readFileSync(join(ENGINE_ROOT, 'rules.json'), 'utf8')) as { rules: unknown[] }).rules.length;
  assert.ok(rows >= GATE_IDS.length, `rules.json has ${rows} rows; the ${GATE_IDS.length} engine gates alone need ${GATE_IDS.length}`);
  assert.equal(r.metrics['poteto-audit']?.['doctrineRules'], rows);
  assert.equal(r.metrics['poteto-audit']?.['rulesWithTeeth'], rows);
});

test('teeth: a gate that misses its fixture, a command that passes or cannot run, and an expired rule are red', async () => {
  const root = repo({
    'clean/src/ok.ts': 'export const x = 1;\n',
    'rules.json': JSON.stringify({ rules: [
      { id: 'no-bite', gate: 'float-money', fixture: 'clean', reviewBy: '2027-01-01' },
      { id: 'cmd-pass', gate: `${process.execPath} -e process.exit(0)`, fixture: 'clean', reviewBy: '2027-01-01' },
      { id: 'cmd-bite', gate: `${process.execPath} -e process.exit(1)`, fixture: 'clean', reviewBy: '2027-01-01' },
      { id: 'cmd-broken', gate: `${process.execPath} -e process.exit(127)`, fixture: 'clean', reviewBy: '2027-01-01' },
      { id: 'old', gate: 'float-money', fixture: 'missing-dir', reviewBy: '2026-01-01' },
      { id: 'far', gate: 'float-money', fixture: 'clean', reviewBy: '2027-12-01' },
    ] }),
  });
  const cfg = parseConfig({ audit: { doctrineFiles: ['rules.json'] } });
  const r = await runGates(root, cfg, { only: ['poteto-audit'], today: TODAY });
  const got = r.findings.filter((f) => f.rule.startsWith('teeth/')).map((f) => `${f.rule} ${f.message.split(':')[0]}`).toSorted();
  assert.deepEqual(got, [
    'teeth/broken-gate rule cmd-broken',
    'teeth/expired rule old',
    'teeth/missing-fixture rule old',
    'teeth/no-teeth rule cmd-pass',
    'teeth/no-teeth rule far',
    'teeth/no-teeth rule no-bite',
    'teeth/review-too-far rule far',
  ]);
  assert.equal(r.metrics['poteto-audit']?.['rulesWithTeeth'], 1);
});

test('factory ratio: globs that match nothing are reported, never read as a clean 0', async () => {
  const root = repo({ 'lib/a.ts': 'export const a = 1;\n' });
  const blind = await runGates(root, parseConfig({ audit: { factoryGlobs: ['ops/**'], productGlobs: ['apps/**'] } }), { only: ['poteto-audit'], today: TODAY });
  assert.ok(blind.findings.some((f) => f.rule === 'audit/factory-ratio-blind'));
  assert.equal(blind.metrics['poteto-audit']?.['factoryRatio'], null);
  const heavy = repo({ 'ops/a.ts': 'export const a = 1;\nexport const b = 2;\n', 'apps/x.ts': 'export const c = 3;\n' });
  const r = await runGates(heavy, parseConfig({ audit: { factoryGlobs: ['ops/**'], productGlobs: ['apps/**'] } }), { only: ['poteto-audit'], today: TODAY });
  assert.equal(r.metrics['poteto-audit']?.['factoryRatio'], 0.667);
  assert.ok(r.findings.some((f) => f.rule === 'audit/factory-ratio'));
});

for (const mode of ['dir', 'file'] as const) {
  test(`baseline (${mode}): adopt, pass on rerun, fail only on a new finding, shrink only`, async () => {
    const root = repo({ 'src/a.ts': 'export const fee = (amountCents: number) => amountCents * 0.15;\n' });
    const base = join(root, '..', `${root.split('/').pop()}-baseline${mode === 'file' ? '.json' : ''}`);
    temps.push(base);
    const run = (extra: Partial<NonNullable<Parameters<typeof check>[2]>>) => check(root, DEFAULTS, { only: ['float-money'], today: TODAY, baseline: base, ...extra });
    assert.equal((await run({})).exitCode, 1, 'no baseline: the finding is new');
    assert.equal((await run({ writeBaseline: 'init' })).write?.written, true);
    const second = await run({});
    assert.equal(second.exitCode, 0);
    assert.equal(second.comparison.baselined, 1);
    writeFileSync(join(root, 'src/b.ts'), 'export const tip = (priceCents: number) => priceCents * 0.2;\n');
    const third = await run({});
    assert.equal(third.exitCode, 1);
    assert.deepEqual(third.comparison.regressions.map((f) => f.file), ['src/b.ts']);
    const grow = await run({ writeBaseline: 'shrink' });
    assert.equal(grow.write?.written, false, 'a new finding is never added by --write-baseline');
    assert.equal(grow.exitCode, 1);
    rmSync(join(root, 'src/b.ts'));
    writeFileSync(join(root, 'src/a.ts'), 'export const fee = (amountCents: number) => Math.floor(amountCents * 15 / 100);\n');
    const fixed = await run({});
    assert.equal(fixed.exitCode, 0);
    assert.equal(fixed.comparison.improved, 1);
    assert.equal((await run({ writeBaseline: 'shrink' })).write?.written, true);
    writeFileSync(join(root, 'src/a.ts'), 'export const fee = (amountCents: number) => amountCents * 0.15;\n');
    assert.equal((await run({})).exitCode, 1, 'after shrinking, the old finding coming back is new');
  });
}

test('frozen files: rewrite findings are skipped, safety findings are not', async () => {
  const root = repo({
    'locks.list': '# id file:line anchor\nher-flow/one src/locked.ts:1 export\n',
    // The key header is assembled here so this test file itself holds no secret-shaped line.
    'src/locked.ts': `export const ok = (user: { role: string }) => user.role === 'admin';\n${['-----BEGIN', 'PRIVATE', 'KEY-----'].join(' ')}\n`,
  });
  const cfg = parseConfig({ frozen: { lockLists: ['locks.list'] } });
  const r = await runGates(root, cfg, { only: ['capability-not-role', 'secret-scan'], today: TODAY });
  assert.equal(r.frozenFiles, 1);
  assert.equal(r.frozenSkipped, 1);
  assert.deepEqual(r.findings.map((f) => f.rule), ['secret/private-key']);
});

test('config: unknown keys and wrong types are refused, so a typo never turns a gate off', () => {
  assert.throws(() => parseConfig({ layuot: {} }), /unknown key "layuot"/);
  assert.throws(() => parseConfig({ layout: { slice: [] } }), /unknown key "slice"/);
  assert.throws(() => parseConfig({ bundleBytes: '1' }), /must be number/);
  assert.throws(() => parseConfig({ migrations: { dirs: [{ dir: 'x', numbering: 'date' }] } }), /numbering/);
  assert.throws(() => parseConfig({ migrations: { dirs: [{ dir: 'x', pinned: [] }] } }), /unknown key "pinned"/);
  const ok = parseConfig({ claims: { file: 'c.json' }, migrations: { dirs: [{ dir: 'db/m/', pinnedDuplicates: ['0001'] }] } });
  assert.equal(ok.claims.file, 'c.json');
  assert.equal(ok.migrations.dirs[0]?.dir, 'db/m');
  assert.equal(ok.migrations.dirs[0]?.numbering, 'sequence');
});

test('unknown gate names are refused', async () => {
  await assert.rejects(runGates(ENGINE_ROOT, DEFAULTS, { only: ['flaot-money'], today: TODAY }), /unknown gate/);
});

test('cli: exit 2 on a bad config, 1 with Fix/See printed on a finding, 0 on clean', () => {
  const cli = join(ENGINE_ROOT, 'packages/gates/bin/siso-gates.ts');
  const root = repo({ 'bad.json': '{"nope": 1}', 'src/a.ts': 'export const x = (amountCents: number) => amountCents * 1.5;\n' });
  const bad = spawnSync(process.execPath, [cli, 'check', '--root', root, '--config', join(root, 'bad.json')], { encoding: 'utf8' });
  assert.equal(bad.status, 2);
  const red = spawnSync(process.execPath, [cli, 'check', '--root', root, '--only', 'float-money', '--today', TODAY], { encoding: 'utf8' });
  assert.equal(red.status, 1);
  assert.match(red.stdout, /FAIL float-money src\/a\.ts:1 \[money\/float-arith\][^\n]*\n {2}Fix: [^\n]+\n {2}See: \S*float-money\.ts/);
  const clean = spawnSync(process.execPath, [cli, 'check', '--root', root, '--only', 'secret-scan', '--today', TODAY], { encoding: 'utf8' });
  assert.equal(clean.status, 0, clean.stdout + clean.stderr);
  assert.equal(spawnSync(process.execPath, [cli, 'nope'], { encoding: 'utf8' }).status, 2);
});

test('anchor-lock: a missing list, a missing file, a bad line and a removed anchor are red; held anchors are counted', async () => {
  const base = {
    'locks/ui.list': '# locked\nnav-a src/nav.html:1 <a href="/a">A</a>\nnav-b src/gone.html:1 <b>B</b>\nthis line has no ref\n',
    'src/nav.html': '<a href="/a">A</a>\n',
  };
  const run = async (files: Record<string, string>, lists: string[]): Promise<{ rules: string[]; held: unknown }> => {
    const r = await runGates(repo(files), parseConfig({ frozen: { lockLists: lists } }), { only: ['anchor-lock'], today: TODAY });
    return { rules: r.findings.map((f) => `${f.rule} ${f.file}:${f.line}`).toSorted(), held: r.metrics['anchor-lock']?.['held'] };
  };
  assert.deepEqual(await run(base, ['locks/ui.list', 'locks/missing.list']), {
    rules: ['anchor-lock/bad-line locks/ui.list:4', 'anchor-lock/missing-file locks/ui.list:3', 'anchor-lock/missing-list locks/missing.list:1'],
    held: 1,
  });
  const moved = await run({ ...base, 'src/nav.html': '<header></header>\n<a href="/a">A</a>\n' }, ['locks/ui.list']);
  assert.ok(!moved.rules.some((r) => r.startsWith('anchor-lock/anchor-gone')), 'a shifted line still holds');
  const gone = await run({ ...base, 'src/nav.html': '<a href="/a">Ay</a>\n' }, ['locks/ui.list']);
  assert.ok(gone.rules.includes('anchor-lock/anchor-gone src/nav.html:1'));
});

test('secrets.allFiles: real creators are looked for in every file, not only tests (off by default)', async () => {
  const salt = 'drill-salt:';
  const token = 'zzqqdrillname';
  const files = {
    'creators.json': JSON.stringify({ hashes: [createHash('sha256').update(salt + token).digest('hex')] }),
    'src/page.ts': `export const who = '${token}';\n`,
  };
  const run = async (allFiles: boolean): Promise<string[]> => {
    const cfg = parseConfig({ secrets: { realCreators: { listFile: 'creators.json', salt }, allFiles } });
    return (await runGates(repo(files), cfg, { only: ['secret-scan'], today: TODAY })).findings.map((f) => `${f.rule} ${f.file}`);
  };
  assert.deepEqual(await run(false), []);
  const hits = await run(true);
  assert.equal(hits.length, 1);
  assert.match(hits[0] ?? '', /real-creator src\/page\.ts$/);
  assert.ok(!hits.join('').includes(token), 'the name is never printed');
});

const PASTED = 'zzqqdrillname', A_HASH = createHash('sha256').update(`drill-salt:${PASTED}`).digest('hex');
/** Runs the gates on a repo whose list of real people holds `text` (null: the setting names a file that is not there). */
const withPeople = (text: string | null, only?: readonly string[]): Promise<unknown> => {
  const files = { 'src/a.test.ts': 'export const a = 1;\n', ...(text === null ? {} : { 'people.json': text }) };
  const cfg = parseConfig({ secrets: { realCreators: { listFile: 'people.json', salt: 'drill-salt:' } } });
  return runGates(repo(files), cfg, { today: TODAY, ...(only ? { only } : {}) });
};
const refused = (why: RegExp) => (e: unknown): boolean => {
  const said = inspect(e);
  assert.match(said, why);
  assert.match(said, /secrets\.realCreators\.listFile people\.json/, 'it names the setting and the file');
  assert.ok(!said.includes(PASTED), 'whatever was pasted into the list is never printed');
  return true;
};

test('a list of real people that is missing is refused, not read as nobody', async () => {
  await assert.rejects(withPeople(null), refused(/does not exist/));
});

test('a list of real people with no hashes in it is refused', async () => {
  for (const text of ['{}', '{"hash": []}', '{"hashes": "x"}', '"x"', 'null']) await assert.rejects(withPeople(text), refused(/has no "hashes" list/), text);
});

test('an empty list of real people is refused, in either shape', async () => {
  for (const text of ['{"hashes": []}', '[]']) await assert.rejects(withPeople(text), refused(/lists nobody/), text);
});

test('a value that is not a sha256 is refused by its place in the list, and never printed', async () => {
  for (const bad of [PASTED, '', A_HASH.slice(1), `${A_HASH}0`, A_HASH.toUpperCase(), `${A_HASH}\n`, 7, null, { name: PASTED }]) {
    await assert.rejects(withPeople(JSON.stringify({ hashes: [A_HASH, bad] })), refused(/hash 2 is not a sha256/), JSON.stringify(bad));
  }
});

test('a list of real people that is not JSON is refused without printing what is in it', async () => {
  await assert.rejects(withPeople(`${PASTED}\n`), refused(/is not valid JSON/));
});

test('a good list loads in either shape, and only secret-scan asks for one', async () => {
  for (const text of [JSON.stringify({ hashes: [A_HASH] }), JSON.stringify([A_HASH])]) await assert.doesNotReject(withPeople(text));
  await assert.doesNotReject(withPeople(null, ['float-money']));
  await assert.rejects(withPeople(null, ['secret-scan']), refused(/does not exist/));
});

test('gates.local.json: the repo vocabulary merges on top of the kit config, and may only add or tighten', () => {
  const kit = JSON.stringify({ layout: { slices: ['apps/*'] }, migrations: { reasonMin: 12 } });
  const load = (local: unknown): EngineConfig => loadRepoConfig(repo({ 'gates.config.json': kit, 'gates.local.json': JSON.stringify(local) }));
  const c = load({ layout: { slices: ['modules/*'] }, migrations: { reasonMin: 20, frozenLedger: 'db/ledger.json' }, secrets: { allFiles: true } });
  assert.deepEqual(c.layout.slices, ['apps/*', 'modules/*']);
  assert.equal(c.migrations.reasonMin, 20);
  assert.equal(c.migrations.frozenLedger, 'db/ledger.json');
  assert.equal(c.secrets.allFiles, true);
  assert.throws(() => load({ exclude: ['apps/**'] }), (e: unknown) => e instanceof ConfigError && /would turn a check off/.test(e.message));
  assert.throws(() => load({ migrations: { reasonMin: 4 } }), /weaker than the kit's 12/);
  assert.throws(() => load({ migrations: { discover: false } }), /strict value/);
  assert.throws(() => load({ migrations: { allowMarker: 'ok:' } }), /cannot be changed locally/);
  // Lower is stricter for these: raising them locally is a weakening.
  assert.throws(() => load({ bundleBytes: DEFAULTS.bundleBytes + 1 }), /weaker than the kit's/);
  assert.throws(() => load({ audit: { sleepMinMs: DEFAULTS.audit.sleepMinMs + 1 } }), /weaker than the kit's/);
  assert.throws(() => load({ layout: { sliceBudgetCodeLoc: DEFAULTS.layout.sliceBudgetCodeLoc + 1 } }), /weaker than the kit's/);
  assert.deepEqual(loadRepoConfig(repo({ 'gates.config.json': kit })).layout.slices, ['apps/*'], 'no local file: the kit config alone');
});

// Audit G2 (K1): the baseline is a regression guard, never a grade. Debt it holds caps the tier; it never reads T3.
test('trustTier: baselined hard findings cap the tier at T1 or T0 and are named; omitting them keeps the old grades', () => {
  assert.deepEqual(trustTier({ files: 10, hard: 0, soft: 0 }), { tier: 'T3', reason: 'every gate clean' });
  assert.deepEqual(trustTier({ files: 10, hard: 0, soft: 0, baselinedHard: 0, baselinedSoft: 0 }), { tier: 'T3', reason: 'every gate clean' });
  assert.equal(trustTier({ files: 10, hard: 0, soft: 3 }).tier, 'T2');
  assert.equal(trustTier({ files: 10, hard: 2, soft: 3 }).tier, 'T1');
  assert.equal(trustTier({ files: 10, hard: 4, soft: 0 }).tier, 'T0');
  const drowning = trustTier({ files: 10, hard: 0, soft: 0, baselinedHard: 50 });
  assert.notEqual(drowning.tier, 'T3', 'planted fault: 50 baselined errors read as "every gate clean"');
  assert.equal(drowning.tier, 'T0');
  assert.match(drowning.reason, /0 new hard, 50 baselined hard.*debt caps tier at T0/);
  const some = trustTier({ files: 10, hard: 0, soft: 0, baselinedHard: 2 });
  assert.equal(some.tier, 'T1');
  assert.match(some.reason, /0 new hard, 2 baselined hard.*debt caps tier at T1/);
  assert.equal(trustTier({ files: 10, hard: 2, soft: 0, baselinedHard: 2 }).tier, 'T0', 'new plus baselined hard beyond t1MaxHard');
  assert.equal(trustTier({ files: 10, hard: 0, soft: 0, baselinedSoft: 3 }).tier, 'T2', 'baselined warnings are soft debt too');
});

test('cli: a baseline that holds every error keeps the regression exit 0 but never prints T3, and fails a T3 floor', () => {
  const cli = join(ENGINE_ROOT, 'packages/gates/bin/siso-gates.ts');
  const root = repo({ 'src/a.ts': 'export const fee = (amountCents: number) => amountCents * 0.15;\n' });
  const base = `${root}-baseline.json`;
  temps.push(base);
  const gates = (...extra: string[]) => spawnSync(
    process.execPath,
    [cli, '--repo', root, '--only', 'float-money', '--today', TODAY, '--baseline', base, ...extra],
    { encoding: 'utf8' },
  );
  assert.equal(gates('--init-baseline').status, 0);
  const regression = gates();
  assert.equal(regression.status, 0, `the regression check passes: nothing grew\n${regression.stdout}${regression.stderr}`);
  assert.match(regression.stdout, /Trust Tier T1: 0 hard, \d+ soft, 1 baselined hard \(0 new hard, 1 baselined hard/);
  assert.doesNotMatch(regression.stdout, /Trust Tier T3/);
  const floor = gates('--fail-below', 'T3');
  assert.equal(floor.status, 1, 'a T3 floor is not met by a tree holding baselined errors');
  assert.match(floor.stdout, /below the floor T3/);
  const json = gates('--json');
  const parsed: unknown = JSON.parse(json.stdout);
  assert.equal(typeof parsed === 'object' && parsed !== null ? Reflect.get(parsed, 'baselinedHard') : undefined, 1);
});

test('v2/dead treats co-located *.tla.ts formal models as entry points while still flagging regular unused exports', async () => {
  const files: Record<string, string> = {
    'src/model.tla.ts': 'export let n = 0;\nexport function step(): void { n = 1; }\nexport function inv(): boolean { return n <= 1; }\n',
    'src/orphan.ts': 'export function unusedHelper(): number { return 1; }\n',
  };
  const root = repo(files);
  const g = await graphOfFiles(files);
  const hits = deadExportFindings(root, g).map((f) => `${f.rule} ${f.file}:${f.line}`);
  assert.deepEqual(hits, ['dead/unused-export src/orphan.ts:1']);
});

test('testPattern treats *.test-util.* and bare test-util.* as test helpers, not near-miss names', () => {
  const re = new RegExp(DEFAULTS.testPattern);
  for (const p of ['src/helpers.test-util.ts', 'src/test-util.ts', 'test-util.ts', 'packages/x/foo.test-util.tsx']) assert.match(p, re, p);
  for (const p of ['src/test-utilities.ts', 'src/contest-util.ts', 'src/my-test-util.ts']) assert.doesNotMatch(p, re, p);
});

const sliceBudgetHits = async (root: string, cfg: EngineConfig = DEFAULTS) =>
  (await runGates(root, cfg, { today: TODAY, only: ['slice-layout'] }));
const codeLines = (n: number): string => Array.from({ length: n }, (_, i) => `export const v${i} = ${i};`).join('\n') + '\n';
const gatesCli = (root: string, ...extra: string[]) => spawnSync(process.execPath,
  [join(ENGINE_ROOT, 'packages/gates/bin/siso-gates.ts'), '--repo', root, '--only', 'slice-layout', '--today', TODAY, ...extra], { encoding: 'utf8' });

test('slice budget counts code lines, not raw bytes: 240 KB of comments and blanks stays T3', async () => {
  const comment = `// ${'x'.repeat(76)}\n`;
  const body = `${comment.repeat(3200)}\n\n\n${codeLines(40)}`;
  assert.ok(Buffer.byteLength(body) > 240_000, 'fixture must pass the old raw-byte cliff');
  const root = repo({ 'packages/big/index.ts': body });
  const run = await sliceBudgetHits(root);
  assert.deepEqual(run.findings.filter((f) => f.rule === 'layout/slice-budget'), []);
  assert.equal(run.metrics['slice-layout']?.['maxSliceCodeLoc'], 40);
  const cli = gatesCli(root, '--fail-below', 'T3');
  assert.equal(cli.status, 0, cli.stdout + cli.stderr);
  assert.match(cli.stdout, /Trust Tier T3/);
});

test('slice budget over sliceBudgetCodeLoc is advisory info: reported, never drops T3', async () => {
  const root = repo({ 'packages/big/index.ts': codeLines(30), 'cfg.json': JSON.stringify({ layout: { sliceBudgetCodeLoc: 20 } }) });
  const cfg = loadConfig(join(root, 'cfg.json'));
  const hits = (await sliceBudgetHits(root, cfg)).findings.filter((f) => f.rule === 'layout/slice-budget');
  assert.deepEqual(hits.map((f) => [f.file, f.severity]), [['packages/big', 'info']]);
  assert.match(hits[0]?.message ?? '', /30 code lines.*advisory budget 20/);
  const cli = gatesCli(root, '--config', join(root, 'cfg.json'), '--fail-below', 'T3');
  assert.equal(cli.status, 0, cli.stdout + cli.stderr);
  assert.match(cli.stdout, /Trust Tier T3: 0 hard, 0 soft/);
  assert.match(cli.stdout, /PASS slice-layout: 0 error\(s\), 0 warning\(s\), 1 advisory/);
  // At the budget exactly is within it.
  const at = repo({ 'packages/big/index.ts': codeLines(20), 'cfg.json': JSON.stringify({ layout: { sliceBudgetCodeLoc: 20 } }) });
  assert.deepEqual((await sliceBudgetHits(at, loadConfig(join(at, 'cfg.json')))).findings.filter((f) => f.rule === 'layout/slice-budget'), []);
  assert.equal(sliceLayout.id, GATE_IDS[0], 'the budget is the slice-layout gate the engine runs');
});

test('the report counts errors, warnings and advisories apart, and the --out receipt keeps only warnings as soft', () => {
  const root = repo({
    'packages/p/index.ts': "import { q } from '../q/internal.ts';\nexport const p = q;\n",
    'packages/q/index.ts': 'export const door = 1;\n',
    'packages/q/internal.ts': 'export const q = 1;\n',
    'packages/big/index.ts': codeLines(30),
    'loose.ts': 'export const loose = 1;\n',
    'cfg.json': JSON.stringify({ layout: { sliceBudgetCodeLoc: 20 } }),
  });
  const out = join(root, 'audit.json');
  const cli = gatesCli(root, '--config', join(root, 'cfg.json'), '--out', out);
  assert.match(cli.stdout, /FAIL slice-layout: 1 error\(s\), 1 warning\(s\), 1 advisory, 1 new/, cli.stdout + cli.stderr);
  const receipt = parseJson(readFileSync(out, 'utf8'));
  assert.ok(isRecord(receipt) && Array.isArray(receipt['findings']));
  assert.deepEqual(receipt['findings'].map((f) => (isRecord(f) ? `${String(f['severity'])} ${String(f['rule'])}` : '')), ['soft layout/outside-slice']);
});

test('slice budget skips test helpers (test-util.ts, *.test-util.ts)', async () => {
  const root = repo({
    'packages/big/index.ts': codeLines(5),
    'packages/big/test-util.ts': codeLines(30),
    'packages/big/foo.test-util.ts': codeLines(30),
    'cfg.json': JSON.stringify({ layout: { sliceBudgetCodeLoc: 20 } }),
  });
  const run = await sliceBudgetHits(root, loadConfig(join(root, 'cfg.json')));
  assert.deepEqual(run.findings.filter((f) => f.rule === 'layout/slice-budget'), []);
  assert.equal(run.metrics['slice-layout']?.['maxSliceCodeLoc'], 5);
});

test('architectural boundary rules stay hard errors and fail a T3 floor', async () => {
  const root = repo({
    'apps/a/main.ts': "import { b } from '../b/main.ts';\nexport const a = b;\n",
    'apps/b/main.ts': 'export const b = 1;\n',
    'packages/p/index.ts': "import { q } from '../q/internal.ts';\nexport const p = q;\n",
    'packages/q/index.ts': 'export const door = 1;\n',
    'packages/q/internal.ts': 'export const q = 1;\n',
    'packages/r/index.ts': "export { r } from './x.contract.ts';\n",
    'packages/r/x.contract.ts': "import { s } from './y.shell.ts';\nexport const r = s;\n",
    'packages/r/y.shell.ts': 'export const s = 1;\n',
  });
  const errors = (await sliceBudgetHits(root)).findings.filter((f) => f.severity === 'error').map((f) => f.rule);
  for (const rule of ['layout/cross-process', 'layout/deep-import', 'layout/layer-order']) assert.ok(errors.includes(rule), `${rule} in ${errors.join(',')}`);
  const cli = gatesCli(root, '--fail-below', 'T3');
  assert.equal(cli.status, 1, cli.stdout + cli.stderr);
  assert.doesNotMatch(cli.stdout, /Trust Tier T3/);
});

test('slice-layout memoizes door, pure, contract and manifest ancestor checks with exact metrics parity', async () => {
  const root = repo({
    'packages/parent/slice.json': JSON.stringify({ name: 'parent' }),
    'packages/parent/index.ts': "export * from './child/door.api.ts';\nexport * from './x.contract.ts';\n",
    'packages/parent/x.contract.ts': 'export type Contract = string;\n',
    'packages/parent/data.json': '{"ok":true}\n',
    'packages/parent/impure.ts': 'export const io = 1;\n',
    'packages/parent/a.core.ts': [
      "import type { Contract } from './x.contract.ts';",
      "import data from './data.json';",
      "import { io } from './impure.ts';",
      'export const a = (c: Contract) => ({ c, data, io });',
    ].join('\n'),
    'packages/parent/b.core.ts': [
      "import { cVal } from './contracts/types.ts';",
      "import { io } from './impure.ts';",
      'export const b = () => cVal + io;',
    ].join('\n'),
    'packages/parent/contracts/types.ts': 'export const cVal = 1;\n',
    'packages/parent/child/door.api.ts': 'export const d = 1;\n',
    'packages/parent/child/secret.ts': 'export const s = 1;\n',
    'packages/caller/index.ts': [
      "import { d } from '../parent/child/door.api.ts';",
      "import { s } from '../parent/child/secret.ts';",
      'export const both = d + s;',
    ].join('\n'),
    'packages/caller/second.ts': [
      "import { d } from '../parent/child/door.api.ts';",
      "import { s } from '../parent/child/secret.ts';",
      'export const again = d + s;',
    ].join('\n'),
    'cfg.json': JSON.stringify({ layout: { slices: ['packages/*', 'packages/parent/child'] } }),
  });
  const cfg = loadConfig(join(root, 'cfg.json'));
  const r = await sliceBudgetHits(root, cfg);
  assert.deepEqual(r.metrics['slice-layout'], {
    sourceFiles: 10,
    inSlice: 10,
    coveragePct: 100,
    inManifestSlice: 8,
    slices: 3,
    edges: 11,
    resolvedEdges: 11,
    externalEdges: 0,
    unresolvedEdges: 0,
    maxSliceCodeLoc: 12,
  });
  const hits = r.findings.map((f) => `${f.rule} ${f.file}`).toSorted();
  assert.deepEqual(hits, [
    'layout/deep-import packages/caller/index.ts',
    'layout/deep-import packages/caller/second.ts',
    'layout/pure-imports-impure packages/parent/a.core.ts',
    'layout/pure-imports-impure packages/parent/b.core.ts',
  ]);
});

test('doc-links builds trackedDirs lazily, decodes %20, keeps invalid escapes and finds sparse tracked dirs', async () => {
  class CountingSet extends Set<string> {
    iterations = 0;
    override [Symbol.iterator](): SetIterator<string> {
      this.iterations++;
      return super[Symbol.iterator]();
    }
  }
  const root = repo({
    'docs/a.md': '[ok](./b%20c.md) [bad](./%ZZ.md) [dir](./sub/)\n',
    'docs/b c.md': '# BC\n',
    'docs/%ZZ.md': '# Escaped\n',
    'docs/sub/page.md': '# Page\n',
  });
  const clean = await runGates(root, DEFAULTS, { only: ['doc-links'], today: TODAY });
  const trackedOnDisk = new CountingSet(['docs/a.md', 'docs/b c.md', 'docs/%ZZ.md', 'docs/sub/page.md']);
  const hit = await docLinks.run({ root, fileLocal: false, scan: clean.scan, config: DEFAULTS, tracked: trackedOnDisk, today: TODAY, runFixture: null });
  assert.deepEqual(hit.findings, []);
  assert.equal(trackedOnDisk.iterations, 0, 'trackedDirs must not be materialized when every link exists on disk');

  const sparseRoot = repo({
    'docs/a.md': '[sparse](./remote/dir/) [missing](./nope/)\n',
  });
  const sparse = await runGates(sparseRoot, DEFAULTS, { only: ['doc-links'], today: TODAY });
  const trackedSparse = new CountingSet(['docs/a.md', 'docs/remote/dir/file.md']);
  const miss = await docLinks.run({
    root: sparseRoot, fileLocal: false, scan: sparse.scan, config: DEFAULTS, tracked: trackedSparse, today: TODAY, runFixture: null,
  });
  assert.equal(trackedSparse.iterations, 1, 'trackedDirs is materialized at most once when a link misses disk');
  assert.deepEqual(miss.findings.map((f) => `${f.rule} ${f.message}`), ['doc-links/broken link target does not exist: ./nope/']);
});
