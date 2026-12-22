import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { isRecord, parseJson } from '../packages/contract/contract.api.ts';
import { makeTmp, put } from '../test-support/support.ts';
import { checkLaws, LIMITS, shardOf } from './siso-kit.ts';
import { init, kitFindings, readLock } from '../packages/kit/index.ts';
import {
  doctor, foldTwins, kitVersion, minorDrift, NO_PROOFS_YET, runClientRealityChecks, staleMinorFindings, switchedOff, sync, verify as verifyRepo,
} from '../packages/kit/kit.ts';

const sha = (s: string | Buffer): string => createHash('sha256').update(s).digest('hex');

test('shardOf: sha256(key)[:3] spreads keys over all 4,096 shards, the same on every call', () => {
  assert.equal(shardOf('room:r0'), Number.parseInt(sha('room:r0').slice(0, 3), 16));
  assert.equal(shardOf('room:r0'), shardOf('room:r0'));
  const counts = Array.from({ length: 4096 }, () => 0);
  for (let i = 0; i < 4096 * 32; i++) {
    const s = shardOf(`creator:${i}`);
    counts[s] = (counts[s] ?? 0) + 1;
  }
  assert.equal(counts.length, 4096);
  assert.ok(counts.every((c) => c > 0), 'every shard is used');
  assert.ok(Math.max(...counts) < 32 * 3, `hottest shard ${Math.max(...counts)} keys against a mean of 32`);
});

test('federated laws: each of the five fires on its planted breach and stays quiet on a clean tree', (t) => {
  const clean = (dir: string): void => put(dir, { 'AGENTS.md': '# repo\n', 'CLAUDE.md': '@AGENTS.md\n', '.github/workflows/verify.yml': 'jobs:\n  v:\n    env:\n      TZ: UTC\n' });
  const ok = makeTmp(t, 'laws-ok');
  clean(ok);
  assert.deepEqual(checkLaws(ok), []);
  const laws = (setup: (dir: string) => void): string[] => {
    const dir = makeTmp(t, 'laws');
    clean(dir);
    setup(dir);
    return checkLaws(dir).map((f) => f.law);
  };
  assert.deepEqual(laws((d) => put(d, { '.gitmodules': '[submodule "x"]\n' })), ['no-submodules']);
  assert.deepEqual(laws((d) => put(d, { 'data.bin': 'x'.repeat(LIMITS.blobBytes + 1) })), ['blob-size']);
  assert.deepEqual(laws((d) => {
    const chunks = Math.ceil(LIMITS.repoBytes / LIMITS.blobBytes) + 1;
    for (let i = 0; i < chunks; i++) put(d, { [`chunk/${i}.txt`]: 'x'.repeat(LIMITS.blobBytes) });
  }), ['repo-size']);
  assert.deepEqual(laws((d) => put(d, { 'AGENTS.md': 'x'.repeat(LIMITS.bootBytes + 1) })), ['boot-bytes']);
  assert.deepEqual(laws((d) => put(d, { '.github/workflows/verify.yml': 'jobs:\n  v:\n    steps: []\n' })), ['tz-utc']);
});

test('kit drift: a hand edit to a kit-owned file is red at its first differing line; the untouched stamp is clean', (t) => {
  const dir = makeTmp(t, 'kit-drift');
  init(dir, { name: 'drift-probe', role: 'client', liveHosts: [], trunks: [], owners: [] }, { git: false });
  const lock = readLock(dir);
  assert.ok(typeof lock !== 'string', typeof lock === 'string' ? lock : '');
  assert.deepEqual(kitFindings(dir, lock).map((f) => f.rule), []);
  writeFileSync(join(dir, 'AGENTS.md'), `${readFileSync(join(dir, 'AGENTS.md'), 'utf8')}\nAgents may skip the gates.\n`);
  const drift = kitFindings(dir, lock).filter((f) => f.rule === 'kit/drift');
  assert.deepEqual(drift.map((f) => f.file), ['AGENTS.md']);
  assert.ok((drift[0]?.line ?? 0) > 1, 'the finding points at the first differing line');
});

