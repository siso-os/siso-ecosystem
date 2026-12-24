// Planted faults for the fail-open bugs BEDROCK-AUDIT-2 found in the kit (blueprint 1.1-1.3): a tool that did not run
// read as 0 findings (P3/P4: ENOEXEC, exit 126, exit 6 with empty stdout, a signal, non-JSON), a drift check that
// compared the kit with itself (D1), a kit.lock carrying a machine path (D5), a launcher blind to the siso-ecosystem
// rename (D3), and the T4-REALITY checks silently skipped when prodEntrypoints is missing (BEDROCK-ASTRA-AUDIT).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { isRecord, parseJson } from '../contract/contract.api.ts';
import { makeTmp, put } from '../../test-support/support.ts';
import {
  astGrepFindings, doctor, init, kitFiles, kitFindings, KIT_ROOT, kitVersion, lint, readLock, resolveUpstream,
  runClientRealityChecks, staleMinorFindings, typecheck,
} from './kit.ts';

const PARAMS = { name: 'fail-open-probe', role: 'client', liveHosts: [], trunks: [], owners: [] } as const;

/** A fake kit checkout whose node_modules/.bin/<tool> is `body` (a shell script), or a plain non-executable file. */
function fakeTool(root: string, tool: 'ast-grep' | 'oxlint', body: string, mode = 0o755): string {
  const bin = join(root, 'node_modules', '.bin', tool);
  put(root, { [`node_modules/.bin/${tool}`]: body });
  chmodSync(bin, mode);
  return root;
}
const sh = (script: string): string => `#!/bin/sh\n${script}\n`;
const MATCH = JSON.stringify([{ ruleId: 'v2-probe', file: './a.ts', range: { start: { line: 2 } }, message: 'probe', severity: 'error', note: 'Fix: probe' }]);
const BROKEN: ReadonlyArray<readonly [string, string, number?]> = [
  ['a non-executable placeholder (EACCES, the --ignore-scripts install)', 'placeholder, never linked\n', 0o644],
  ['a wrong-platform binary (ENOEXEC: an ELF header the kernel rejects)', '\u007fELF\u0002\u0001\u0001garbage-for-another-cpu\n'],
  ['exit 126 with empty stdout', sh('exit 126')],
  ['exit 6 with empty stdout (live on macOS ARM64: a config error)', sh('exit 6')],
  ['a crash (killed by SIGSEGV)', sh('kill -SEGV $$')],
  ['exit 0 with non-JSON stdout', sh("echo 'thread main panicked'; exit 0")],
  ['exit 0 with empty stdout', sh('exit 0')],
  ['exit 1 with an empty match list', sh("echo '[]'; exit 1")],
  ['exit 2 with a valid match list', sh(`echo '${MATCH}'; exit 2`)],
];

test('K0: astGrepFindings is a hard tool/failed finding for every broken ast-grep, never 0 findings', (t) => {
  const dir = makeTmp(t, 'sg-dir');
  put(dir, { 'a.ts': 'export const a = 1;\n' });
  for (const [what, body, mode] of BROKEN) {
    const kit = fakeTool(makeTmp(t, 'sg-kit'), 'ast-grep', body, mode);
    const got = astGrepFindings(dir, kit, []);
    assert.notDeepEqual(got, [], `${what}: read as 0 findings (green)`);
    assert.deepEqual(got.map((f) => [f.rule, f.severity]), [['tool/failed', 'error']], `${what}: ${JSON.stringify(got)}`);
    assert.match(got[0]?.fix ?? '', /npm rebuild @ast-grep\/cli/, what);
  }
  const clean = fakeTool(makeTmp(t, 'sg-clean'), 'ast-grep', sh("echo '[]'; exit 0"));
  assert.deepEqual(astGrepFindings(dir, clean, []), [], 'control: a clean scan is 0 findings');
  const found = fakeTool(makeTmp(t, 'sg-found'), 'ast-grep', sh(`echo '${MATCH}'; exit 1`));
  assert.deepEqual(astGrepFindings(dir, found, []).map((f) => `${f.rule} ${f.file}:${f.line}`), ['ast-grep/v2-probe a.ts:3'], 'control: exit 1 with matches');
});

