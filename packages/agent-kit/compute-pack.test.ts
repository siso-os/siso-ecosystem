// Machine gate for skills/agent-compute-ecosystem: build.py --check & deny filter, offline find.py, sync & spawn.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { isRecord, parseJson } from '../contract/contract.api.ts';
import { KIT_ROOT, makeTmp, put, runTs } from '../../test-support/support.ts';
import { HARNESS_TARGETS, KIT_LAYERS, SPAWN_SCHEMA, doctorAgentKit, rollbackAgentKit, spawnAgent, syncAgentKit } from './index.ts';
import { runRouteCheck } from './route-check.ts';

const PACK = join(KIT_ROOT, 'skills', 'agent-compute-ecosystem');
const [BUILD_PY, FIND_PY, CAT] = ['build.py', 'find.py', 'catalogue.json'].map((f) => join(PACK, f)) as [string, string, string];
const NOW = Date.UTC(2026, 11, 13);
const py = (args: readonly string[], cwd: string) => spawnSync('python3', ['-I', ...args], { cwd, encoding: 'utf8' });
const rec = (v: unknown): Record<string, unknown> => { assert.ok(isRecord(v)); return v; };
const arr = (v: unknown): unknown[] => { assert.ok(Array.isArray(v)); return v; };

test('1. build.py --check exits 0, detects planted drift, and enforces private-name deny filter', (t) => {
  const ok = py([BUILD_PY, '--check'], KIT_ROOT);
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.match(ok.stdout, /PASS build\.py --check:/);

  const tmp = makeTmp(t, 'cp-drift');
  const drifted = join(tmp, 'catalogue.json');
  writeFileSync(drifted, `${readFileSync(CAT, 'utf8')}\n`);
  const drift = py([BUILD_PY, '--check', '--out', drifted], KIT_ROOT);
  assert.equal(drift.status, 1);
  assert.match(drift.stderr, /DRIFT/);

  const badRepo = makeTmp(t, 'cp-leak');
  for (const rel of ['corpus/strata/13-agent-compute-and-context-physics.json', 'corpus/infra/oss-physics-breakers.json', 'corpus/infra/providers.json', 'packages/radar/candidates.json', 'packages/radar/benchmarks.json', 'IMPOSSIBLE-GOALS.json']) {
    const dest = join(badRepo, rel);
    mkdirSync(join(dest, '..'), { recursive: true });
    copyFileSync(join(KIT_ROOT, rel), dest);
  }
  const leaky = ['', 'home', 'alice-private', 'notes.md'].join('/');
  const ossPath = join(badRepo, 'corpus/infra/oss-physics-breakers.json');
  writeFileSync(ossPath, readFileSync(ossPath, 'utf8').replace('Local Cloudflare workerd', `${leaky} workerd`));
  const leakOut = join(tmp, 'leak.json');
  const leak = py([BUILD_PY, '--repo', badRepo, '--out', leakOut], KIT_ROOT);
  assert.equal(leak.status, 1);
  assert.match(leak.stderr, /personal-path/);
  assert.equal(existsSync(leakOut), false);

  const denyFile = join(tmp, 'deny.txt');
  writeFileSync(denyFile, 'workerd\n');
  const denied = py([BUILD_PY, '--out', join(tmp, 'denied.json'), '--deny-file', denyFile], KIT_ROOT);
  assert.equal(denied.status, 1);
  assert.match(denied.stderr, /deny-term#1/);
});

test('2. find.py works standalone offline for all flags and keywords', (t) => {
  const dir = makeTmp(t, 'cp-standalone');
  copyFileSync(FIND_PY, join(dir, 'find.py'));
  copyFileSync(CAT, join(dir, 'catalogue.json'));
  const run = (...a: string[]) => py([join(dir, 'find.py'), ...a], dir);

  const mult = run('--multipliers', '--json');
  assert.equal(mult.status, 0, mult.stderr);
  assert.equal(arr(parseJson(mult.stdout)).length, 5);

  const rc = run('--receipts', '--json');
  assert.equal(rc.status, 0, rc.stderr);
  const rcIds = new Set(arr(parseJson(rc.stdout)).map((x) => String(rec(x)['id'])));
  for (const id of ['workerd-dynamic-loader', 'pydantic-monty', 'shared-mcp-http-gateway', 'pg16-rollback-per-test']) assert.ok(rcIds.has(id), id);

  const traps = rec(parseJson(run('--traps', '--json').stdout));
  assert.ok(arr(traps['landmines']).some((x) => rec(x)['id'] === 'agent-compute-license-and-billing-traps'));
  assert.ok(arr(traps['tombstones']).some((x) => rec(x)['id'] === 'daytonaio/daytona'));

  const byFence = rec(rec(parseJson(run('--fences', '--json').stdout))['byFence']);
  const procIds = new Set(arr(byFence['PROCESS']).map((x) => String(rec(x)['id'])));
  for (const id of ['lightpanda-cdp', 'pithings-unkernel-wasm-linux', 'rtk-oss-cli', 'context-mode-sqlite', 'postrv-forgemax']) assert.ok(procIds.has(id), id);

  const railIds = new Set(arr(parseJson(run('--rails', '--json').stdout)).map((x) => String(rec(x)['id'])));
  for (const id of ['siso-ecosystem', 'siso-omarchy', 'portable-harness-hooks', 'people-graph-flywheel']) assert.ok(railIds.has(id), id);

  const pyRec = rec(parseJson(run('--recommend', 'run untrusted python code', '--json').stdout));
  const cands = arr(pyRec['recommendedCandidates']).map(rec);
  assert.ok(cands.some((c) => c['id'] === 'pydantic-monty'));
  assert.ok(cands.every((c) => c['status'] !== 'REJECT'));

  for (const kw of ['workerd', 'monty', 'rtk', 'unkernel', 'daytona', 'gondolin', 'codemode', 'kyushu', 'wasmcp', 'tmcp', 'gepa']) {
    const r = run(kw, '--json');
    assert.equal(r.status, 0, kw);
    assert.ok(arr(parseJson(r.stdout)).length > 0, kw);
  }
  assert.equal(run('zzyxqwplm').status, 1);
});

test('3. siso-agent-kit sync installs global-agent-compute-ecosystem cleanly and rolls back', (t) => {
  const consumer = makeTmp(t, 'cp-sync');
  put(consumer, { 'README.md': '# consumer\n', '.claude/skills/agent-compute-ecosystem/SKILL.md': '# local\n' });
  const synced = syncAgentKit({ targetDir: consumer, globalSourceDir: KIT_ROOT, kitVersion: '2.11.41', layers: [...KIT_LAYERS], harnessTargets: [...HARNESS_TARGETS], enabledAdapters: ['beads', 'git-ai', 'openspec'] });
  assert.equal(synced.ok && synced.applied, true, JSON.stringify(synced.errors));
  for (const h of ['.claude', '.codex', '.agents']) {
    for (const f of ['SKILL.md', 'skill.json', 'catalogue.json', 'find.py']) assert.ok(synced.added.includes(`${h}/skills/global-agent-compute-ecosystem/${f}`));
  }
  const inst = join(consumer, '.claude/skills/global-agent-compute-ecosystem/find.py');
  assert.match(py([inst, '--multipliers'], consumer).stdout, /M1-self-accelerating-verifier/);
  assert.equal(doctorAgentKit(consumer, '2.11.41').ok, true);
  assert.equal(runRouteCheck(consumer, { nowMs: NOW }).ok, true);
  assert.equal(rollbackAgentKit(consumer).ok, true);
  assert.equal(existsSync(inst), false);
  assert.equal(readFileSync(join(consumer, '.claude/skills/agent-compute-ecosystem/SKILL.md'), 'utf8'), '# local\n');

  const cliDir = makeTmp(t, 'cp-cli');
  put(cliDir, { 'README.md': '# cli\n' });
  const cli = runTs('bin/siso-agent-kit.ts', ['sync', cliDir, '--source', KIT_ROOT, '--kit-version', '2.11.41', '--adapters', 'beads,git-ai,openspec']);
  assert.equal(cli.status, 0, cli.stdout + cli.stderr);
  assert.equal(existsSync(join(cliDir, '.agents/skills/global-agent-compute-ecosystem/catalogue.json')), true);
});

test('4. siso-agent-kit spawn loads agent-compute-ecosystem and runs find.py offline', (t) => {
  const world = makeTmp(t, 'cp-spawn');
  put(world, { 'tpl/desk/AGENTS.md.tmpl': '# {{id}}\n' });
  const home = join(world, 'homes/desk');
  const born = spawnAgent({ schema: SPAWN_SCHEMA, id: 'desk', kind: 'desk', home, vars: {}, skills: ['agent-compute-ecosystem'], skillRoots: [join(KIT_ROOT, 'skills')] }, { templates: join(world, 'tpl'), at: '2026-12-13T20:00:00Z' });
  assert.deepEqual(born.errors, []);
  const res = py(['.claude/skills/agent-compute-ecosystem/find.py', 'workerd', '--json'], home);
  assert.equal(res.status, 0, res.stderr);
  assert.ok(arr(parseJson(res.stdout)).some((h) => rec(h)['id'] === 'workerd-dynamic-loader'));

  const copied = makeTmp(t, 'cp-copy');
  cpSync(PACK, join(copied, 'pack'), { recursive: true });
  assert.match(py([join(copied, 'pack/find.py'), '--traps'], copied).stdout, /daytonaio\/daytona/);
});
