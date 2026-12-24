// siso-kit where it starts other programs: the stamped launcher, both linters, the type checker and a repo's own tests.
// What the kit writes and reads by itself is in siso-kit.test.ts, which starts no process.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { isRecord, parseJson } from '../packages/contract/contract.api.ts';
import { here } from '../test-support/here.ts';
import { makeTmp, put, type Ran } from '../test-support/support.ts';
import { main } from './siso-kit.ts';
import { init } from '../packages/kit/index.ts';
import { NO_PROOFS_YET, verify as verifyRepo } from '../packages/kit/kit.ts';

test('doctor prints what kit.lock switches off, and is red once the reason is gone or the stamp is too old', async (t) => {
  const dir = makeTmp(t, 'kit-doctor');
  init(dir, { name: 'client', role: 'client', liveHosts: [], trunks: [], owners: [] }, { git: false });
  const doctorCli = (...args: string[]): Promise<Ran> => here(main, 'doctor', dir, ...args);
  const offLine = `prove, 0 features proven (kit.lock params.proofsOff): ${NO_PROOFS_YET}`;
  let d = await doctorCli();
  assert.equal(d.status, 0, d.stdout + d.stderr);
  assert.equal(d.stdout, `switched off: ${offLine}\ndoctor: kit files canonical, laws hold, one lexer, locks hold, gates-v2 T3, ast-grep-v2 clean\n`);
  const asJson = parseJson((await doctorCli('--json')).stdout);
  assert.ok(isRecord(asJson));
  assert.deepEqual([asJson['ok'], asJson['findings'], asJson['switchedOff']], [true, [], [offLine]]);

  const lock = parseJson(readFileSync(join(dir, 'kit.lock'), 'utf8'));
  assert.ok(isRecord(lock) && isRecord(lock['params']));
  const unexplained = Object.fromEntries(Object.entries(lock['params']).filter(([k]) => k !== 'proofsOff'));
  put(dir, { 'kit.lock': { ...lock, params: unexplained, kitVersion: '1.2.0' } });
  d = await doctorCli();
  assert.equal(d.status, 1);
  assert.match(d.stdout, /kit\/proofs-none/);
  assert.match(d.stdout, /^doctor: [1-9]\d* finding\(s\)$/m);
  assert.doesNotMatch(d.stdout, /switched off:/, 'nothing is switched off once the reason is gone');
  assert.match(d.stdout, /kit\/stale-minor/, 'doctor carries kit/stale-minor');
});