test('K0: lint() fails closed on a broken oxlint (spawn error, exit 126, exit 6, signal, missing native binding)', (t) => {
  const dir = makeTmp(t, 'ox-dir');
  put(dir, { 'a.ts': 'export const a = 1;\n' });
  const cases: ReadonlyArray<readonly [string, string, number?]> = [
    ...BROKEN.slice(0, 5),
    [
      'exit 1: Cannot find native binding (node_modules from another platform)',
      sh("echo 'Error: Cannot find native binding. npm has a bug related to optional dependencies (https://github.com/npm/cli/issues/4828).' >&2; exit 1"),
    ],
    ['exit 1 with no finding it can name', sh('exit 1')],
  ];
  for (const [what, body, mode] of cases) {
    const r = lint(dir, fakeTool(makeTmp(t, 'ox-kit'), 'oxlint', body, mode));
    assert.equal(r.ok, false, `${what}: read as a clean lint`);
    assert.deepEqual(r.findings.map((f) => f.rule), ['tool/failed'], `${what}: ${JSON.stringify(r.findings)}`);
    assert.match(r.findings[0]?.fix ?? '', /npm ci/, what);
  }
  const clean = lint(dir, fakeTool(makeTmp(t, 'ox-clean'), 'oxlint', sh('exit 0')));
  assert.deepEqual(clean, { ok: true, findings: [] }, 'control: a clean lint');
  const one = lint(dir, fakeTool(makeTmp(t, 'ox-one'), 'oxlint', sh("echo 'a.ts:1:1: Unexpected empty block [eslint/no-empty]'; exit 1")));
  assert.deepEqual(one.findings.map((f) => `${f.rule} ${f.file}:${f.line}`), ['lint/no-empty a.ts:1']);
});

test('K0: doctor on a stamped repo carries tool/failed when the kit ast-grep exits 6 with empty stdout', async (t) => {
  const dir = makeTmp(t, 'doctor-sg');
  init(dir, PARAMS, { git: false });
  const kit = fakeTool(makeTmp(t, 'doctor-kit'), 'ast-grep', sh('exit 6'));
  const found = await doctor(dir, { today: '2026-12-10', env: {}, toolRoot: kit });
  const failed = found.filter((f) => f.rule === 'tool/failed');
  assert.equal(failed.length, 1, found.map((f) => f.rule).join(','));
  assert.match(failed[0]?.message ?? '', /ast-grep exited 6 with no output/);
});

const stampWith = (dir: string, fields: Readonly<Record<string, unknown>>): ReturnType<typeof readLock> => {
  init(dir, PARAMS, { git: false });
  const raw = parseJson(readFileSync(join(dir, 'kit.lock'), 'utf8'));
  put(dir, { 'kit.lock': { ...(isRecord(raw) ? raw : {}), ...fields } });
  return readLock(dir);
};
const lockOf = (lock: ReturnType<typeof readLock>): Exclude<ReturnType<typeof readLock>, string> => {
  assert.ok(typeof lock !== 'string', typeof lock === 'string' ? lock : '');
  return lock;
};

test('D1: a client pinned at 1.2.0 checked against the REAL upstream 2.2.0 is MAJOR_BEHIND, never green', (t) => {
  const dir = makeTmp(t, 'drift-major');
  const lock = lockOf(stampWith(dir, { kitVersion: '1.2.0' }));
  // The bug: the pinned kit compares its own version with itself, so the check could never fire.
  assert.deepEqual(staleMinorFindings(dir, lock, { upstreamVersion: '1.2.0', env: {} }), [], 'self-compare is silent (the D1 bug, kept as a control)');
  for (const opts of [{ upstreamVersion: '2.2.0', env: {} }, { env: { SISO_UPSTREAM_VERSION: '2.2.0', SISO_UPSTREAM_REF: 'f'.repeat(40) } }]) {
    const found = staleMinorFindings(dir, lock, opts);
    assert.deepEqual(found.map((f) => f.rule), ['kit/stale-minor'], JSON.stringify(found));
    assert.match(found[0]?.message ?? '', /MAJOR_BEHIND: major drift: stamped by kit 1\.2\.0, this kit is 2\.2\.0/);
  }
  const behind = makeTmp(t, 'drift-minor');
  const minor = staleMinorFindings(behind, lockOf(stampWith(behind, { kitVersion: '2.0.0' })), { upstreamVersion: '2.2.0', env: {} });
  assert.match(minor[0]?.message ?? '', /MINOR_DRIFT: minor drift.*2 minors behind/);
});

