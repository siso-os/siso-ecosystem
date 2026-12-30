import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { here } from '../test-support/here.ts';
import { makeTmp, put, type Ran } from '../test-support/support.ts';
import { isRecord, parseJson } from '../packages/contract/contract.api.ts';
import { main } from './siso.ts';

function parseObj(raw: string): Record<string, unknown> {
  const v = parseJson(raw);
  assert.equal(isRecord(v), true, `expected JSON object: ${raw}`);
  return isRecord(v) ? v : {};
}

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CLI = join(REPO_ROOT, 'bin/siso.ts');

/** For what `siso` does itself. */
const siso = (...args: readonly string[]): Promise<Ran> => here(main, ...args);
/** For what `siso` starts another program for: that one writes straight to where `siso` does. */
function runSiso(args: readonly string[], cwd = REPO_ROOT): { readonly status: number; readonly stdout: string; readonly stderr: string } {
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: 'utf8', env: { ...process.env, TZ: 'UTC' } });
  return { status: r.status ?? -1, stdout: r.stdout, stderr: r.stderr };
}

test('siso ctx, route, and vaccines front-door verbs work live', async (t) => {
  const ctx = runSiso(['ctx', 'bench']);
  assert.equal(ctx.status, 0, ctx.stderr);
  assert.match(ctx.stdout, /^# packages\/bench$/m);

  const route = await siso('route', 'add-gate');
  assert.equal(route.status, 0, route.stderr);
  assert.match(route.stdout, /^task: add-gate$/m);
  assert.match(route.stdout, /^verify: /m);
  assert.ok(Math.ceil(Buffer.byteLength(route.stdout, 'utf8') / 4) < 100);

  const list = await siso('route', '--list');
  assert.equal(list.status, 0, list.stderr);
  assert.match(list.stdout, /cut-release/);

  const vac = await siso('vaccines');
  assert.equal(vac.status, 0, vac.stderr);
  const parsed = parseObj(vac.stdout);
  assert.equal(parsed['ok'], true);
  assert.ok(typeof parsed['total'] === 'number' && parsed['total'] >= 11);
  assert.equal(parsed['selfTestsPassed'], parsed['total']);
  assert.equal(parsed['targetPassed'], parsed['total']);

  const vacUiMissing = await siso('vaccines', '--ui');
  assert.equal(vacUiMissing.status, 1);

  const traceDir = makeTmp(t, 'siso-vac-ui');
  const sha = 'b'.repeat(64);
  const cp = (id: string, viewport: string, theme: string, measuredWidth: number, measuredHeight: number) => ({
    id, viewport, theme, pass: true, measuredWidth, measuredHeight,
    url: `https://embed.example.test/${id}`, screenshotSha256: sha,
    surfaceMode: 'embedded-in-host', standaloneChromeVisible: false, iframeVisible: true,
  });
  put(traceDir, {
    'trace.json': {
      summaryVerdict: 'PASS',
      checkpoints: [
        cp('d-d', 'desktop', 'dark', 1440, 900),
        cp('d-l', 'desktop', 'light', 1440, 900),
        cp('m-d', 'mobile', 'dark', 390, 844),
        cp('m-l', 'mobile', 'light', 390, 844),
      ],
    },
  });
  const vacTrace = await siso('vaccines', '--trace', join(traceDir, 'trace.json'), '--require-embedded');
  assert.equal(vacTrace.status, 0, vacTrace.stdout + vacTrace.stderr);
  const parsedTrace = parseObj(vacTrace.stdout);
  assert.equal(parsedTrace['ok'], true);
  assert.ok(typeof parsedTrace['total'] === 'number' && parsedTrace['total'] >= 13);

  const emptyDir = mkdtempSync(join(tmpdir(), 'siso-vac-cli-'));
  t.after(() => rmSync(emptyDir, { recursive: true, force: true }));
  const vacEmpty = await siso('vaccines', '--repo', emptyDir);
  assert.equal(vacEmpty.status, 1);
});

test('siso adopt --upgrade exits 1 on conflict, siso merkle rejects JSON 42 and matches reversed rows', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'siso-verbs-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const add = await siso('adopt', '--add', 'vaccines', dir);
  assert.equal(add.status, 0, add.stderr);
  assert.match(add.stdout, /"ciHook": "TZ=UTC node --test ops\/graft\/vaccines\/vaccine\.test\.ts"/, 'it prints the line for the client\'s CI');
  const lost = await siso('adopt', '--ad', 'vaccines', dir);
  assert.equal(lost.status, 2);
  assert.match(lost.stderr, /^usage: siso adopt --scan/);
  const grafted = join(dir, 'ops/graft/vaccines/vaccine.ts');
  writeFileSync(grafted, `${readFileSync(grafted, 'utf8')}\n// local edit\n`);
  const upKept = await siso('adopt', '--upgrade', dir);
  assert.equal(upKept.status, 0, upKept.stderr);
  assert.match(upKept.stdout, /"kept":\s*\[\s*"ops\/graft\/vaccines\/vaccine\.ts"/, 'the edit is reported, not passed over');
  // A copy taken from a version nobody can find: there is nothing to merge with, so a person decides.
  const lock = join(dir, '.upstream-graft.json');
  writeFileSync(lock, readFileSync(lock, 'utf8').replace(/("ops\/graft\/vaccines\/vaccine\.ts": )"[0-9a-f]+"/, `$1"${'0'.repeat(64)}"`));
  const upConflict = await siso('adopt', '--upgrade', dir);
  assert.equal(upConflict.status, 1, 'adopt --upgrade must exit 1 on conflicts');
  const noOffer = await siso('adopt', '--offer', dir);
  assert.equal(noOffer.status, 1, 'an edit that cannot be merged back is not passed over');
  assert.match(noOffer.stdout, /"offered": \[\],\s*"conflicts": \[\s*\{/);
  const upForce = await siso('adopt', '--upgrade', dir, '--force');
  assert.equal(upForce.status, 0, upForce.stderr);
  const nothing = await siso('adopt', '--offer', dir);
  assert.deepEqual([nothing.status, nothing.stdout.replaceAll(/\s/g, '')], [0, '{"offered":[],"conflicts":[]}'], nothing.stderr);
  const noPr = await siso('adopt', '--upgrade', dir, '--pr');
  assert.equal(noPr.status, 1, 'a client with nowhere to open a pull request is told so');
  assert.match(noPr.stdout, /^\{\s*"ok": false,\s*"reason": "[A-Z_]+: /);
  const own = join(dir, 'ops/graft/feature-parity/feature-parity.ts');
  mkdirSync(join(own, '..'), { recursive: true });
  writeFileSync(own, '// the client wrote this\n');
  const refused = await siso('adopt', '--add', 'feature-parity', dir);
  assert.equal(refused.status, 1, 'adopt --add must refuse a file the client wrote');
  assert.equal(readFileSync(own, 'utf8'), '// the client wrote this\n');
  assert.equal((await siso('adopt', '--add', 'feature-parity', dir, '--force')).status, 0, '--force is the way through it offers');

  const badNum = join(dir, 'num.json');
  writeFileSync(badNum, '42\n');
  const badMerkle = await siso('merkle', badNum, badNum);
  assert.equal(badMerkle.status, 2, 'merkle must reject primitive JSON 42');
  assert.match(badMerkle.stderr, /expected a JSON object/);

  const left = join(dir, 'left.json');
  const right = join(dir, 'right.json');
  writeFileSync(left, JSON.stringify({
    orders: [
      { id: '11111111-1111-4111-8111-111111111111', sku: 'A', cents: 100 },
      { id: '22222222-2222-4222-8222-222222222222', sku: 'B', cents: 200 },
    ],
  }));
  writeFileSync(right, JSON.stringify({
    orders: [
      { id: '22222222-2222-4222-8222-222222222222', sku: 'B', cents: 200 },
      { id: '11111111-1111-4111-8111-111111111111', sku: 'A', cents: 100 },
    ],
  }));
  const okMerkle = await siso('merkle', left, right);
  assert.equal(okMerkle.status, 0, okMerkle.stdout + okMerkle.stderr);
  assert.equal(parseObj(okMerkle.stdout)['equal'], true);
});

test('siso compound, fix, and evolve verbs are wired cleanly', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'siso-orphans-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  assert.equal(runSiso(['compound', 'help']).status, 0);
  const fixDry = runSiso(['fix', '--root', dir, '--dry-run']);
  assert.equal(fixDry.status, 0, fixDry.stderr);

  const basePath = join(dir, 'base.json');
  const leanerPath = join(dir, 'leaner.json');
  const bloatPath = join(dir, 'bloat.json');
  writeFileSync(basePath, JSON.stringify({ id: 'base', passRate: 1, mutantKills: 100, lines: 500, latencyMs: 100 }));
  writeFileSync(leanerPath, JSON.stringify({ id: 'lean', passRate: 1, mutantKills: 100, lines: 450, latencyMs: 98 }));
  writeFileSync(bloatPath, JSON.stringify({ id: 'bloat', passRate: 1, mutantKills: 100, lines: 560, latencyMs: 80 }));

  const evOk = runSiso(['evolve', 'eval', basePath, leanerPath]);
  assert.equal(evOk.status, 0, evOk.stderr);
  assert.equal(parseObj(evOk.stdout)['admitted'], true);

  const evNo = runSiso(['evolve', 'eval', basePath, bloatPath]);
  assert.equal(evNo.status, 1, evNo.stderr);
  assert.equal(parseObj(evNo.stdout)['admitted'], false);
});

test('siso guard front-door verb routes compile, dispatch and claims', async (t) => {
  const dir = makeTmp(t, 'siso-guard');
  put(dir, { 'ok.json': { claims: [{ kind: 'file', path: 'package.json' }] }, 'bad.json': { claims: [{ kind: 'commit', sha: 'HEAD' }] } });
  assert.equal((await siso('guard', '--help')).status, 0);
  assert.equal((await siso('guard', 'claims', '--repo', REPO_ROOT, join(dir, 'ok.json'))).status, 0);
  assert.equal((await siso('guard', 'claims', '--repo', REPO_ROOT, join(dir, 'bad.json'))).status, 1);
});

test('siso ci separates manifest verification errors from the local planner', t => {
  const repo = makeTmp(t, 'ci-verbs');
  const bad = runSiso(['ci', 'verify', '--today', 'invalid'], repo);
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /^verify: expected --today/);
  const help = runSiso(['ci', 'local', '--help'], repo);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /--trust-adapter/);
});

test('siso prove-fix reaches the command, and passes its refusal and exit code through', () => {
  const r = runSiso(['prove-fix']);
  assert.deepEqual([r.status, r.stdout], [3, '']);
  assert.match(r.stderr, /^usage: prove-fix --base REF/);
});

test('a repair to a file other repos hold a copy of makes a release due: they follow tags, and would never hear of it', async (t) => {
  const dir = makeTmp(t);
  const as = ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@localhost.invalid'];
  const git = (...args: string[]): void => assert.equal(spawnSync('git', [...as, ...args]).status, 0, args.join(' '));
  const land = (path: string, text: string): void => {
    put(dir, { [path]: text });
    git('add', path);
    git('commit', '-q', '-m', `change ${path}`);
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  };
  const due = async (): Promise<unknown> => parseObj((await siso('release', 'due', '--repo', dir)).stdout)['due'];
  git('init', '-q', '-b', 'main');
  land('package.json', '{\n  "name": "demo",\n  "version": "1.0.0"\n}\n');
  git('tag', 'v1.0.0');
  land('packages/edg/emit-sql.ts', '1');
  assert.equal(await due(), false, 'nobody holds a copy of this one');
  land('packages/edg/spec.ts', '1');
  assert.equal(await due(), true);
  git('tag', '-f', 'v1.0.0');
  assert.equal(await due(), false);
  land('packages/teeth/rule.ts', '1');
  assert.equal(await due(), true, 'and a change to a check, as before');
  git('tag', '-f', 'v1.0.0');
  land('crates/siso-sqlcheck/src/parser.rs', '1');
  assert.equal(await due(), true, 'and a repair to a checker they build from the tag');
});

test('siso trace-compile and trace-lock front-door verbs forward to their CLIs', () => {
  const doc = JSON.stringify({ trace: [{ step: 0, tool: 'read', args: { id: '1' }, output: { ok: true }, sideEffect: 'none' }] });
  const ok = spawnSync(process.execPath, [CLI, 'trace-compile'], {
    cwd: REPO_ROOT, input: doc, encoding: 'utf8', env: { ...process.env, TZ: 'UTC' }, timeout: 15_000,
  });
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(parseObj(ok.stdout)['ok'], true);
  const bad = spawnSync(process.execPath, [CLI, 'trace-compile'], {
    cwd: REPO_ROOT, input: 'not-json', encoding: 'utf8', env: { ...process.env, TZ: 'UTC' }, timeout: 15_000,
  });
  assert.equal(bad.status, 2);
  const lockUsage = runSiso(['trace-lock']);
  assert.equal(lockUsage.status, 2);
  assert.match(lockUsage.stderr, /usage:/i);
});