// P15: the stamped launcher pins the kit commit in kit.lock. A kit that just prints GREEN is refused before it is imported.
test('P15: a $SISO_KIT whose main() prints "verify: GREEN" makes the stamped verify exit 2 with "kit commit mismatch"', (t) => {
  const root = makeTmp(t, 'pin');
  const GIT = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false'];
  const kitAt = (name: string): { dir: string; head: string } => {
    const dir = join(root, name);
    put(dir, { 'bin/siso-kit.ts': `export function main(): number { process.stdout.write('verify: GREEN (${name})\\n'); return 0; }\n` });
    spawnSync('git', ['init', '-q'], { cwd: dir });
    spawnSync('git', [...GIT, 'add', '-A'], { cwd: dir });
    spawnSync('git', [...GIT, 'commit', '-q', '-m', name], { cwd: dir });
    return { dir, head: spawnSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).stdout.trim() };
  };
  const real = kitAt('real-kit'), fake = kitAt('fake-kit');
  const app = join(root, 'app');
  put(app, { '.agents/siso-kit.ts': readFileSync(join(import.meta.dirname, '..', 'packages', 'kit', 'launcher.ts'), 'utf8'),
    'kit.lock': { schema: 'siso.kit-lock/2', kitRoot: real.dir, bedrockRef: real.head } });
  const env = (extra: Record<string, string>): NodeJS.ProcessEnv => {
    const e: NodeJS.ProcessEnv = { ...process.env, SISO_KIT_STORE: join(root, 'store'), ...extra };
    for (const k of ['NODE_TEST_CONTEXT', 'SISO_BEDROCK', ...(extra['CI'] === undefined ? ['CI'] : [])]) delete e[k];
    if (extra['SISO_KIT'] === undefined) delete e['SISO_KIT'];
    return e;
  };
  const verify = (extra: Record<string, string> = {}): { code: number | null; out: string } => {
    const r = spawnSync(process.execPath, ['.agents/siso-kit.ts', 'verify', '.'], { cwd: app, env: env(extra), encoding: 'utf8' });
    return { code: r.status, out: `${r.stdout}${r.stderr}` };
  };
  const pinned = verify();
  assert.equal(pinned.code, 0, pinned.out);
  assert.match(pinned.out, /verify: GREEN \(real-kit\)/);
  const spoofed = verify({ SISO_KIT: fake.dir });
  assert.equal(spoofed.code, 2, spoofed.out);
  assert.match(spoofed.out, /kit commit mismatch/);
  assert.doesNotMatch(spoofed.out, /verify: GREEN/, 'the spoofed kit was never imported');
  const plainDir = join(root, 'plain-kit');
  put(plainDir, { 'bin/siso-kit.ts': "export function main(): number { process.stdout.write('verify: GREEN\\n'); return 0; }\n" });
  assert.equal(verify({ SISO_KIT: plainDir }).code, 2, 'a kit with no commit of its own is not the pinned one');
  // V05: no unpinned escape, locally or in CI.
  for (const extra of [{}, { CI: 'true' }]) {
    const unpinned = verify({ SISO_KIT: fake.dir, SISO_KIT_UNPINNED: '1', ...extra });
    assert.equal(unpinned.code, 2, unpinned.out);
    assert.match(unpinned.out, /kit commit mismatch.*SISO_KIT_UNPINNED is refused/);
    assert.doesNotMatch(unpinned.out, /verify: GREEN/);
  }
  // V05 (re-audit #3, E5): the pinned kit with an uncommitted edit to bin/siso-kit.ts is not the pinned kit, with and
  // without CI=true; an untracked file in the kit is dirt too. An explicit $SISO_KIT that is dirty is refused; found by
  // search, the dirty checkout is skipped and the pinned commit runs from the kit store, so the edit is never imported.
  writeFileSync(join(real.dir, 'bin', 'siso-kit.ts'), "export function main(): number { process.stdout.write('verify: GREEN (edited)\\n'); return 0; }\n");
  for (const extra of [{}, { CI: 'true' }, { SISO_KIT_UNPINNED: '1' }]) {
    const strict = verify({ SISO_KIT: real.dir, ...extra });
    assert.equal(strict.code, 2, strict.out);
    assert.match(strict.out, /kit work tree is dirty: .*bin\/siso-kit\.ts/);
    assert.doesNotMatch(strict.out, /verify: GREEN/, 'the dirty kit was never imported');
    const searched = verify(extra);
    assert.equal(searched.code, 0, searched.out);
    assert.match(searched.out, /verify: GREEN \(real-kit\)/, 'the pinned commit ran');
    assert.doesNotMatch(searched.out, /\(edited\)/, 'the dirty edit was never imported');
  }
  const storeStatus = spawnSync('git', ['status', '--porcelain'], { cwd: join(root, 'store', real.head), encoding: 'utf8' });
  assert.equal(storeStatus.stdout, '', 'it ran from a clean store copy');
  assert.match(readFileSync(join(real.dir, 'bin', 'siso-kit.ts'), 'utf8'), /edited/, 'the dirty checkout is never touched');
  spawnSync('git', ['checkout', '--', 'bin/siso-kit.ts'], { cwd: real.dir });
  writeFileSync(join(real.dir, 'bin', 'extra.ts'), 'export const x = 1;\n');
  assert.equal(verify({ SISO_KIT: real.dir }).code, 2, 'an untracked file in the kit is dirt');
  rmSync(join(real.dir, 'bin', 'extra.ts'));
  assert.equal(verify({ SISO_KIT: real.dir }).code, 0, 'clean at the pinned commit again');
  // A hand-edited kit.lock that pins another commit is refused the same way.
  put(app, { 'kit.lock': { schema: 'siso.kit-lock/2', kitRoot: real.dir, bedrockRef: fake.head } });
  const foreign = verify();
  assert.equal(foreign.code, 2, foreign.out);
  assert.match(foreign.out, /kit commit mismatch/);
  assert.doesNotMatch(foreign.out, /verify: GREEN/);
});

test("a new repo's check:fast, which the end-of-turn hook runs, is green as stamped and red on a type error", (t) => {
  const dir = makeTmp(t, 'kit-check-fast');
  init(dir, { name: 'check-fast', role: 'client', liveHosts: [], trunks: ['main'], owners: ['@acme/ci'] }, { git: true });
  assert.ok(existsSync(join(dir, '.git')), 'a new folder becomes a repo');
  const pkg = parseJson(readFileSync(join(dir, 'package.json'), 'utf8'));
  const script = isRecord(pkg) && isRecord(pkg['scripts']) ? String(pkg['scripts']['check:fast']) : '';
  const [node, launcher, ...args] = script.split(' ');
  assert.deepEqual([node, launcher], ['node', '.agents/siso-kit.ts'], script);
  // The launcher refuses a kit with uncommitted changes, so run the script's own arguments on this checkout.
  const fast = () => spawnSync(process.execPath, [join(import.meta.dirname, 'siso-kit.ts'), ...args], { cwd: dir, encoding: 'utf8' });
  const clean = fast();
  assert.equal(clean.status, 0, clean.stdout + clean.stderr);
  put(dir, { 'packages/app/index.ts': 'export const greet = (who: string): number => who;\n' });
  const broken = fast();
  assert.equal(broken.status, 1, broken.stdout + broken.stderr);
  assert.match(broken.stdout + broken.stderr, /typecheck\/TS2322/);
});