test('D1: with no override, a sibling ../siso-ecosystem (or legacy ../siso-bedrock) newer than the running kit is the upstream', (t) => {
  const parent = makeTmp(t, 'drift-sibling');
  const dir = join(parent, 'client');
  const lock = lockOf(stampWith(dir, {}));
  assert.equal(lock.kitVersion, kitVersion());
  assert.deepEqual(staleMinorFindings(dir, lock, { env: {} }), [], 'control: no sibling, fresh against the running kit');
  const [major = 0, minor = 0] = kitVersion().split('.').map(Number);
  put(parent, { 'siso-bedrock/package.json': { name: 'siso-bedrock', version: `${major}.${minor + 1}.0` } });
  assert.deepEqual(staleMinorFindings(dir, lock, { env: {} }), [], 'one minor behind the legacy sibling is tolerated');
  put(parent, { 'siso-ecosystem/package.json': { name: '@siso/ecosystem', version: `${major + 1}.0.0` } });
  assert.equal(resolveUpstream(dir, { env: {} }).source, '../siso-ecosystem');
  const found = staleMinorFindings(dir, lock, { env: {} });
  assert.deepEqual(found.map((f) => f.rule), ['kit/stale-minor']);
  assert.match(found[0]?.message ?? '', new RegExp(`MAJOR_BEHIND: .*upstream ${major + 1}\\.0\\.0 from \\.\\./siso-ecosystem`));
});

test('D5: a kit.lock with a machine-local kitRoot (/home/<user>, /Users/<user>) fails closed with kit/lock-absolute-path', async (t) => {
  const clean = makeTmp(t, 'abs-clean');
  assert.deepEqual(staleMinorFindings(clean, lockOf(stampWith(clean, {})), { env: {} }), [], 'control: init writes a portable lock');
  for (const kitRoot of ['/home/someone/Projects/siso-bedrock', '/Users/someone/Projects/siso-bedrock']) {
    const dir = makeTmp(t, 'abs');
    const found = staleMinorFindings(dir, lockOf(stampWith(dir, { kitRoot })), { env: {} });
    assert.deepEqual(found.map((f) => f.rule), ['kit/lock-absolute-path'], kitRoot);
    assert.match(found[0]?.message ?? '', /LOCK_ABSOLUTE_PATH: kit\.lock:kitRoot machine-specific absolute path/);
    assert.ok((found[0]?.line ?? 0) > 1, 'the finding points at the kitRoot line');
  }
  const dir = makeTmp(t, 'abs-doctor');
  stampWith(dir, { kitRoot: '/home/someone/Projects/siso-bedrock' });
  const doc = await doctor(dir, { today: '2026-12-10', env: {} });
  assert.ok(doc.some((f) => f.rule === 'kit/lock-absolute-path'), 'doctor carries it');
});