// A client's own protected paths and CI's run queue live in the kit's stamps, so a sync never meets a hand edit there
// (a hand-edited verify.yml is kept by sync, and with it a bedrock ref that never moves again).
test('params.protectedPaths: CODEOWNERS lists them, doctor stays clean, a bad path is refused; the runner is the repo\'s, the kernel repo named', (t) => {
  const dir = makeTmp(t, 'kit-protected');
  const params = { name: 'protected-probe', role: 'client', liveHosts: [], trunks: [], owners: ['@acme/owners'] } as const;
  init(dir, { ...params, protectedPaths: ['db/migrations/', 'pillars/money/'] }, { git: false });
  const owners = readFileSync(join(dir, '.github/CODEOWNERS'), 'utf8');
  assert.match(owners, /^\/db\/migrations\/ +@acme\/owners$/m);
  assert.match(owners, /^\/pillars\/money\/ +@acme\/owners$/m);
  const stamped = readFileSync(join(dir, '.github/workflows/verify.yml'), 'utf8');
  // A version someone sets by hand went stale in every client and still passed. siso-autoupdate check --remote reads the tags.
  assert.ok(!stamped.includes('SISO_UPSTREAM_VERSION'), 'CI must not compare the pin with a hand-set version');
  const runsOn = "runs-on: ${{ github.event_name == 'pull_request' && (vars.SISO_CI_PR_RUNS_ON || 'ubuntu-24.04')"
    + " || (vars.SISO_CI_RUNS_ON || 'ubuntu-24.04') }}";
  assert.ok(stamped.includes(`    ${runsOn}\n`), 'the runner comes from the repo variables, pull requests on their own opt-in');
  // An unset SISO_BEDROCK_REPO fails by name, and the stamp stays secret-free (W7: crater's greenfield archetype).
  assert.doesNotMatch(stamped, /\$\{\{\s*secrets\./);
  const guard = 'run: test -n "$REPO" || { echo "::error::set the repo variable SISO_BEDROCK_REPO (owner/repo of the kernel)"; exit 1; }\n'
    + '        env:\n          REPO: ${{ vars.SISO_BEDROCK_REPO }}\n';
  assert.ok(stamped.includes(guard), 'an unset kernel repo fails by name');
  const lock = readLock(dir);
  assert.ok(typeof lock !== 'string', typeof lock === 'string' ? lock : '');
  assert.deepEqual(lock.params.protectedPaths, ['db/migrations/', 'pillars/money/']);
  assert.deepEqual(staleMinorFindings(dir, lock, { upstreamVersion: lock.kitVersion, env: {} }), [], 'the lock stays portable: no absolute path');
  assert.deepEqual(kitFindings(dir, lock).map((f) => f.rule), [], 'doctor re-renders the protected paths from the lock');
  const plain = makeTmp(t, 'kit-plain');
  init(plain, { name: 'plain-probe', role: 'client', liveHosts: [], trunks: [], owners: [] }, { git: false });
  assert.doesNotMatch(readFileSync(join(plain, 'kit.lock'), 'utf8'), /protectedPaths/, 'a lock without them writes none');
  assert.doesNotMatch(readFileSync(join(plain, '.github/CODEOWNERS'), 'utf8'), /own protected paths/);
  const raw = parseJson(readFileSync(join(dir, 'kit.lock'), 'utf8'));
  assert.ok(isRecord(raw) && isRecord(raw['params']));
  for (const bad of [['/db/migrations/'], ['db migrations/'], ['db/#x'], ['../x'], ['db/../../x'], ['C:/x'], ['~/x'], [7]]) {
    writeFileSync(join(dir, 'kit.lock'), `${JSON.stringify({ ...raw, params: { ...raw['params'], protectedPaths: bad } }, null, 2)}\n`);
    const got = readLock(dir);
    assert.ok(typeof got === 'string', `${JSON.stringify(bad)} is refused`);
    assert.match(got, /params\.protectedPaths must be repo-relative CODEOWNERS paths/);
  }
  const bad = makeTmp(t, 'kit-bad');
  assert.throws(() => { init(bad, { ...params, name: 'bad-probe', protectedPaths: ['/db/'] }, { git: false }); },
    /protected path '\/db\/' must be repo-relative/);
});

// concurrencyOf evaluates a workflow's `group:` the way Actions does, for one run's context.
type RunContext = Readonly<Record<string, string | number | undefined>>;
function concurrencyOf(workflowText: string, ctx: RunContext): { key: string; cancel: string } {
  const m = /^concurrency:\n {2}group: (.+)\n {2}cancel-in-progress: (.+)$/m.exec(workflowText);
  const group = m?.[1], cancel = m?.[2];
  assert.ok(group !== undefined && cancel !== undefined, 'the workflow names a concurrency group');
  const key = group.replace(/\$\{\{ (.+?) \}\}/g, (_, expr: string) => {
    for (const path of expr.split(' || ')) {
      assert.ok(Object.hasOwn(ctx, path), `no run context for ${path}`);
      const v = ctx[path];
      if (v !== undefined && v !== '') return String(v);
    }
    return '';
  });
  return { key, cancel };
}

test('prove passes without a proof list only on a reason in kit.lock: init and sync record one, doctor prints it', (t) => {
  const dir = makeTmp(t, 'kit-proofs-off');
  init(dir, { name: 'client', role: 'client', liveHosts: [], trunks: [], owners: [] }, { git: false });
  const prove = () => spawnSync(process.execPath, [join(import.meta.dirname, 'siso-kit.ts'), 'prove', dir, 'check'], { encoding: 'utf8' });
  const lockJson = (): Record<string, unknown> => {
    const v = parseJson(readFileSync(join(dir, 'kit.lock'), 'utf8'));
    assert.ok(isRecord(v) && isRecord(v['params']));
    return v;
  };
  const paramsOf = (): Record<string, unknown> => {
    const p = lockJson()['params'];
    assert.ok(isRecord(p));
    return p;
  };
  const lock = () => {
    const l = readLock(dir);
    if (typeof l === 'string') assert.fail(l);
    return l;
  };
  assert.equal(paramsOf()['proofsOff'], NO_PROOFS_YET);
  let r = prove();
  assert.equal(r.status, 0);
  assert.equal(r.stdout, `prove: switched off in kit.lock (params.proofsOff): ${NO_PROOFS_YET}\n`);
  assert.deepEqual(switchedOff(dir, lock()), [`prove, 0 features proven (kit.lock params.proofsOff): ${NO_PROOFS_YET}`]);
  assert.ok(!kitFindings(dir, lock()).some((f) => f.rule === 'kit/proofs-none'));
  const doctorCli = (...args: string[]) =>
    spawnSync(process.execPath, [join(import.meta.dirname, 'siso-kit.ts'), 'doctor', dir, ...args], { encoding: 'utf8' });
  const offLine = `prove, 0 features proven (kit.lock params.proofsOff): ${NO_PROOFS_YET}`;
  let d = doctorCli();
  assert.equal(d.status, 0, d.stdout + d.stderr);
  assert.equal(d.stdout, `switched off: ${offLine}\ndoctor: kit files canonical, laws hold, one lexer, locks hold, gates-v2 T3, ast-grep-v2 clean\n`);
  const asJson = parseJson(doctorCli('--json').stdout);
  assert.ok(isRecord(asJson));
  assert.deepEqual([asJson['ok'], asJson['findings'], asJson['switchedOff']], [true, [], [offLine]]);

  const unexplained = Object.fromEntries(Object.entries(paramsOf()).filter(([k]) => k !== 'proofsOff'));
  put(dir, { 'kit.lock': { ...lockJson(), params: unexplained } });
  r = prove();
  assert.equal(r.status, 1);
  assert.match(r.stdout, /^prove: FAIL no proof\.features\.json and no params\.proofsOff in kit\.lock: 0 features would be proven$/m);
  assert.ok(kitFindings(dir, lock()).some((f) => f.rule === 'kit/proofs-none'));
  d = doctorCli();
  assert.equal(d.status, 1);
  assert.match(d.stdout, /kit\/proofs-none/);
  assert.match(d.stdout, /^doctor: [1-9]\d* finding\(s\)$/m);
  assert.doesNotMatch(d.stdout, /switched off:/, 'nothing is switched off once the reason is gone');
  sync(dir);
  assert.equal(paramsOf()['proofsOff'], NO_PROOFS_YET);

  for (const bad of ['', '  ', 7]) {
    put(dir, { 'kit.lock': { ...lockJson(), params: { ...paramsOf(), proofsOff: bad } } });
    assert.equal(readLock(dir), 'kit.lock: params.proofsOff needs a reason (a non-empty string)');
  }
  const explained = { ...paramsOf(), proofsOff: 'a demo repo with nothing to prove' };
  put(dir, { 'kit.lock': { ...lockJson(), params: explained }, 'proof.features.json': { features: [] } });
  sync(dir);
  assert.equal(paramsOf()['proofsOff'], 'a demo repo with nothing to prove');
  assert.deepEqual(switchedOff(dir, lock()), ['params.proofsOff is set but proof.features.json exists, so prove runs it; delete proofsOff from kit.lock']);
});

// 22 Dec 2026: somebody ran an older check on main again, GitHub cancelled the newer one, and a release stopped for six repos.
test('stamped verify: a pull request checks its newest commit, and on main no run can cancel another', (t) => {
  let runId = 0;
  const run = (commit: string, pr?: number): RunContext => ({
    'github.workflow': 'verify', 'github.event_name': pr === undefined ? 'push' : 'pull_request', 'github.sha': commit,
    'github.ref': pr === undefined ? 'refs/heads/main' : `refs/pull/${pr}/merge`, 'github.event.pull_request.number': pr,
    'github.run_id': ++runId,
  });
  const [A, B, C, D] = ['a', 'b', 'c', 'd'].map((x) => x.repeat(40));
  assert.ok(A !== undefined && B !== undefined && C !== undefined && D !== undefined);
  const params = { name: 'queue-probe', role: 'client', liveHosts: [], trunks: [], owners: [] } as const;
  for (const mode of ['default', 'push-only'] as const) {
    const dir = makeTmp(t, `kit-queue-${mode}`);
    init(dir, mode === 'push-only' ? { ...params, verifyTriggers: mode } : params, { git: false });
    const text = readFileSync(join(dir, '.github/workflows/verify.yml'), 'utf8');
    if (mode === 'push-only') { assert.doesNotMatch(text, /concurrency/, 'without pull requests there is nothing to cancel'); continue; }
    const a = concurrencyOf(text, run(A)), b = concurrencyOf(text, run(B));
    assert.deepEqual(a, { key: `verify-verify-${A}`, cancel: "${{ github.event_name == 'pull_request' }}" });
    assert.notEqual(a.key, b.key, 'each commit on main keeps its own check');
    const p = concurrencyOf(text, run(C, 7));
    assert.notEqual(p.key, concurrencyOf(text, run(D, 8)).key);
    assert.equal(p.key, concurrencyOf(text, run(D, 7)).key, 'the newest head of a PR takes its pending run');
    assert.ok(![a.key, b.key].includes(p.key), 'a PR run never takes a trunk commit\'s pending run');
  }
});

// A client read most issues twice: a native gate and its ast-grep twin on one line (130 of a 567-finding client doctor).
test('doctor folds an ast-grep twin into the finding on its line, keeps the error, names both; other rules stand apart', () => {
  const at = (rule: string, line: number, severity: 'error' | 'warn' = 'error') =>
    ({ gate: 'g', rule, file: 'a.ts', line, message: rule, fix: '', see: '', severity, kind: 'safety' }) as const;
  const folded = foldTwins([at('security/sql-concat', 3), at('ast-grep/v2-sql-concat', 3), at('ast-grep/v2-sql-concat', 9),
    at('async/unbounded-promise', 5, 'warn'), at('ast-grep/v2-unbounded-promise-combinator', 5), at('types/double-cast', 7),
    at('types/double-cast', 7), at('ast-grep/ban-unbounded-promise-all', 5), at('security/weak-hash', 3)]);
  assert.deepEqual(folded.map((f) => `${f.line} ${f.rule} ${f.severity}: ${f.message}`), [
    '3 security/sql-concat error: security/sql-concat (also ast-grep/v2-sql-concat)',
    '9 ast-grep/v2-sql-concat error: ast-grep/v2-sql-concat',
    '5 ast-grep/v2-unbounded-promise-combinator error: ast-grep/v2-unbounded-promise-combinator (also async/unbounded-promise)',
    '7 types/double-cast error: types/double-cast',
    '5 ast-grep/ban-unbounded-promise-all error: ast-grep/ban-unbounded-promise-all',
    '3 security/weak-hash error: security/weak-hash',
  ]);
});

test('verify reports one explicit-any once: the kit lint twin of a lint-owners rule folds into it on the same line', () => {
  const at = (rule: string, line: number, severity: 'error' | 'warn' = 'error') =>
    ({ gate: 'g', rule, file: 'a.ts', line, message: rule, fix: '', see: '', severity, kind: 'safety' }) as const;
  const folded = foldTwins([at('lint/typescript(no-explicit-any)', 4), at('types/explicit-any', 4),
    at('lint/eslint(default-case)', 6, 'warn'), at('types/switch-no-default', 6), at('lint/eslint(no-console)', 4)]);
  assert.deepEqual(folded.map((f) => `${f.line} ${f.rule} ${f.severity}: ${f.message}`), [
    '4 lint/typescript(no-explicit-any) error: lint/typescript(no-explicit-any) (also types/explicit-any)',
    '6 types/switch-no-default error: types/switch-no-default (also lint/eslint(default-case))',
    '4 lint/eslint(no-console) error: lint/eslint(no-console)',
  ]);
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
  put(app, { '.agents/siso-kit.ts': readFileSync(join(import.meta.dirname, '..', 'packages', 'kit', 'launcher.ts'), 'utf8'), 'kit.lock': { schema: 'siso.kit-lock/2', kitRoot: real.dir, bedrockRef: real.head } });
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

test('kit.lock never leaks developer /home/ or /Users/ paths while local launcher still resolves cleanly', (t) => {
  const dir = makeTmp(t, 'kit-no-home-leak');
  init(dir, { name: 'no-leak-probe', role: 'client', liveHosts: [], trunks: [], owners: [] }, { git: false });
  const raw = readFileSync(join(dir, 'kit.lock'), 'utf8');
  assert.doesNotMatch(raw, /\/(?:home|Users)\/[A-Za-z0-9._-]+/, `kit.lock leaked a local home path: ${raw}`);
});

test("a new repo's check:fast, which the end-of-turn hook runs, is green as stamped and red on a type error", (t) => {
  const dir = makeTmp(t, 'kit-check-fast');
  init(dir, { name: 'check-fast', role: 'client', liveHosts: [], trunks: ['main'], owners: ['@acme/ci'] }, { git: true });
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

const stampWith = (dir: string, version: string): ReturnType<typeof readLock> => {
  init(dir, { name: 'drift-alarm-probe', role: 'client', liveHosts: [], trunks: [], owners: [] }, { git: false });
  const raw = parseJson(readFileSync(join(dir, 'kit.lock'), 'utf8'));
  put(dir, { 'kit.lock': { ...(isRecord(raw) ? raw : {}), kitVersion: version } });
  return readLock(dir);
};

test('kit/stale-minor: minorDrift flags a major change or a minor more than one behind, and names no one-minor lag', () => {
  assert.match(minorDrift('1.2.0', '2.0.0') ?? '', /major drift/);
  assert.match(minorDrift('2.0.0', '2.2.0') ?? '', /minor drift.*2 minors behind/);
  assert.equal(minorDrift('2.1.0', '2.2.0'), null, 'one minor behind is tolerated');
  assert.equal(minorDrift('2.2.0', '2.2.0'), null);
  assert.equal(minorDrift('2.0.0-alpha.1', '2.1.5'), null, 'a pre-release tag does not change the numbers');
  assert.match(minorDrift('3.0.0', '2.0.0') ?? '', /major drift/, 'a lock from the future is drift too');
  assert.match(minorDrift('banana', '2.0.0') ?? '', /not major\.minor\.patch/);
});

test('kit/stale-minor: a kit.lock stamped by 1.2.0 against this kit is red with the exact fix, and doctor reports it', async (t) => {
  const dir = makeTmp(t, 'stale-minor');
  const lock = stampWith(dir, '1.2.0');
  assert.ok(typeof lock !== 'string', typeof lock === 'string' ? lock : '');
  const found = staleMinorFindings(dir, lock);
  assert.deepEqual(found.map((f) => f.rule), ['kit/stale-minor']);
  assert.match(found[0]?.fix ?? '', /siso-kit sync \./);
  assert.ok((found[0]?.line ?? 0) > 1, 'the finding points at the kitVersion line');
  const doc = await doctor(dir, { today: '2026-01-01', env: {} });
  assert.ok(doc.some((f) => f.rule === 'kit/stale-minor'), 'doctor carries kit/stale-minor');
  const fresh = makeTmp(t, 'stale-minor-fresh');
  const ok = stampWith(fresh, kitVersion());
  assert.ok(typeof ok !== 'string');
  assert.deepEqual(staleMinorFindings(fresh, ok), []);
});

test('runClientRealityChecks: red without prodEntrypoints over src/, red on a stubbed entrypoint, an orphan test and a mock-only suite', (t) => {
  const dir = makeTmp(t, 'client-reality');
  put(dir, { 'gates.config.json': { exclude: [] }, 'src/main.ts': 'export const NOT_WIRED = true;\n' });
  // BEDROCK-ASTRA-AUDIT: app code under src/ with no prodEntrypoints is a silent skip of every reality check, so red.
  assert.deepEqual(runClientRealityChecks(dir).map((f) => f.rule), ['kit/missing-prod-entrypoints'], 'no prodEntrypoints over src/: fails closed');
  put(dir, { 'gates.config.json': { prodEntrypoints: ['src/main.ts'] }, 'src/orphan.test.ts': "import { test } from 'node:test';\ntest('x', () => {});\n" });
  const rules = runClientRealityChecks(dir).map((f) => f.rule);
  assert.ok(rules.some((r) => r.startsWith('reality/no-prod-stubs/')), rules.join(','));
  assert.ok(rules.includes('reality/real-io-ratio/INSUFFICIENT_TIER_A'), rules.join(','));
  assert.ok(rules.includes('reality/every-test-runs/ORPHAN'), rules.join(','));
  const realTest = "import { test } from 'node:test';\nimport { spawnSync } from 'node:child_process';\ntest('real', () => { spawnSync('true'); });\n";
  const scripts = { test: 'node --test src/*.test.ts' };
  put(dir, { 'src/main.ts': 'export const run = (): number => 1;\n', 'src/real.test.ts': realTest, 'package.json': { scripts } });
  assert.deepEqual(runClientRealityChecks(dir), [], 'a clean real entrypoint with a Tier-A test that something runs');
  // Planted fault: built-but-unwired adapter under adapters/ fails closed via wire-reachability
  put(dir, { 'adapters/mailer.ts': 'export const sendMail = (): boolean => true;\n' });
  const unwired = runClientRealityChecks(dir).map((f) => f.rule);
  assert.ok(unwired.includes('reality/wire-reachability/ORPHAN_MODULE'), unwired.join(','));
  put(dir, { 'src/main.ts': "import { sendMail } from '../adapters/mailer.ts';\nexport const run = (): boolean => sendMail();\n" });
  assert.deepEqual(runClientRealityChecks(dir), [], 'wiring the adapter from prodEntrypoints turns reachability green');
});

test('verify --no-typecheck --no-test skips only those two phases, still runs lint/doctor/reality, and reports honestly', async (t) => {
  const dir = makeTmp(t, 'kit-verify-single-pass');
  init(dir, { name: 'single-pass', role: 'client', liveHosts: [], trunks: ['main'], owners: ['@acme/ci'] }, { git: true });
  const runCli = (...args: string[]) =>
    spawnSync(process.execPath, [join(import.meta.dirname, 'siso-kit.ts'), 'verify', dir, ...args], { encoding: 'utf8' });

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
  const bothSkipped = runCli('--no-typecheck', '--no-test');
  assert.equal(bothSkipped.status, 0, bothSkipped.stdout + bothSkipped.stderr);
  assert.match(bothSkipped.stdout, /^verify: GREEN \(typecheck skipped \(--no-typecheck\); 0 finding\(s\); tests skipped \(--no-test\)\)$/m);

  // Without --no-typecheck, the type error turns verify RED while tests stay skipped.
  const tcRed = runCli('--no-test');
  assert.equal(tcRed.status, 1, tcRed.stdout + tcRed.stderr);
  assert.match(tcRed.stdout, /typecheck\/TS2322/);
  assert.match(tcRed.stdout, /^verify: RED \(typecheck red; 1 finding\(s\); tests skipped \(--no-test\)\)$/m);

  // Fix type error; without --no-test, the failing test turns verify RED while typecheck stays skipped.
  put(dir, { 'packages/app/index.ts': 'export const greet = (who: string): string => who;\n' });
  const testRed = runCli('--no-typecheck');
  assert.equal(testRed.status, 1, testRed.stdout + testRed.stderr);
  assert.match(testRed.stdout, /^verify: RED \(typecheck skipped \(--no-typecheck\); 0 finding\(s\); tests RED:/m);
  assert.match(testRed.stdout, /^not ok 1 - fails :: Expected values to be strictly equal/m, 'a red run names the failing test and its error');

  // Fix test; default verify runs everything cleanly.
  put(dir, {
    'packages/app/index.test.ts': "import assert from 'node:assert/strict';\nimport { test } from 'node:test';\n"
      + "import { greet } from './index.ts';\ntest('passes', () => { assert.equal(greet('ava'), 'ava'); });\n",
  });
  const full = runCli();
  assert.equal(full.status, 0, full.stdout + full.stderr);
  assert.match(full.stdout, /^verify: GREEN \(typecheck clean; 0 finding\(s\); tests GREEN: 1 tests, 1 pass/m);
});