test('verify --no-typecheck --no-test skips only those two phases, still runs lint/doctor/reality, and reports honestly', async (t) => {
  const dir = makeTmp(t, 'kit-verify-single-pass');
  init(dir, { name: 'single-pass', role: 'client', liveHosts: [], trunks: ['main'], owners: ['@acme/ci'] }, { git: true });
  const runCli = (...args: string[]): Promise<Ran> => here(main, 'verify', dir, ...args);

  // Plant a type error, a lint error, and a failing test simultaneously.
  put(dir, {
    'packages/app/index.ts': 'export const greet = (who: string): number => { if (who.length > 0) {} return who; };\n'
      + 'export const loose = (v: any): number => Number(v);\n',
    'packages/app/index.test.ts': "import assert from 'node:assert/strict';\nimport { test } from 'node:test';\n"
      + "test('fails', () => { assert.equal(1, 2); });\n",
  });
  const skippedLintRed = await verifyRepo(dir, { noTypecheck: true, noTest: true, today: '2026-12-14', env: {} });
  assert.equal(skippedLintRed.ok, false);
  assert.equal(skippedLintRed.lint, false);
  assert.equal(skippedLintRed.typecheck, true);
  assert.equal(skippedLintRed.tests.code, 0);
  assert.ok(skippedLintRed.findings.some((f) => f.rule === 'lint/eslint(no-empty)'), 'lint still runs under --no-typecheck --no-test');
  const empty = skippedLintRed.findings.find((f) => f.rule === 'lint/eslint(no-empty)');
  assert.equal(empty?.severity, 'error', 'an oxlint Error stays an error');
  assert.match(empty?.fix ?? '', /kit lint config is strict on purpose/);
  // The kit's own lint and the lint-owners gate both see the any on line 2: verify reports it once.
  const anyHits = skippedLintRed.findings.filter((f) => f.file === 'packages/app/index.ts' && f.line === 2
    && (f.rule === 'lint/typescript(no-explicit-any)' || f.rule === 'types/explicit-any'));
  assert.equal(anyHits.length, 1, JSON.stringify(anyHits.map((f) => f.rule)));
  assert.match(anyHits[0]?.message ?? '', /\(also (?:types\/explicit-any|lint\/typescript\(no-explicit-any\))\)/, 'both saw it; one stands');
  assert.ok(!skippedLintRed.findings.some((f) => f.rule.startsWith('typecheck/')), 'typecheck skipped');

  // Fix lint; leave type error + failing test.
  put(dir, { 'packages/app/index.ts': 'export const greet = (who: string): number => who;\n' });
  const bothSkipped = await runCli('--no-typecheck', '--no-test');
  assert.equal(bothSkipped.status, 0, bothSkipped.stdout + bothSkipped.stderr);
  assert.match(bothSkipped.stdout, /^verify: GREEN \(typecheck skipped \(--no-typecheck\); 0 finding\(s\); tests skipped \(--no-test\)\)$/m);

  // Without --no-typecheck, the type error turns verify RED while tests stay skipped.
  const tcRed = await runCli('--no-test');
  assert.equal(tcRed.status, 1, tcRed.stdout + tcRed.stderr);
  assert.match(tcRed.stdout, /typecheck\/TS2322/);
  assert.match(tcRed.stdout, /^verify: RED \(typecheck red; 1 finding\(s\); tests skipped \(--no-test\)\)$/m);

  // Fix type error; without --no-test, the failing test turns verify RED while typecheck stays skipped.
  put(dir, { 'packages/app/index.ts': 'export const greet = (who: string): string => who;\n' });
  const testRed = await runCli('--no-typecheck');
  assert.equal(testRed.status, 1, testRed.stdout + testRed.stderr);
  assert.match(testRed.stdout, /^verify: RED \(typecheck skipped \(--no-typecheck\); 0 finding\(s\); tests RED:/m);
  assert.match(testRed.stdout, /^not ok 1 - fails :: Expected values to be strictly equal/m, 'a red run names the failing test and its error');

  // Fix test; default verify runs everything cleanly.
  put(dir, {
    'packages/app/index.test.ts': "import assert from 'node:assert/strict';\nimport { test } from 'node:test';\n"
      + "import { greet } from './index.ts';\ntest('passes', () => { assert.equal(greet('ava'), 'ava'); });\n",
  });
  const full = await runCli();
  assert.equal(full.status, 0, full.stdout + full.stderr);
  assert.match(full.stdout, /^verify: GREEN \(typecheck clean; 0 finding\(s\); tests GREEN: 1 tests, 1 pass/m);
});