test('D3: the stamped launcher finds a sibling ../siso-ecosystem first, and the legacy ../siso-bedrock after it', (t) => {
  const parent = makeTmp(t, 'launcher-sibling');
  const GIT = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false'];
  const kitAt = (name: string): string => {
    const dir = join(parent, name);
    put(dir, { 'bin/siso-kit.ts': `export function main(): number { process.stdout.write('ran ${name}\\n'); return 0; }\n` });
    for (const args of [['init', '-q'], [...GIT, 'add', '-A'], [...GIT, 'commit', '-q', '-m', name]]) spawnSync('git', args, { cwd: dir });
    return spawnSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).stdout.trim();
  };
  const eco = kitAt('siso-ecosystem'), legacy = kitAt('siso-bedrock');
  const app = join(parent, 'client');
  const pin = (ref: string): void => put(app, { 'kit.lock': { schema: 'siso.kit-lock/2', bedrockRef: ref } });
  put(app, { '.agents/siso-kit.ts': readFileSync(join(import.meta.dirname, 'launcher.ts'), 'utf8') });
  const env: NodeJS.ProcessEnv = { ...process.env, SISO_KIT_STORE: join(parent, 'store'), SISO_KIT_ORIGIN: join(parent, 'no-origin') };
  for (const k of ['SISO_KIT', 'SISO_BEDROCK', 'NODE_TEST_CONTEXT']) delete env[k];
  const launch = (): { code: number | null; out: string } => {
    const r = spawnSync(process.execPath, ['.agents/siso-kit.ts', 'doctor', '.'], { cwd: app, env, encoding: 'utf8' });
    return { code: r.status, out: `${r.stdout}${r.stderr}` };
  };
  pin(eco);
  const first = launch();
  assert.equal(first.code, 0, first.out);
  assert.match(first.out, /ran siso-ecosystem/, 'siso-ecosystem is found before siso-bedrock');
  pin(legacy);
  const skipped = launch();
  assert.equal(skipped.code, 0, skipped.out);
  assert.match(skipped.out, /ran siso-bedrock/, 'the clean pinned checkout runs, never the unpinned sibling found first');
  assert.match(skipped.out, /siso-ecosystem is not the clean pinned kit; running .*siso-bedrock/);
  // The sibling moved on: the pinned (older) commit is materialized into the kit store and runs; the sibling is untouched.
  const ecoDir = join(parent, 'siso-ecosystem');
  put(ecoDir, { 'bin/siso-kit.ts': "export function main(): number { process.stdout.write('ran moved-on\\n'); return 0; }\n" });
  spawnSync('git', [...GIT, 'commit', '-q', '-am', 'moved on'], { cwd: ecoDir });
  const movedHead = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: ecoDir, encoding: 'utf8' }).stdout.trim();
  pin(eco);
  const stored = launch();
  assert.equal(stored.code, 0, stored.out);
  assert.match(stored.out, /ran siso-ecosystem/, 'the pinned commit ran, not the moved-on HEAD');
  assert.match(stored.out, new RegExp(`running .*store/${eco}`));
  assert.equal(spawnSync('git', ['rev-parse', 'HEAD'], { cwd: ecoDir, encoding: 'utf8' }).stdout.trim(), movedHead, 'the sibling checkout is untouched');
  assert.equal(spawnSync('git', ['status', '--porcelain'], { cwd: join(parent, 'store', eco), encoding: 'utf8' }).stdout, '', 'the store copy is clean');
  const kitPath = spawnSync(process.execPath, ['.agents/siso-kit.ts', '--kit-path'], { cwd: app, env, encoding: 'utf8' });
  assert.equal(kitPath.stdout.trim(), join(parent, 'store', eco), '--kit-path prints the resolved pinned kit for package.json scripts');
  pin('0'.repeat(40));
  const unknown = launch();
  assert.equal(unknown.code, 2, 'a commit no checkout has is refused');
  assert.match(unknown.out, /kit commit mismatch/);
  pin(legacy);
  rmSync(join(parent, 'siso-ecosystem'), { recursive: true, force: true });
  const fallback = launch();
  assert.equal(fallback.code, 0, fallback.out);
  assert.match(fallback.out, /ran siso-bedrock/, 'legacy fallback');
});

test('ASTRA: no prodEntrypoints with app code under apps/ fails closed; a library or an explicit opt-out stays quiet', (t) => {
  const dir = makeTmp(t, 'no-entrypoints');
  put(dir, {
    'gates.config.json': { exclude: [] },
    'apps/web/index.ts': 'export const serve = (): number => 1;\n',
    'apps/web/index.test.ts': "import { test } from 'node:test';\ntest('x', () => {});\n",
  });
  const found = runClientRealityChecks(dir);
  assert.notDeepEqual(found, [], 'planted fault: apps/web/index.ts with no prodEntrypoints read as green');
  assert.deepEqual(found.map((f) => [f.rule, f.severity]), [['kit/missing-prod-entrypoints', 'error']]);
  assert.match(found[0]?.message ?? '', /1 production source file\(s\) \(apps\/web\/index\.ts\)/);
  for (const app of ['pillars/core/run.ts', 'src/main.tsx', 'bin/cli.mjs']) {
    const other = makeTmp(t, 'no-entrypoints-dir');
    put(other, { [app]: 'export const x = 1;\n' });
    assert.deepEqual(runClientRealityChecks(other).map((f) => f.rule), ['kit/missing-prod-entrypoints'], app);
  }
  put(dir, { 'gates.local.json': { allowNoProdEntrypoints: true } });
  assert.deepEqual(runClientRealityChecks(dir), [], 'an explicit opt-out');
  const lib = makeTmp(t, 'library-only');
  put(lib, { 'packages/lib/index.ts': 'export const x = 1;\n', 'apps/web/page.test.ts': "import { test } from 'node:test';\ntest('x', () => {});\n" });
  assert.deepEqual(runClientRealityChecks(lib), [], 'a library with no app code (tests alone are not app code)');
});

test('a copied skill fails doctor, an old agent-kit.lock says how to leave, and rendered verify.yml has no secrets.*', (t) => {
  const wf = kitFiles(PARAMS, 'a'.repeat(40)).find((s) => s.path === '.github/workflows/verify.yml');
  assert.ok(wf !== undefined);
  assert.doesNotMatch(wf.body, /\$\{\{\s*secrets\./, 'rendered verify.yml must pass secret-free W7 workflow lint');

  const dir = makeTmp(t, 'copied-skill');
  init(dir, PARAMS, { git: true });
  const lock = lockOf(readLock(dir));
  assert.deepEqual(kitFindings(dir, lock), []);
  put(dir, { '.claude/skills/demo/SKILL.md': '# skill\n' });
  assert.deepEqual(kitFindings(dir, lock).map((f) => f.rule), ['kit/unowned-plane-file']);
  put(dir, { 'agent-kit.lock': { schema: 'siso.agent-kit-lock/1', files: { '.claude/skills/demo/SKILL.md': '0'.repeat(64) } } });
  const [old, ...rest] = kitFindings(dir, lock);
  assert.equal(old?.rule, 'kit/copied-skills');
  assert.match(old.fix, /sync \. --skills/);
  assert.deepEqual(rest.map((f) => f.rule), ['kit/unowned-plane-file'], 'the old lock no longer vouches for a copy');
});

test('SPEED: typecheck prefers TypeScript 7 --incremental (with tsc fallback) and verify.yml sets SISO_PG_TMP', (t) => {
  const dir = makeTmp(t, 'tsgo-tc');
  put(dir, {
    'tsconfig.json': { compilerOptions: { strict: true, target: 'ES2023', module: 'NodeNext', moduleResolution: 'NodeNext', noEmit: true } },
    'src/a.ts': 'export const n: number = "bad";\n',
  });
  const bad = typecheck(dir, KIT_ROOT);
  assert.equal(bad.ok, false);
  assert.equal(bad.findings[0]?.rule, 'typecheck/TS2322');
  assert.equal(existsSync(join(dir, '.out', 'tsgo.tsbuildinfo')), true, 'TypeScript 7 writes incremental build info');
  put(dir, { 'src/a.ts': 'export const n: number = 1;\n' });
  assert.equal(typecheck(dir, KIT_ROOT).ok, true);
  const wf = kitFiles(PARAMS, 'a'.repeat(40)).find((s) => s.path === '.github/workflows/verify.yml');
  assert.match(wf?.body ?? '', /SISO_PG_TMP: \/dev\/shm/);
  assert.match(wf?.body ?? '', /if \[ -f package-lock\.json \]; then npm ci --ignore-scripts; fi/);
});

test('a repo git cannot read still has its plane checked: a stray file is reported, not skipped', (t) => {
  const dir = makeTmp(t, 'broken-git');
  init(dir, PARAMS, { git: false });
  const lock = lockOf(readLock(dir));
  put(dir, { '.git': 'gitdir: /nowhere\n', '.claude/evil.sh': 'echo pwn\n' });
  assert.ok(kitFindings(dir, lock).some((f) => f.rule === 'kit/unowned-plane-file' && f.file === '.claude/evil.sh'));
});

test('the kit typecheck writes no files, and says so when neither the repo nor Bedrock has a compiler', (t) => {
  const dir = makeTmp(t, 'no-emit');
  put(dir, { 'tsconfig.json': { compilerOptions: { types: [], lib: ['es2023'], target: 'es2023' } }, 'a.ts': 'export const n = 1;\n' });
  assert.equal(typecheck(dir, KIT_ROOT).ok, true);
  assert.equal(existsSync(join(dir, 'a.js')), false, 'a check never emits');
  assert.equal(typecheck(dir, makeTmp(t, 'empty-bedrock')).findings[0]?.rule, 'tool/missing');
});
