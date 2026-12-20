// agent-kit end to end on real artifacts: two disjoint synthetic client repos in temp dirs, a real global kit source on
// disk, real files, real mtimes, real child processes. No mocks: every assertion reads back what landed on disk.
import assert from 'node:assert/strict';
import {
  appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { isRecord, parseStrictJson, sha256 } from '../contract/contract.api.ts';
import { listFiles } from '../rewrite-gates/index.ts';
import { KIT_ROOT, makeTmp, put, runTs } from '../../test-support/support.ts';
import {
  ADAPTERS, HARNESS_TARGETS, KIT_LAYERS, LOCK_FILE, ROUTE_CLASSES, T3_MANIFEST, checkHarvestBundle, diffAgentKit, doctorAgentKit, nodeExec,
  probeAdapters, rollbackAgentKit, skillEvalProblem, SPAWN_SCHEMA, spawnAgent, validateAdapterDeclarations, validateAdapterPolicy,
} from './index.ts';
import { syncAgentKit } from './sync.ts';
import { runRouteCheck } from './route-check.ts';
import type { AdapterSpec, GateReport, SyncOptions } from './index.ts';

const NOW = Date.UTC(2026, 0, 31);
const DAY = 86_400_000;
const CLI = 'bin/siso-agent-kit.ts';

// ---- fixtures ------------------------------------------------------------------------------------------------------------------------------
const EVAL = { blindedEval: { k: 3, passRate: 1, judgeVendor: 'openai', authorVendor: 'anthropic' } };

function globalKit(dir: string, version: '1.0.0' | '1.1.0'): void {
  const v11 = version === '1.1.0';
  put(dir, {
    'skills/route-discipline/SKILL.md': `# route-discipline\nEvery deferral routes to a bead.${v11 ? '\nDecisions route to an openspec change.' : ''}\n`,
    'skills/route-discipline/skill.json': EVAL,
    'skills/eval-first/SKILL.md': '# eval-first\nNo skill ships without a machine gate.\n',
    'skills/eval-first/skill.json': { machineGate: 'gate.sh' },
    'skills/eval-first/gate.sh': '#!/bin/sh\nexit 0\n',
    'hooks/pre-commit-route.sh': `#!/bin/sh\n# kit ${version}\nexit 0\n`,
  });
  if (v11) put(dir, { 'skills/harvest-hygiene/SKILL.md': '# harvest-hygiene\nSanitize before upstream.\n', 'skills/harvest-hygiene/skill.json': EVAL });
  else put(dir, { 'wrappers/bd-safe.sh': '#!/bin/sh\nexec bd "$@"\n' });
}

const CLIENT_FILES = {
  '.claude/skills/client-invoicing/SKILL.md': '# client-invoicing\nClient-specific invoicing rules.\n',
  '.codex/skills/client-invoicing/SKILL.md': '# client-invoicing (codex)\n',
  '.claude/hooks/local-guard.sh': '#!/bin/sh\n# local hook, client-owned\nexit 0\n',
  'slices/billing/SKILL.md': '# billing slice\nSlice-only rules for billing.\n',
  'src/app.ts': 'export const app = 1;\n',
} as const;

interface Stage { readonly root: string; readonly v1: string; readonly v11: string; readonly tenant0: string; readonly clientB: string }

function stage(t: TestContext): Stage {
  const root = makeTmp(t, 'agent-kit');
  const s = { root, v1: join(root, 'kit-v1'), v11: join(root, 'kit-v11'), tenant0: join(root, 'tenant-0'), clientB: join(root, 'client-b') };
  globalKit(s.v1, '1.0.0');
  globalKit(s.v11, '1.1.0');
  put(s.tenant0, { 'README.md': '# tenant-0\n' });
  put(s.clientB, CLIENT_FILES);
  return s;
}

const opts = (targetDir: string, globalSourceDir: string, kitVersion: string, extra: Partial<SyncOptions> = {}): SyncOptions => ({
  targetDir, globalSourceDir, kitVersion, layers: [...KIT_LAYERS], harnessTargets: [...HARNESS_TARGETS],
  enabledAdapters: ['beads', 'git-ai', 'openspec'], ...extra,
});

/** Every file under dir (outside .out/.git) to its sha256. */
function tree(dir: string): Map<string, string> {
  return new Map(listFiles(dir).map((p) => [p, sha256(readFileSync(join(dir, p)))]));
}

const clientHashes = (dir: string): Map<string, string> => new Map(Object.keys(CLIENT_FILES).map((p) => [p, sha256(readFileSync(join(dir, p)))]));
const codes = (r: GateReport): string[] => [...new Set(r.findings.map((f) => f.code))].toSorted();
const read = (dir: string, p: string): string => readFileSync(join(dir, p), 'utf8');

function allStringsAndKeys(v: unknown, out: string[] = []): string[] {
  if (typeof v === 'string') out.push(v);
  else if (Array.isArray(v)) for (const x of v) allStringsAndKeys(x, out);
  else if (typeof v === 'object' && v !== null) for (const [k, x] of Object.entries(v)) { out.push(k); allStringsAndKeys(x, out); }
  return out;
}

// ---- adapters ------------------------------------------------------------------------------------------------------------------------------
test('adapters: six frontier tools declared with licences; entire and claude-mem hard-forbidden on ALL repos', () => {
  assert.equal(validateAdapterDeclarations().ok, true, JSON.stringify(validateAdapterDeclarations().findings));
  assert.deepEqual(ADAPTERS.map((a) => a.id), ['beads', 'entire', 'git-ai', 'openspec', 'claude-mem', 'familiar']);
  assert.equal(ADAPTERS.find((a) => a.id === 'entire')?.policy, 'forbidden');
  assert.equal(ADAPTERS.find((a) => a.id === 'claude-mem')?.policy, 'forbidden');
  assert.equal(ADAPTERS.find((a) => a.id === 'beads')?.policy, 'adopted');
  assert.equal(ADAPTERS.find((a) => a.id === 'openspec')?.policy, 'adopted');
  assert.equal(ADAPTERS.find((a) => a.id === 'familiar')?.policy, 'adopted');
  assert.equal(validateAdapterPolicy('private', ['beads', 'git-ai', 'openspec']).ok, true);
  assert.equal(validateAdapterPolicy('public-mit', ['beads', 'git-ai', 'openspec']).ok, true);
  for (const vis of ['private', 'public-mit'] as const) {
    const blocked = validateAdapterPolicy(vis, ['entire', 'claude-mem']);
    assert.equal(blocked.ok, false, `${vis}: entire and claude-mem must be refused`);
    assert.deepEqual(blocked.findings.map((f) => `${f.code} ${f.subject}`), ['PRIVACY_VIOLATION adapter:entire', 'PRIVACY_VIOLATION adapter:claude-mem']);
  }
  assert.deepEqual(codes(validateAdapterPolicy('internal', ['nope'])), ['ADAPTER_UNKNOWN', 'VISIBILITY_UNKNOWN']);
  const first = ADAPTERS[0];
  assert.ok(first);
  const dup: AdapterSpec[] = [...ADAPTERS, { ...first, license: 'GPL-3.0', artifacts: ['../escape'] }];
  assert.deepEqual(codes(validateAdapterDeclarations(dup)), ['ADAPTER_ABSOLUTE_ARTIFACT', 'ADAPTER_DUPLICATE', 'ADAPTER_LICENSE']);
});

test('adapters: probes run the real binary through the exec port (present, absent), never a fake', () => {
  const first = ADAPTERS[0];
  assert.ok(first);
  const base: AdapterSpec = { ...first, cli: 'node', probeArgs: ['--version'] };
  const [present] = probeAdapters(nodeExec, [base]);
  assert.equal(present?.installed, true);
  assert.equal(present?.version, process.version.slice(1));
  const [absent] = probeAdapters(nodeExec, [{ ...base, cli: 'siso-no-such-binary-agent-kit' }]);
  assert.deepEqual(absent, { id: 'beads', cli: 'siso-no-such-binary-agent-kit', installed: false, version: null });
  for (const p of probeAdapters()) assert.equal(p.installed || p.version === null, true, `${p.id}: a missing CLI reports no version`);
});

// ---- 1. initial sync -----------------------------------------------------------------------------------------------------------------------
test('1. initial sync installs v1.0.0 across claude/codex/antigravity/t3 with a portable lock; doctor and route-check pass', (t) => {
  const s = stage(t);
  const before = clientHashes(s.clientB);
  for (const dir of [s.tenant0, s.clientB]) {
    const r = syncAgentKit(opts(dir, s.v1, '1.0.0'));
    assert.equal(r.ok && r.applied, true, JSON.stringify(r.errors));
    assert.equal(r.previousVersion, null);
    for (const root of ['.claude/skills', '.codex/skills', '.agents/skills']) {
      assert.equal(read(dir, `${root}/global-route-discipline/SKILL.md`), read(s.v1, 'skills/route-discipline/SKILL.md'));
      assert.equal(read(dir, `${root}/global-eval-first/gate.sh`), read(s.v1, 'skills/eval-first/gate.sh'));
    }
    assert.equal(read(dir, '.claude/hooks/global-pre-commit-route.sh'), read(s.v1, 'hooks/pre-commit-route.sh'));
    assert.notEqual(statSync(join(dir, '.claude/hooks/global-pre-commit-route.sh')).mode & 0o111, 0, 'hook is executable');
    assert.equal(read(dir, '.siso/wrappers/global-bd-safe.sh'), read(s.v1, 'wrappers/bd-safe.sh'));
    const manifest: unknown = JSON.parse(read(dir, T3_MANIFEST));
    assert.equal(typeof manifest === 'object' && manifest !== null && 'kitVersion' in manifest ? manifest.kitVersion : null, '1.0.0');
    const lockText = read(dir, LOCK_FILE);
    const lock: unknown = JSON.parse(lockText);
    assert.equal(lockText.includes(s.root), false, 'lock carries no machine path');
    for (const v of allStringsAndKeys(lock)) assert.doesNotMatch(v, /^(?:\/|~|[A-Za-z]:[\\/])/, `absolute path in lock: ${v}`);
    const pinned = typeof lock === 'object' && lock !== null && 'files' in lock && typeof lock.files === 'object' && lock.files !== null ? lock.files : {};
    assert.equal(r.added.length, Object.keys(pinned).length);
    assert.equal(doctorAgentKit(dir, '1.0.0').ok, true, JSON.stringify(doctorAgentKit(dir, '1.0.0').findings));
    assert.equal(doctorAgentKit(dir, '1.1.0').ok, true, 'one minor behind is allowed');
    const route = runRouteCheck(dir, { nowMs: NOW });
    assert.equal(route.ok, true, JSON.stringify(route.findings));
    const again = syncAgentKit(opts(dir, s.v1, '1.0.0'));
    assert.deepEqual([again.added.length, again.updated.length, again.removed.length, again.snapshotDir], [0, 0, 0, null], 'idempotent');
  }
  assert.deepEqual(clientHashes(s.clientB), before, 'client-b custom files untouched');
  assert.equal(read(s.clientB, '.claude/skills/client-invoicing/SKILL.md'), CLIENT_FILES['.claude/skills/client-invoicing/SKILL.md']);
});

test('client sync extends a global-only lock, keeps global auto-updates safe and prunes only removed pins', (t) => {
  const { root, clientB: dir, v1 } = stage(t);
  const clientSourceDir = join(root, 'client-pack');
  const global = opts(dir, v1, '1.0.0');
  const both = { ...global, clientSourceDir, clientPrefix: 'demo' };
  put(clientSourceDir, {
    'skills/invoice/SKILL.md': '# invoice', 'skills/invoice/ref/example.md': 'example',
    'skills/retired/SKILL.md': 'old', 'hooks/local.sh': 'local',
  });
  assert.ok(syncAgentKit(global).applied);
  const legacy = read(dir, LOCK_FILE);
  assert.doesNotMatch(legacy, /clientPrefix/);
  assert.ok(doctorAgentKit(dir, '1.0.0').ok);
  assert.equal(syncAgentKit(global).snapshotDir, null);
  assert.equal(read(dir, LOCK_FILE), legacy);
  const local = clientHashes(dir);
  const added = syncAgentKit(both);
  assert.ok(added.applied, JSON.stringify(added.errors));
  assert.equal(added.added.length, 9);
  assert.deepEqual(added.updated, [T3_MANIFEST]);
  assert.match(read(dir, LOCK_FILE), /"clientPrefix": "demo"/);
  assert.ok(!read(dir, LOCK_FILE).includes(clientSourceDir));
  assert.match(read(dir, T3_MANIFEST), /"clientSkills":[^]*"demo-invoice"/);
  assert.equal(existsSync(join(dir, '.claude/hooks/demo-local.sh')), false);
  for (const h of ['.claude', '.codex', '.agents']) {
    assert.equal(read(dir, `${h}/skills/demo-invoice/SKILL.md`), '# invoice');
    assert.equal(read(dir, `${h}/skills/demo-invoice/ref/example.md`), 'example');
  }
  assert.ok(doctorAgentKit(dir, '1.0.0').ok);
  assert.equal(syncAgentKit(both).snapshotDir, null);
  const automatic = syncAgentKit(global);
  assert.ok(automatic.applied);
  assert.equal(automatic.snapshotDir, null, 'global updates retain the client pins');
  const before = tree(dir);
  rmSync(join(clientSourceDir, 'skills/retired'), { recursive: true });
  rmSync(join(clientSourceDir, 'skills/invoice/ref/example.md'));
  const next = { ...both, kitVersion: '1.1.0' };
  const plan = diffAgentKit(next);
  assert.equal(plan.removed.length, 6);
  assert.ok(plan.removed.every((p) => p.includes('/demo-')));
  assert.ok(plan.preservedClientFiles.every((p) => !p.includes('/demo-')));
  assert.deepEqual(plan.updated, [T3_MANIFEST]);
  assert.ok(syncAgentKit(next).applied);
  assert.ok(plan.removed.every((p) => !existsSync(join(dir, p))));
  assert.equal(existsSync(join(dir, '.agents/skills/demo-retired')), false);
  assert.ok(doctorAgentKit(dir, '1.1.0').ok);
  assert.deepEqual(clientHashes(dir), local);
  assert.ok(rollbackAgentKit(dir).ok);
  assert.deepEqual(tree(dir), before);
});

test('T3-only client skills survive automatic global upgrades and reject a tampered manifest', (t) => {
  const { root, tenant0: dir, v1, v11 } = stage(t);
  const clientSourceDir = join(root, 'pack');
  put(clientSourceDir, { 'skills/invoice/SKILL.md': 'invoice' });
  const first = opts(dir, v1, '1.0.0', { clientSourceDir, clientPrefix: 'demo', harnessTargets: ['t3'] });
  assert.ok(syncAgentKit(first).applied);
  const next = opts(dir, v11, '1.1.0', { harnessTargets: ['t3'] });
  assert.ok(syncAgentKit(next).applied);
  assert.match(read(dir, T3_MANIFEST), /"demo-invoice"/);
  writeFileSync(join(dir, T3_MANIFEST), '{}');
  assert.equal(syncAgentKit({ ...next, force: true }).applied, false);
});

test('client namespaces and skill collisions fail before writing, even under force', (t) => {
  const { root, tenant0: dir, v1 } = stage(t);
  const clientSourceDir = join(root, 'pack');
  put(clientSourceDir, { 'skills/invoice/SKILL.md': 'invoice' });
  const base = opts(dir, v1, '1.0.0', { force: true });
  const both = { ...base, clientSourceDir, clientPrefix: 'demo' };
  const before = tree(dir);
  for (const clientPrefix of ['global', 'global-sub', 'Demo', '', 'a--b', '../demo', 'a.b', 'demo-']) {
    assert.equal(syncAgentKit({ ...both, clientPrefix }).applied, false, clientPrefix);
  }
  assert.equal(syncAgentKit({ ...base, clientSourceDir }).applied, false);
  assert.equal(syncAgentKit({ ...base, clientPrefix: 'demo' }).applied, false);
  assert.equal(syncAgentKit({ ...both, layers: ['global'] }).applied, false);
  assert.equal(syncAgentKit({ ...both, clientSourceDir: join(root, 'missing') }).applied, false);
  put(clientSourceDir, { 'skills/eval-first/SKILL.md': read(v1, 'skills/eval-first/SKILL.md') });
  const collision = syncAgentKit(both);
  assert.equal(collision.applied, false);
  assert.match(collision.errors.join(' '), /cross-layer collision/);
  assert.deepEqual(tree(dir), before);
  assert.equal(existsSync(join(dir, '.out')), false);
});

test('client CLI, doctor and sync enforce the declared skill prefix and reject forged lock entries', (t) => {
  const { root, tenant0: dir, v1 } = stage(t);
  const clientSourceDir = join(root, 'pack');
  put(clientSourceDir, { 'skills/invoice/SKILL.md': 'invoice' });
  const args = [dir, '--source', v1, '--kit-version', '1.0.0', '--client-source', clientSourceDir, '--client-prefix', 'demo'];
  assert.equal(runTs(CLI, ['diff', ...args]).status, 0);
  assert.equal(existsSync(join(dir, LOCK_FILE)), false);
  assert.equal(runTs(CLI, ['sync', ...args]).status, 0);
  assert.equal(runTs(CLI, ['doctor', dir, '--upstream', '1.0.0']).status, 0);
  const path = join(dir, '.claude/skills/demo-invoice/SKILL.md');
  const check = (): string[] => codes(doctorAgentKit(dir, '1.0.0'));
  writeFileSync(path, 'modified');
  assert.deepEqual(check(), ['MANAGED_TAMPERED']);
  rmSync(path);
  assert.deepEqual(check(), ['MANAGED_MISSING']);
  writeFileSync(path, 'invoice');
  const lock = parseStrictJson(read(dir, LOCK_FILE));
  assert.ok(lock.ok && isRecord(lock.value) && isRecord(lock.value['files']));
  const files = lock.value['files'];
  for (const foreign of ['.claude/skills/other-invoice/SKILL.md', '.codex/skills/demox-a/SKILL.md', '.claude/hooks/demo-hook.sh', 'src/demo-x']) {
    put(dir, { [foreign]: 'keep', [LOCK_FILE]: { ...lock.value, files: { ...files, [foreign]: sha256('keep') } } });
    assert.ok(check().includes('LOCK_FOREIGN_PATH'), foreign);
    assert.equal(syncAgentKit(opts(dir, v1, '1.0.0', { clientSourceDir, clientPrefix: 'demo', force: true })).applied, false);
    assert.equal(read(dir, foreign), 'keep');
  }
  put(dir, { [LOCK_FILE]: { ...lock.value, files: { ...files, '.agents/skills/demo-eval-first/SKILL.md': sha256('x') } } });
  assert.ok(check().includes('LOCK_LAYER_COLLISION'));
  put(dir, { [LOCK_FILE]: { ...lock.value, clientPrefix: 'global' } });
  assert.ok(check().includes('LOCK_INVALID'));
  put(dir, { [LOCK_FILE]: { ...lock.value, clientPrefix: undefined } });
  assert.ok(check().includes('LOCK_FOREIGN_PATH'));
});

// ---- 2. upgrade ----------------------------------------------------------------------------------------------------------------------------
test('2. v1.0.0 -> v1.1.0: diff shows the exact delta first, then sync updates both tenants with 0 client overwrites', (t) => {
  const s = stage(t);
  for (const dir of [s.tenant0, s.clientB]) assert.equal(syncAgentKit(opts(dir, s.v1, '1.0.0')).applied, true);
  const clientBefore = clientHashes(s.clientB);
  for (const dir of [s.tenant0, s.clientB]) {
    const treeBefore = tree(dir);
    const plan = diffAgentKit(opts(dir, s.v11, '1.1.0'));
    assert.deepEqual(tree(dir), treeBefore, 'diff writes nothing');
    assert.equal(plan.ok, true);
    assert.equal(plan.previousVersion, '1.0.0');
    assert.deepEqual(plan.added, ['.agents/skills/global-harvest-hygiene/SKILL.md', '.agents/skills/global-harvest-hygiene/skill.json',
      '.claude/skills/global-harvest-hygiene/SKILL.md', '.claude/skills/global-harvest-hygiene/skill.json',
      '.codex/skills/global-harvest-hygiene/SKILL.md', '.codex/skills/global-harvest-hygiene/skill.json']);
    assert.deepEqual(plan.updated, ['.agents/skills/global-route-discipline/SKILL.md', '.claude/hooks/global-pre-commit-route.sh',
      '.claude/skills/global-route-discipline/SKILL.md', '.codex/skills/global-route-discipline/SKILL.md', T3_MANIFEST]);
    assert.deepEqual(plan.removed, ['.siso/wrappers/global-bd-safe.sh']);
    assert.deepEqual(plan.localConflict, []);
    const r = syncAgentKit(opts(dir, s.v11, '1.1.0'));
    assert.equal(r.applied, true, JSON.stringify(r.errors));
    assert.deepEqual([r.added, r.updated, r.removed], [plan.added, plan.updated, plan.removed], 'sync did exactly what diff said');
    assert.equal(r.snapshotDir, '.out/agent-kit-snapshots/1.0.0');
    assert.equal(read(dir, '.codex/skills/global-route-discipline/SKILL.md'), read(s.v11, 'skills/route-discipline/SKILL.md'));
    assert.equal(statSync(join(dir, '.siso/wrappers'), { throwIfNoEntry: false }), undefined, 'emptied managed dir pruned');
    assert.equal(doctorAgentKit(dir, '1.1.0').ok, true, JSON.stringify(doctorAgentKit(dir, '1.1.0').findings));
  }
  assert.deepEqual(clientHashes(s.clientB), clientBefore, 'client skill, codex client skill, slice skill and local hook: 0 overwrites');
  const planB = diffAgentKit(opts(s.clientB, s.v11, '1.1.0'));
  for (const p of ['.claude/skills/client-invoicing/SKILL.md', '.claude/hooks/local-guard.sh', 'slices/billing/SKILL.md']) {
    assert.ok(planB.preservedClientFiles.includes(p), `${p} listed as preserved`);
  }
});

test('2b. a hand-edited managed file or an unmanaged collision refuses the sync (nothing written) unless --force', (t) => {
  const s = stage(t);
  assert.equal(syncAgentKit(opts(s.clientB, s.v1, '1.0.0')).applied, true);
  writeFileSync(join(s.clientB, '.claude/skills/global-route-discipline/SKILL.md'), '# locally patched\n');
  put(s.clientB, { '.codex/skills/global-harvest-hygiene/SKILL.md': '# a client file squatting the global name\n' });
  const before = tree(s.clientB);
  const refused = syncAgentKit(opts(s.clientB, s.v11, '1.1.0'));
  assert.equal(refused.applied, false);
  assert.deepEqual(refused.localConflict, [
    { path: '.claude/skills/global-route-discipline/SKILL.md', reason: 'hand-edited' },
    { path: '.codex/skills/global-harvest-hygiene/SKILL.md', reason: 'unmanaged-collision' },
  ]);
  assert.deepEqual(tree(s.clientB), before, 'refused sync wrote nothing');
  const forced = syncAgentKit(opts(s.clientB, s.v11, '1.1.0', { force: true }));
  assert.equal(forced.applied, true);
  assert.equal(read(s.clientB, '.out/agent-kit-snapshots/1.0.0/files/.claude/skills/global-route-discipline/SKILL.md'), '# locally patched\n');
  const back = rollbackAgentKit(s.clientB);
  assert.equal(back.ok, true, JSON.stringify(back.errors));
  assert.deepEqual(tree(s.clientB), before, 'rollback returns even the forced-over local bytes');
});

test('2c. --protect-missing blocks repair before snapshot even with --force and still allows new files', (t) => {
  const { clientB: dir, v1, v11 } = stage(t);
  const install = opts(dir, v1, '1.0.0');
  const guarded = { ...install, protectMissing: true };
  assert.equal(syncAgentKit(guarded).applied, true);
  const missing = '.codex/skills/global-route-discipline/SKILL.md';
  const addition = '.codex/skills/global-harvest-hygiene/SKILL.md';
  rmSync(join(dir, missing));
  const before = tree(dir);
  const snapshots = tree(join(dir, '.out'));
  assert.equal(syncAgentKit(guarded).ok, false, 'same-version repair is also protected');
  const upgrade = opts(dir, v11, '1.1.0', { protectMissing: true });
  const plan = diffAgentKit(upgrade);
  assert.equal(plan.ok, false);
  assert.ok(plan.errors.some((e) => e.includes(`MANAGED_MISSING ${missing}`)));
  assert.equal(plan.added.includes(missing), false);
  assert.ok(plan.added.includes(addition));
  const refused = syncAgentKit({ ...upgrade, force: true });
  assert.deepEqual(refused, { ...plan, applied: false, snapshotDir: null });

  const args = [dir, '--source', v11, '--kit-version', '1.1.0', '--protect-missing'];
  const diff = runTs(CLI, ['diff', ...args, '--json']);
  assert.equal(diff.status, 1, diff.stderr);
  const parsed = parseStrictJson(diff.stdout);
  assert.ok(parsed.ok);
  assert.deepEqual(parsed.value, plan);
  const sync = runTs(CLI, ['sync', ...args, '--force']);
  assert.equal(sync.status, 1, sync.stderr);
  assert.ok(sync.stdout.includes(`ERROR MANAGED_MISSING ${missing}`), sync.stdout);
  const rollback = runTs(CLI, ['rollback', dir, '--protect-missing', '--force']);
  assert.equal(rollback.status, 2);
  assert.match(rollback.stderr, /--protect-missing applies only to sync and diff/);
  assert.deepEqual(tree(dir), before, 'refusal preserves the lock and all destination files');
  assert.deepEqual(tree(join(dir, '.out')), snapshots, 'refusal leaves snapshots unchanged');

  assert.deepEqual(diffAgentKit(install).added, [missing]);
  const repair = runTs(CLI, ['sync', dir, '--source', v1, '--kit-version', '1.0.0']);
  assert.equal(repair.status, 0, repair.stdout + repair.stderr);
  assert.equal(read(dir, missing), read(v1, 'skills/route-discipline/SKILL.md'));
  rmSync(join(dir, '.siso/wrappers/global-bd-safe.sh')); // Already retired upstream.
  assert.equal(syncAgentKit(upgrade).applied, true);
  assert.equal(read(dir, addition), read(v11, 'skills/harvest-hygiene/SKILL.md'));
});

test('snapshots bind each harness to its own prior bytes and reject corrupt or aliased copies before restoring any file', (t) => {
  const { clientB: dir, v1, v11 } = stage(t);
  const payload = 'skills/route-discipline/payload.bin';
  const original = Buffer.from([0, 255, 127, 1]);
  put(v1, { 'skills/drop/SKILL.md': '# retired skill\n' });
  writeFileSync(join(v1, payload), original);
  writeFileSync(join(v11, payload), Buffer.alloc(0));
  assert.equal(syncAgentKit(opts(dir, v1, '1.0.0')).applied, true);
  const rel = 'skills/global-route-discipline/payload.bin';
  const edited = Buffer.from([1, 0, 253]);
  writeFileSync(join(dir, '.codex', rel), edited);
  const before = tree(dir);
  const update = syncAgentKit(opts(dir, v11, '1.1.0', { force: true }));
  assert.ok(update.applied && update.snapshotDir);
  const snapshot = join(dir, update.snapshotDir);
  const parsed = parseStrictJson(read(snapshot, 'snapshot.json'));
  assert.ok(parsed.ok && isRecord(parsed.value) && isRecord(parsed.value['files']));
  for (const root of ['.agents', '.claude', '.codex']) {
    const saved = readFileSync(join(snapshot, 'files', root, rel));
    assert.deepEqual(saved, root === '.codex' ? edited : original);
    assert.equal(parsed.value['files'][`${root}/${rel}`], sha256(saved));
    assert.equal(statSync(join(dir, root, rel)).size, 0);
  }
  const upgraded = tree(dir);
  const folder = join(snapshot, 'files', '.codex');
  writeFileSync(join(folder, rel), original);
  assert.match(rollbackAgentKit(dir).errors.join('\n'), /snapshot copy .* corrupt/);
  assert.deepEqual(tree(dir), upgraded, 'late corruption leaves earlier files, lock and additions intact');
  assert.equal(existsSync(join(dir, '.agents/skills/global-drop')), false, 'a failed restore leaves no new directories');
  writeFileSync(join(folder, rel), edited);
  renameSync(folder, `${folder}-moved`);
  symlinkSync(`${folder}-moved`, folder, 'dir');
  assert.match(rollbackAgentKit(dir).errors.join('\n'), /symlink/);
  assert.deepEqual(tree(dir), upgraded);
  rmSync(folder);
  renameSync(`${folder}-moved`, folder);
  assert.equal(rollbackAgentKit(dir).ok, true);
  assert.deepEqual(tree(dir), before);
});

test('rollback refuses incomplete upgrade snapshots and can still undo the first install', (t) => {
  const { clientB: dir, v1, v11 } = stage(t);
  const initial = tree(dir);
  const harnessTargets = ['t3'] as const;
  assert.equal(syncAgentKit(opts(dir, v1, '1.0.0', { harnessTargets })).applied, true);
  const upgrade = syncAgentKit(opts(dir, v11, '1.1.0', { harnessTargets }));
  assert.ok(upgrade.applied && upgrade.snapshotDir);
  const upgraded = tree(dir);
  const snapshot = join(dir, upgrade.snapshotDir);
  const meta = read(snapshot, 'snapshot.json');
  const parsed = parseStrictJson(meta);
  assert.ok(parsed.ok && isRecord(parsed.value) && isRecord(parsed.value['files']));
  parsed.value['files'][T3_MANIFEST] = false;
  writeFileSync(join(snapshot, 'snapshot.json'), JSON.stringify(parsed.value));
  assert.match(rollbackAgentKit(dir).errors.join('\n'), /snapshot entry .* is malformed/);
  assert.deepEqual(tree(dir), upgraded);
  writeFileSync(join(snapshot, 'snapshot.json'), meta);
  const lock = join(snapshot, LOCK_FILE);
  renameSync(lock, `${lock}.bak`);
  assert.match(rollbackAgentKit(dir).errors.join('\n'), /snapshot lock is missing or invalid/);
  assert.deepEqual(tree(dir), upgraded);
  renameSync(`${lock}.bak`, lock);
  assert.equal(rollbackAgentKit(dir).restoredVersion, '1.0.0');
  assert.equal(rollbackAgentKit(dir).ok, true);
  assert.deepEqual(tree(dir), initial);
});

// ---- 3. rollback ---------------------------------------------------------------------------------------------------------------------------
test('3. rollback restores v1.0.0 byte for byte, lock included, and keeps client files (even ones added after the upgrade)', (t) => {
  const s = stage(t);
  assert.equal(syncAgentKit(opts(s.clientB, s.v1, '1.0.0')).applied, true);
  const v1Tree = tree(s.clientB);
  const v1Lock = readFileSync(join(s.clientB, LOCK_FILE));
  assert.equal(syncAgentKit(opts(s.clientB, s.v11, '1.1.0')).applied, true);
  assert.notDeepEqual(tree(s.clientB), v1Tree);
  put(s.clientB, { 'slices/billing/notes.md': 'added after the upgrade\n' });
  writeFileSync(join(s.clientB, '.agents/skills/global-route-discipline/SKILL.md'), 'hand edit\n');
  const refused = rollbackAgentKit(s.clientB);
  assert.equal(refused.ok, false);
  assert.match(refused.errors.join('\n'), /hand-edited since the sync/);
  writeFileSync(join(s.clientB, '.agents/skills/global-route-discipline/SKILL.md'), read(s.v11, 'skills/route-discipline/SKILL.md'));
  const r = rollbackAgentKit(s.clientB);
  assert.equal(r.ok, true, JSON.stringify(r.errors));
  assert.equal(r.restoredVersion, '1.0.0');
  const expected = new Map([...v1Tree, ['slices/billing/notes.md', sha256('added after the upgrade\n')]]);
  const byKey = (a: readonly [string, string], b: readonly [string, string]): number => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
  assert.deepEqual(new Map([...tree(s.clientB)].toSorted(byKey)), new Map([...expected].toSorted(byKey)), 'byte-for-byte v1.0.0 plus the new client file');
  assert.deepEqual(readFileSync(join(s.clientB, LOCK_FILE)), v1Lock);
  assert.equal(doctorAgentKit(s.clientB, '1.0.0').ok, true);
});

// ---- 4. doctor -----------------------------------------------------------------------------------------------------------------------------
test('4. doctor fails closed: stale lock, tampered file, absolute path in lock, entire on public-mit, missing/invalid lock', (t) => {
  const s = stage(t);
  assert.equal(syncAgentKit(opts(s.tenant0, s.v1, '1.0.0')).applied, true);
  const lockPath = join(s.tenant0, LOCK_FILE);
  const good = read(s.tenant0, LOCK_FILE);
  assert.deepEqual(codes(doctorAgentKit(s.tenant0, '1.3.0')), ['MINOR_DRIFT']);
  assert.deepEqual(codes(doctorAgentKit(s.tenant0, '2.0.0')), ['MAJOR_BEHIND']);
  writeFileSync(join(s.tenant0, '.agents/skills/global-route-discipline/SKILL.md'), 'tampered\n');
  const tampered = doctorAgentKit(s.tenant0, '1.0.0');
  assert.deepEqual(tampered.findings.map((f) => `${f.code} ${f.subject}`), ['MANAGED_TAMPERED .agents/skills/global-route-discipline/SKILL.md']);
  writeFileSync(join(s.tenant0, '.agents/skills/global-route-discipline/SKILL.md'), read(s.v1, 'skills/route-discipline/SKILL.md'));
  assert.equal(doctorAgentKit(s.tenant0, '1.0.0').ok, true);
  const lock: unknown = JSON.parse(good);
  assert.ok(typeof lock === 'object' && lock !== null && 'files' in lock && typeof lock.files === 'object' && lock.files !== null);
  writeFileSync(lockPath, JSON.stringify({ ...lock, files: { ...lock.files, [join(s.tenant0, 'outside.md')]: sha256('x') } }));
  assert.ok(codes(doctorAgentKit(s.tenant0, '1.0.0')).includes('LOCK_ABSOLUTE_PATH'));
  assert.ok(codes(doctorAgentKit(s.tenant0, '1.0.0')).includes('LOCK_REF_MISMATCH'));
  writeFileSync(lockPath, JSON.stringify({ ...lock, files: { ...lock.files, 'slices/billing/SKILL.md': sha256('x') } }));
  assert.ok(codes(doctorAgentKit(s.tenant0, '1.0.0')).includes('LOCK_FOREIGN_PATH'));
  writeFileSync(lockPath, JSON.stringify({ ...lock, repoVisibility: 'public-mit', enabledAdapters: ['beads', 'entire', 'claude-mem'] }));
  const privacy = doctorAgentKit(s.tenant0, '1.0.0');
  assert.deepEqual(privacy.findings.map((f) => `${f.code} ${f.subject}`), ['PRIVACY_VIOLATION adapter:entire', 'PRIVACY_VIOLATION adapter:claude-mem']);
  writeFileSync(lockPath, '{"schema":"siso.agent-kit-lock/1","schema":"x"}');
  assert.deepEqual(codes(doctorAgentKit(s.tenant0, '1.0.0')), ['LOCK_INVALID']);
  writeFileSync(lockPath, 'not json');
  assert.deepEqual(codes(doctorAgentKit(s.tenant0, '1.0.0')), ['LOCK_INVALID']);
  rmSync(lockPath);
  assert.deepEqual(codes(doctorAgentKit(s.tenant0, '1.0.0')), ['LOCK_MISSING']);
  // the privacy wall holds at install time on BOTH private and public-mit repos
  const before = tree(s.clientB);
  const refusedPriv = syncAgentKit(opts(s.clientB, s.v1, '1.0.0', { repoVisibility: 'private', enabledAdapters: ['entire', 'claude-mem'] }));
  assert.equal(refusedPriv.applied, false);
  assert.match(refusedPriv.errors.join('\n'), /PRIVACY_VIOLATION adapter:entire/);
  assert.match(refusedPriv.errors.join('\n'), /PRIVACY_VIOLATION adapter:claude-mem/);
  const refused = syncAgentKit(opts(s.clientB, s.v1, '1.0.0', { repoVisibility: 'public-mit', enabledAdapters: ['entire'] }));
  assert.equal(refused.applied, false);
  assert.match(refused.errors.join('\n'), /PRIVACY_VIOLATION adapter:entire/);
  assert.deepEqual(tree(s.clientB), before);
});

// ---- 5. route-check ------------------------------------------------------------------------------------------------------------------------
function cleanRepo(dir: string): void {
  put(dir, {
    'src/pay.ts': '// TODO(bead:bd-a1b2): retry the webhook\nexport const pay = 1;\n',
    'src/old.py': '# FIXME issue:#42 drop the shim\n',
    'src/pay.test.ts': '// TODO anonymous todos are fine in tests\n',
    '.beads/issues.jsonl': '{"id":"bd-a1b2","title":"retry the webhook"}\n',
    '.beads/notes.md': 'STILL_OPEN: tracked here, inside the fence\n',
    'openspec/changes/add-retry/proposal.md': '# add retry\nLEFT_AS_FUTURE_WORK is fine inside openspec\n',
    'openspec/changes/add-retry/tasks.md': '- [ ] retry\n',
    'scratch/fresh.md': 'today\n',
    'scratch/old-but-archived.md': 'archive:_data/archive/2026-01-01-old\n',
    'global/skills/proven/SKILL.md': '# proven\n',
    'global/skills/proven/skill.json': EVAL,
    'global/skills/gated/SKILL.md': '# gated\n',
    'global/skills/gated/skill.json': { machineGate: 'check.sh' },
    'global/skills/gated/check.sh': '#!/bin/sh\n',
    'docs/HANDOFF-old.md': 'done, see bead:bd-a1b2\n',
    'README.md': '# clean\n',
  });
  utimesSync(join(dir, 'scratch/fresh.md'), (NOW - 13 * DAY) / 1000, (NOW - 13 * DAY) / 1000);
  utimesSync(join(dir, 'scratch/old-but-archived.md'), (NOW - 90 * DAY) / 1000, (NOW - 90 * DAY) / 1000);
  utimesSync(join(dir, 'docs/HANDOFF-old.md'), (NOW - 90 * DAY) / 1000, (NOW - 90 * DAY) / 1000);
}

test('5. route-check: exits 0 on a clean repo and fails closed on every one of the 10 planted drops', (t) => {
  const clean = makeTmp(t, 'route-clean');
  cleanRepo(clean);
  const ok = runRouteCheck(clean, { nowMs: NOW });
  assert.equal(ok.ok, true, JSON.stringify(ok.findings));
  assert.equal(ok.findings.length, 0);
  const dirty = makeTmp(t, 'route-dirty');
  cleanRepo(dirty);
  put(dirty, {
    'docs/report.md': 'Shipped. OWED_OUTSIDE_FENCE: the retry path is untested\n',
    'src/anon.ts': 'export const x = 1; // TODO make this configurable\n',
    '_data/scratch/forgotten.md': 'half an idea\n',
    'global/skills/unproven/SKILL.md': '# unproven\n',
    'global/skills/self-judged/SKILL.md': '# self-judged\n',
    'global/skills/self-judged/skill.json': { blindedEval: { k: 3, passRate: 1, judgeVendor: 'anthropic', authorVendor: 'anthropic' } },
    'transcripts/session-1.jsonl': '{"role":"user"}\n',
    '.entire/checkpoint-1.json': '{"checkpoint":1}\n',
    '.claude-mem/store.sqlite': 'sqlite',
    'openspec/changes/orphan/tasks.md': '- [ ] who proposed this?\n',
    'src/ref.ts': '// see bead:bd-zz99 for context\n',
    'notes/agent-handoff.md': 'pick this up later\n',
  });
  writeFileSync(join(dirty, '.beads/issues.jsonl'), '{"id":"bd-a1b2"}\nnot json\n');
  utimesSync(join(dirty, '_data/scratch/forgotten.md'), (NOW - 15 * DAY) / 1000, (NOW - 15 * DAY) / 1000);
  utimesSync(join(dirty, 'notes/agent-handoff.md'), (NOW - 30 * DAY) / 1000, (NOW - 30 * DAY) / 1000);
  const bad = runRouteCheck(dirty, { nowMs: NOW });
  assert.equal(bad.ok, false);
  assert.deepEqual(codes(bad), ROUTE_CLASSES.map((c) => c.code).toSorted(), 'all ten classes fire');
  const at = (code: string): string[] => bad.findings.filter((f) => f.code === code).map((f) => f.subject).toSorted();
  assert.deepEqual(at('UNFOLDED_CAVEAT'), ['docs/report.md:1']);
  assert.deepEqual(at('ANON_TODO'), ['src/anon.ts:1']);
  assert.deepEqual(at('STALE_SCRATCH'), ['_data/scratch/forgotten.md']);
  assert.deepEqual(at('UNEVALED_GLOBAL_SKILL'), ['global/skills/self-judged/SKILL.md', 'global/skills/unproven/SKILL.md']);
  assert.deepEqual(at('DANGLING_BEAD_REF'), ['src/ref.ts']);
  const lenient = runRouteCheck(dirty, { nowMs: NOW, maxScratchDays: 60 });
  assert.equal(lenient.findings.some((f) => f.code === 'STALE_SCRATCH'), false, 'age limit is the injected one');
});

// ---- 6. harvest-check ----------------------------------------------------------------------------------------------------------------------
const CLIENT_NAME = 'zorblax';
const DENY = sha256(CLIENT_NAME);

function cleanBundle(dir: string): void {
  put(dir, {
    'harvest.json': {
      schema: 'siso.harvest-bundle/1',
      items: [
        { kind: 'skill', path: 'skills/retry-discipline/SKILL.md', blindedEval: { k: 3, passK: true, judgeVendor: 'openai', authorVendor: 'anthropic' } },
        { kind: 'scar', path: 'scars/unbounded-retry.md', pattern: 'while \\(true\\)', plantedFixture: { path: 'fixtures/unbounded-retry.ts.txt' } },
        { kind: 'gate', path: 'gates/retry-gate.md', plantedFixture: { path: 'fixtures/unbounded-retry.ts.txt' } },
        { kind: 'metric', path: 'metrics/route-check.json' },
      ],
    },
    'skills/retry-discipline/SKILL.md': '# retry-discipline\nBound every retry loop with a budget.\n',
    'scars/unbounded-retry.md': 'An unbounded retry loop hammered a webhook for hours. Never again.\n',
    'gates/retry-gate.md': 'Flags while(true) around a network call.\n',
    'fixtures/unbounded-retry.ts.txt': 'while (true) { await send(); }\n',
    'metrics/route-check.json': { tenantCount: 2, dropsCaughtPerWeek: 14, falsePositiveRate: 0 },
  });
}

test('5b. route-check: a hyphenated bead routes a stale note; a siso.eval-receipt/1 skill must verify in full', (t) => {
  const dir = makeTmp(t, 'route-v24');
  cleanRepo(dir);
  const skill = '# receipted\n';
  const receipt = {
    schema: 'siso.eval-receipt/1', planSha256: sha256('plan'), skillSha256: sha256(skill), authorVendor: 'anthropic', judgeVendor: 'openai', k: 2,
    trials: [{ trialId: 't1', arm: 'treatment', passed: true, checksPassed: 1, checksTotal: 1 },
      { trialId: 't2', arm: 'treatment', passed: true, checksPassed: 1, checksTotal: 1 },
      { trialId: 'c1', arm: 'control', passed: false, checksPassed: 0, checksTotal: 1 }],
    judgeVerdicts: [{ trialId: 't1', winner: 'treatment', rubricPassed: true }, { trialId: 't2', winner: 'treatment', rubricPassed: true }],
    passRate: 1, passK: true,
  };
  put(dir, {
    '.beads/issues.jsonl': '{"id":"bd-a1b2","title":"retry the webhook"}\n{"id":"bd-pay-retry.v2","title":"pay retry"}\n',
    'scratch/old-routed.md': 'moved to bead:bd-pay-retry.v2\n',
    'global/skills/receipted/SKILL.md': skill,
    'global/skills/receipted/skill.json': { blindedEval: receipt },
    'global/skills/forged/SKILL.md': skill,
    'global/skills/forged/skill.json': { blindedEval: { ...receipt, passRate: 1, trials: [] } },
  });
  utimesSync(join(dir, 'scratch/old-routed.md'), (NOW - 90 * DAY) / 1000, (NOW - 90 * DAY) / 1000);
  assert.equal(skillEvalProblem(dir, 'global/skills/receipted/SKILL.md'), null);
  assert.notEqual(skillEvalProblem(dir, 'global/skills/forged/SKILL.md'), null, 'a hand-typed receipt with no trials passed');
  const r = runRouteCheck(dir, { nowMs: NOW });
  assert.deepEqual(r.findings.map((f) => f.code), ['UNEVALED_GLOBAL_SKILL'], JSON.stringify(r.findings));
});

test('6. harvest-check: exits 0 on a sanitized bundle and fails closed on each leak or unproven item', (t) => {
  const clean = makeTmp(t, 'harvest-clean');
  cleanBundle(clean);
  const ok = checkHarvestBundle(clean, { extraDenylist: [DENY] });
  assert.equal(ok.ok, true, JSON.stringify(ok.findings));
  const variant = (label: string, files: Parameters<typeof put>[1]): GateReport => {
    const dir = makeTmp(t, `harvest-${label}`);
    cleanBundle(dir);
    put(dir, files);
    return checkHarvestBundle(dir, { extraDenylist: [DENY] });
  };
  const token = ['ghp', '_', 'A1b2C3d4'.repeat(5)].join('');
  const personal = ['', 'home', 'someone', 'notes.md'].join('/');
  assert.ok(codes(variant('name', { 'scars/unbounded-retry.md': 'Seen at Zorblax during the rollout.\n' })).includes('LEAK_DENYLISTED_NAME'));
  assert.ok(codes(variant('email', { 'scars/unbounded-retry.md': 'email: ops@example.com\n' })).includes('PII_FIELD'));
  assert.ok(codes(variant('email-bare', { 'scars/unbounded-retry.md': 'ping ops@example.com\n' })).includes('LEAK_EMAIL'));
  assert.ok(codes(variant('pii', { 'metrics/route-check.json': { nationalId: '079123456789', address: '12 Some Street' } })).includes('PII_FIELD'));
  assert.ok(codes(variant('phone', { 'scars/unbounded-retry.md': 'called 0912345678 about it\n' })).includes('PII_PHONE'));
  const secret = codes(variant('secret', { 'gates/retry-gate.md': `token ${token}\n` }));
  assert.ok(secret.includes('SECRET') && secret.includes('LEAK_SECRET_TOKEN'), secret.join(','));
  assert.ok(codes(variant('path', { 'scars/unbounded-retry.md': `see ${personal}\n` })).includes('LEAK_PERSONAL_PATH'));
  const items = (skillEval: unknown, scar: Record<string, unknown>): Parameters<typeof put>[1] => ({
    'harvest.json': { schema: 'siso.harvest-bundle/1', items: [
      { kind: 'skill', path: 'skills/retry-discipline/SKILL.md', ...(skillEval === null ? {} : { blindedEval: skillEval }) },
      { kind: 'scar', path: 'scars/unbounded-retry.md', ...scar },
      { kind: 'gate', path: 'gates/retry-gate.md', plantedFixture: { path: 'fixtures/unbounded-retry.ts.txt' } },
      { kind: 'metric', path: 'metrics/route-check.json' },
    ] },
  });
  const goodScar = { pattern: 'while \\(true\\)', plantedFixture: { path: 'fixtures/unbounded-retry.ts.txt' } };
  const noEval = variant('no-eval', items(null, goodScar));
  assert.deepEqual(noEval.findings.map((f) => `${f.code} ${f.message}`), ['SKILL_EVAL_INVALID missing blinded-eval receipt']);
  assert.deepEqual(codes(variant('k1', items({ k: 1, passK: true, judgeVendor: 'openai', authorVendor: 'anthropic' }, goodScar))), ['SKILL_EVAL_INVALID']);
  const same = variant('same-vendor', items({ k: 2, passK: true, judgeVendor: 'Anthropic', authorVendor: 'anthropic' }, goodScar));
  assert.deepEqual(same.findings.map((f) => f.message), ['blinded-eval judge is the same vendor as the author']);
  const passEval = { k: 2, passK: true, judgeVendor: 'openai', authorVendor: 'anthropic' };
  assert.deepEqual(codes(variant('no-fixture', items(passEval, { pattern: 'x' }))), ['NO_PLANTED_FIXTURE']);
  assert.deepEqual(codes(variant('not-caught', items(passEval, { ...goodScar, pattern: 'for \\(;;\\)' }))), ['FIXTURE_NOT_CAUGHT']);
  rmSync(join(clean, 'harvest.json'));
  assert.deepEqual(codes(checkHarvestBundle(clean)), ['HARVEST_MANIFEST_MISSING']);
});

// ---- 7. the CLI binary ---------------------------------------------------------------------------------------------------------------------
test('7. CLI: node bin/siso-agent-kit.ts drives sync, diff, doctor, rollback, route-check and harvest-check with 0/1/2 exits', (t) => {
  const s = stage(t);
  const kit = (...args: string[]): { status: number; stdout: string; stderr: string } => runTs(CLI, args);
  const usage = kit();
  assert.equal(usage.status, 2);
  assert.match(usage.stderr, /usage: siso-agent-kit\.ts/);
  assert.match(usage.stderr, /\[--protect-missing\]/);
  assert.equal(kit('launch', s.clientB).status, 2);
  assert.equal(kit('sync', s.clientB, '--source', s.v1, '--kit-version', '1.0.0', '--targets', 'vim').status, 2);
  assert.equal(kit('doctor', s.clientB, '--bogus').status, 2);
  const base = ['--adapters', 'beads,git-ai,openspec'];
  const sync = kit('sync', s.clientB, '--source', s.v1, '--kit-version', '1.0.0', ...base);
  assert.equal(sync.status, 0, sync.stdout + sync.stderr);
  assert.match(sync.stdout, /^OK sync \(none\) -> 1\.0\.0$/m);
  assert.equal(kit('doctor', s.clientB, '--upstream', '1.0.0').status, 0);
  const stale = kit('doctor', s.clientB, '--upstream', '1.3.0');
  assert.equal(stale.status, 1);
  assert.match(stale.stdout, /HARD MINOR_DRIFT agent-kit\.lock/);
  const diff = kit('diff', s.clientB, '--source', s.v11, '--kit-version', '1.1.0', '--json');
  assert.equal(diff.status, 0);
  const plan: unknown = JSON.parse(diff.stdout);
  assert.ok(typeof plan === 'object' && plan !== null && 'removed' in plan);
  assert.deepEqual(plan.removed, ['.siso/wrappers/global-bd-safe.sh']);
  assert.equal(kit('sync', s.clientB, '--source', s.v11, '--kit-version', '1.1.0').status, 0);
  assert.equal(kit('doctor', s.clientB, '--upstream', '1.1.0').status, 0);
  const back = kit('rollback', s.clientB);
  assert.equal(back.status, 0, back.stdout + back.stderr);
  assert.match(back.stdout, /OK rolled back to 1\.0\.0/);
  const refused = kit('sync', s.tenant0, '--source', s.v1, '--kit-version', '1.0.0', '--visibility', 'public-mit', '--adapters', 'entire');
  assert.equal(refused.status, 1);
  assert.match(refused.stdout, /REFUSED[\s\S]*PRIVACY_VIOLATION adapter:entire/);
  const clean = makeTmp(t, 'cli-route');
  cleanRepo(clean);
  assert.equal(kit('route-check', clean, '--now-ms', String(NOW)).status, 0);
  put(clean, { 'docs/report.md': 'OWED_OUTSIDE_FENCE: tests\n' });
  assert.equal(kit('route-check', clean, '--now-ms', String(NOW)).status, 1);
  const bundle = makeTmp(t, 'cli-harvest');
  cleanBundle(bundle);
  assert.equal(kit('harvest-check', bundle, '--denylist-sha', DENY).status, 0);
  put(bundle, { 'scars/unbounded-retry.md': 'Seen at Zorblax.\n' });
  const leak = kit('harvest-check', bundle, '--denylist-sha', DENY, '--json');
  assert.equal(leak.status, 1);
  assert.match(leak.stdout, /LEAK_DENYLISTED_NAME/);
  assert.doesNotMatch(leak.stdout, /zorblax/i, 'the finding never echoes the name');
  assert.equal(kit('harvest-check', bundle, '--denylist-sha', 'NOT-HEX').status, 2);
});

// ---- 8. security hardening pushed down from cross-vendor red team --------------------------------------------------------------------------
test('8. security hardening: traversal version, symlink aliases, dir collision, rollback policy, harvest symlink/unlisted/sha, route edge cases', (t) => {
  const s = stage(t);
  // P0 #1: path-traversal kitVersion is refused before any write
  const trav = syncAgentKit(opts(s.tenant0, s.v1, '1.0.0-../../victim'));
  assert.equal(trav.applied, false);
  assert.match(trav.errors.join('\n'), /strict semver/);

  // P0 #1b: symlinked .out snapshot root is refused before any snapshot write
  const outside = makeTmp(t, 'outside-snap');
  symlinkSync(outside, join(s.tenant0, '.out'));
  const symOut = syncAgentKit(opts(s.tenant0, s.v1, '1.0.0'));
  assert.equal(symOut.applied, false);
  assert.match(symOut.errors.join('\n'), /traverses symlink/);
  rmSync(join(s.tenant0, '.out'));

  // P0 #2: intra-repo symlink pointing into client-owned slices/ is refused with 0 client writes
  const clientBefore = clientHashes(s.clientB);
  mkdirSync(join(s.clientB, '.claude/skills'), { recursive: true });
  symlinkSync(join(s.clientB, 'slices/billing'), join(s.clientB, '.claude/skills/global-route-discipline'));
  const intraSym = syncAgentKit(opts(s.clientB, s.v1, '1.0.0', { force: true }));
  assert.equal(intraSym.applied, false);
  assert.match(intraSym.errors.join('\n'), /traverses symlink|non-regular/);
  assert.deepEqual(clientHashes(s.clientB), clientBefore);
  rmSync(join(s.clientB, '.claude/skills/global-route-discipline'));

  // P1 #1: unmanaged directory sitting on a managed path is refused EVEN WITH --force (never deleted)
  const dirCollision = join(s.clientB, '.claude/hooks/global-pre-commit-route.sh');
  mkdirSync(dirCollision, { recursive: true });
  writeFileSync(join(dirCollision, 'precious.txt'), 'do not delete\n');
  const dirRefused = syncAgentKit(opts(s.clientB, s.v1, '1.0.0', { force: true }));
  assert.equal(dirRefused.applied, false);
  assert.match(dirRefused.errors.join('\n'), /non-regular collision/);
  assert.equal(read(s.clientB, '.claude/hooks/global-pre-commit-route.sh/precious.txt'), 'do not delete\n');
  rmSync(dirCollision, { recursive: true });

  // P1 #2: rollback refuses a snapshot lock that tries to re-enable a forbidden adapter
  assert.equal(syncAgentKit(opts(s.tenant0, s.v1, '1.0.0')).applied, true);
  assert.equal(syncAgentKit(opts(s.tenant0, s.v11, '1.1.0')).applied, true);
  const snapLockPath = join(s.tenant0, '.out/agent-kit-snapshots/1.0.0', LOCK_FILE);
  const snapLock = JSON.parse(readFileSync(snapLockPath, 'utf8')) as Record<string, unknown>;
  writeFileSync(snapLockPath, JSON.stringify({ ...snapLock, enabledAdapters: ['beads', 'entire'] }));
  const rbPolicy = rollbackAgentKit(s.tenant0);
  assert.equal(rbPolicy.ok, false);
  assert.match(rbPolicy.errors.join('\n'), /restored lock violates policy[\s\S]*PRIVACY_VIOLATION adapter:entire/);

  // P1 #5 & #6: harvest refuses symlinks, forbidden dirs, unlisted hitchhiker files, and mutated skillSha256
  const bSym = makeTmp(t, 'harvest-sym');
  cleanBundle(bSym);
  const secretFile = join(outside, 'secret.txt');
  writeFileSync(secretFile, `token ${['ghp', '_', 'B2c3D4e5'.repeat(5)].join('')}\n`);
  symlinkSync(secretFile, join(bSym, 'skills/linked.md'));
  assert.ok(codes(checkHarvestBundle(bSym)).includes('HARVEST_SYMLINK'));

  const bUnlisted = makeTmp(t, 'harvest-unlisted');
  cleanBundle(bUnlisted);
  put(bUnlisted, { 'extras/sneaky.txt': 'undeclared payload\n', '.git/HEAD': 'ref: refs/heads/main\n' });
  const rUnlisted = codes(checkHarvestBundle(bUnlisted));
  assert.ok(rUnlisted.includes('HARVEST_UNLISTED_FILE'), rUnlisted.join(','));
  assert.ok(rUnlisted.includes('HARVEST_FORBIDDEN_DIR'), rUnlisted.join(','));

  const bSha = makeTmp(t, 'harvest-sha');
  cleanBundle(bSha);
  put(bSha, {
    'harvest.json': {
      schema: 'siso.harvest-bundle/1',
      items: [{
        kind: 'skill', path: 'skills/retry-discipline/SKILL.md',
        blindedEval: { k: 3, passK: true, judgeVendor: 'openai', authorVendor: 'anthropic', skillSha256: '0'.repeat(64) },
      }],
    },
  });
  assert.ok(codes(checkHarvestBundle(bSha)).includes('SKILL_EVAL_INVALID'));

  // P1 #6 & P2 #1: route-check catches omitted eval vendors, empty openspec dir, dup bead id, compound bead ref, .git/refs/heads/entire
  const rc = makeTmp(t, 'route-edge');
  cleanRepo(rc);
  mkdirSync(join(rc, 'openspec/changes/empty-change'), { recursive: true });
  put(rc, {
    'global/skills/no-vendors/SKILL.md': '# no vendors\n',
    'global/skills/no-vendors/skill.json': { blindedEval: { k: 3, passRate: 1 } },
    'global/skills/self-gate/SKILL.md': '# self gate\n',
    'global/skills/self-gate/skill.json': { machineGate: 'SKILL.md' },
    'src/compound.ts': '// see bead:bd-a1b2-extra\n',
    '.git/refs/heads/entire': '0'.repeat(40) + '\n',
  });
  writeFileSync(join(rc, '.beads/issues.jsonl'), '{"id":"bd-a1b2"}\n{"id":"bd-a1b2"}\n');
  const rcRep = runRouteCheck(rc, { nowMs: NOW });
  assert.equal(rcRep.ok, false);
  const rcCodes = codes(rcRep);
  for (const want of ['SPEC_CHANGE_NO_PROPOSAL', 'UNEVALED_GLOBAL_SKILL', 'BEAD_LEDGER_INVALID', 'DANGLING_BEAD_REF', 'RAW_TRANSCRIPT_IN_TREE']) {
    assert.ok(rcCodes.includes(want), `expected ${want} in ${rcCodes.join(',')}`);
  }
  assert.ok(rcRep.findings.some((f) => f.subject === 'global/skills/self-gate/SKILL.md' && f.code === 'UNEVALED_GLOBAL_SKILL'));

  // Tautology scar pattern (".*"), formatted international phone, and empty gate fixture all fail closed
  const bTaut = makeTmp(t, 'harvest-taut');
  cleanBundle(bTaut);
  const fmtPhone = ['+84', '912', '345', '678'].join(' ');
  put(bTaut, {
    'scars/unbounded-retry.md': `formatted ${fmtPhone}\n`,
    'fixtures/empty.txt': '   \n',
    'harvest.json': {
      schema: 'siso.harvest-bundle/1',
      items: [
        { kind: 'skill', path: 'skills/retry-discipline/SKILL.md', blindedEval: { k: 3, passK: true, judgeVendor: 'openai', authorVendor: 'anthropic' } },
        { kind: 'scar', path: 'scars/unbounded-retry.md', pattern: '.*', plantedFixture: { path: 'fixtures/unbounded-retry.ts.txt' } },
        { kind: 'gate', path: 'gates/retry-gate.md', plantedFixture: { path: 'fixtures/empty.txt' } },
        { kind: 'metric', path: 'metrics/route-check.json' },
      ],
    },
  });
  const tCodes = codes(checkHarvestBundle(bTaut));
  for (const want of ['TAUTOLOGY_PATTERN', 'PII_PHONE', 'NO_PLANTED_FIXTURE']) {
    assert.ok(tCodes.includes(want), `expected ${want} in ${tCodes.join(',')}`);
  }
});

// ---- 9. dogfood: the real siso-ecosystem skills, synced into a fresh consumer ---------------------------------------------------------------
test('9. dogfood: syncing the REAL skills/ into a fresh consumer passes doctor and route-check; one tampered byte fails both closed', (t) => {
  const consumer = makeTmp(t, 'dogfood-consumer');
  put(consumer, { 'README.md': '# consumer\n' });
  const BEDROCK_ONLY = ['siso-bedrock-owner', 'siso-benchmark-promoter', 'siso-gold-miner', 'siso-research-scout'];
  const real = readdirSync(join(KIT_ROOT, 'skills')).toSorted().filter((n) => !BEDROCK_ONLY.includes(n));
  assert.ok(real.length >= 14, `real fleet has ${real.length} skills`);
  const synced = syncAgentKit(opts(consumer, KIT_ROOT, '2.3.0'));
  assert.equal(synced.ok && synced.applied, true, JSON.stringify(synced.errors));
  for (const n of BEDROCK_ONLY) {
    for (const h of ['.claude', '.codex', '.agents']) assert.equal(existsSync(join(consumer, h, 'skills', `global-${n}`)), false, `${h} ${n} stays upstream`);
  }
  const installed = real.flatMap((n) => ['.claude', '.codex', '.agents'].map((h) => `${h}/skills/global-${n}/SKILL.md`));
  for (const p of installed) {
    assert.equal(read(consumer, p), read(KIT_ROOT, `skills/${p.split('/')[2]?.slice('global-'.length) ?? ''}/SKILL.md`), p);
    assert.equal(existsSync(join(consumer, p.replace(/SKILL\.md$/, 'skill.json'))), true, `${p} ships its skill.json`);
  }
  assert.equal(existsSync(join(consumer, 'evals/verify-skills.ts')), false, 'the gate lives upstream, not in the consumer');

  const doctor = doctorAgentKit(consumer, '2.3.0');
  assert.equal(doctor.ok, true, JSON.stringify(doctor.findings));
  assert.equal(doctor.findings.length, 0);
  const route = runRouteCheck(consumer, { nowMs: NOW });
  assert.equal(route.ok, true, JSON.stringify(route.findings));
  assert.equal(route.findings.length, 0);

  // One byte appended to one installed SKILL.md: doctor sees the tamper, route-check refuses that skill and only it.
  const victim = '.claude/skills/global-siso-audit-to-bedrock/SKILL.md';
  const pristine = readFileSync(join(consumer, victim));
  appendFileSync(join(consumer, victim), 'x');
  const tDoctor = doctorAgentKit(consumer, '2.3.0');
  assert.equal(tDoctor.ok, false);
  assert.deepEqual(tDoctor.findings.map((f) => [f.code, f.subject]), [['MANAGED_TAMPERED', victim]]);
  const tRoute = runRouteCheck(consumer, { nowMs: NOW });
  assert.equal(tRoute.ok, false);
  assert.deepEqual(tRoute.findings.map((f) => [f.code, f.subject]), [['UNEVALED_GLOBAL_SKILL', victim]]);
  writeFileSync(join(consumer, victim), pristine);
  assert.equal(runRouteCheck(consumer, { nowMs: NOW }).ok, true, 'restored bytes pass again');

  // Re-pinning skill.json to the tampered bytes does not help: the lock still pins the original SKILL.md.
  const manifestRel = victim.replace(/SKILL\.md$/, 'skill.json');
  const manifestPristine = read(consumer, manifestRel);
  appendFileSync(join(consumer, victim), 'x');
  const repinned = { ...(JSON.parse(manifestPristine) as Record<string, unknown>), skillSha256: sha256(readFileSync(join(consumer, victim))) };
  writeFileSync(join(consumer, manifestRel), JSON.stringify(repinned));
  assert.deepEqual(codes(runRouteCheck(consumer, { nowMs: NOW })), ['UNEVALED_GLOBAL_SKILL']);
  writeFileSync(join(consumer, victim), pristine);
  writeFileSync(join(consumer, manifestRel), manifestPristine);

  // A forged lock (pins edited, ref left stale) and a missing lock both fail every installed skill closed.
  const lockText = read(consumer, LOCK_FILE);
  const lock = JSON.parse(lockText) as { files: Record<string, string> };
  lock.files[victim] = sha256(Buffer.concat([pristine, Buffer.from('x')]));
  writeFileSync(join(consumer, LOCK_FILE), JSON.stringify(lock));
  const forged = runRouteCheck(consumer, { nowMs: NOW });
  assert.deepEqual(codes(forged), ['UNEVALED_GLOBAL_SKILL']);
  assert.equal(forged.findings.length, installed.length, 'a forged lock vouches for nothing');
  rmSync(join(consumer, LOCK_FILE));
  assert.equal(runRouteCheck(consumer, { nowMs: NOW }).findings.length, installed.length, 'no lock, no kit proof');
  writeFileSync(join(consumer, LOCK_FILE), lockText);
  assert.equal(runRouteCheck(consumer, { nowMs: NOW }).ok, true, 'the real lock restored passes again');
});

// ---- 10. capability pack: the UI hub ships through the global tier (packages/agent-kit/PACKS.md) ------------------------------------------------
test('10. ui pack: skills/ui-hub lands as global-ui-hub with its catalogue, works offline in the consumer, ships nothing private, rolls back', (t) => {
  const consumer = makeTmp(t, 'ui-pack-consumer');
  put(consumer, { 'README.md': '# consumer\n', '.claude/skills/ui-hub/SKILL.md': "# the client's own ui-hub\n" });
  const synced = syncAgentKit(opts(consumer, KIT_ROOT, '2.3.0'));
  assert.equal(synced.ok && synced.applied, true, JSON.stringify(synced.errors));
  for (const h of ['.claude', '.codex', '.agents']) {
    for (const f of ['SKILL.md', 'skill.json', 'catalogue.json', 'find.py']) assert.ok(synced.added.includes(`${h}/skills/global-ui-hub/${f}`), `${h} ${f}`);
  }
  assert.equal(read(consumer, '.claude/skills/ui-hub/SKILL.md'), "# the client's own ui-hub\n", 'an unprefixed client skill of the same name is untouched');
  assert.ok(synced.preservedClientFiles.includes('.claude/skills/ui-hub/SKILL.md'));

  const dir = join(consumer, '.claude/skills/global-ui-hub');
  const cat = JSON.parse(read(dir, 'catalogue.json')) as {
    schema: string; rules: string[]; decided: Record<string, unknown>[]; bank: Record<string, unknown>[];
  };
  assert.equal(cat.schema, 'siso.ui-pack-catalogue/1');
  assert.ok(cat.rules.length >= 10 && cat.decided.length >= 10 && cat.bank.length >= 100, 'rules, decided picks and the bank all ship');
  // An allowlist, not a denylist: no free-text field beyond the decided pick's one-line why (build.py filters it with the hub's
  // private-name pattern; CI's oss-check deny list scans the shipped bytes).
  const DECIDED_KEYS = new Set(['category', 'pick', 'install', 'also', 'why']), BANK_KEYS = new Set(['id', 'n', 'type', 'form', 'signal', 'url', 'install']);
  for (const row of cat.decided) assert.deepEqual(Object.keys(row).filter((k) => !DECIDED_KEYS.has(k)), [], JSON.stringify(row));
  for (const row of cat.bank) assert.deepEqual(Object.keys(row).filter((k) => !BANK_KEYS.has(k)), [], JSON.stringify(row));
  for (const row of [...cat.decided, ...cat.bank]) assert.equal(typeof row['install'], 'string', 'every row carries an install line');
  const py = (args: string[]) => spawnSync('python3', ['-I', ...args], { cwd: consumer, encoding: 'utf8' });
  const decided = py(['.claude/skills/global-ui-hub/find.py', '--decided']);
  assert.equal(decided.status, 0, decided.stderr);
  assert.equal(decided.stdout.trim().split('\n').length, cat.decided.length);
  const charts = py(['.agents/skills/global-ui-hub/find.py', '--type', 'chart', '--json']);
  assert.equal(charts.status, 0, charts.stderr);
  assert.ok((JSON.parse(charts.stdout) as { type: string }[]).every((r) => r.type.startsWith('chart')));
  assert.equal(doctorAgentKit(consumer, '2.3.0').ok, true);
  assert.equal(runRouteCheck(consumer, { nowMs: NOW }).ok, true);

  // A pack is not a second --source: synced alone, it would own the whole global namespace and remove every other kit skill.
  const packOnly = makeTmp(t, 'ui-pack-source');
  mkdirSync(join(packOnly, 'skills'), { recursive: true });
  for (const f of listFiles(join(KIT_ROOT, 'skills/ui-hub'))) put(packOnly, { [`skills/ui-hub/${f}`]: read(join(KIT_ROOT, 'skills/ui-hub'), f) });
  const plan = diffAgentKit(opts(consumer, packOnly, '2.4.0'));
  assert.ok(plan.removed.some((p) => p.includes('/global-siso-')), 'one source owns the namespace: packs live in the kit source');
  assert.equal(rollbackAgentKit(consumer).ok, true);
  assert.equal(existsSync(dir), false, 'rollback to the pre-kit state removes the pack');
  assert.equal(read(consumer, '.claude/skills/ui-hub/SKILL.md'), "# the client's own ui-hub\n");

  // An agent home gets the same pack from its spawn spec: the skill id, with the kit's skills/ as a root.
  const world = makeTmp(t, 'ui-pack-spawn');
  put(world, { 'tpl/desk/AGENTS.md.tmpl': '# {{id}}\n' });
  const home = join(world, 'homes/ui-desk');
  const born = spawnAgent({ schema: SPAWN_SCHEMA, id: 'ui-desk', kind: 'desk', home, vars: {}, skills: ['ui-hub'], skillRoots: [join(KIT_ROOT, 'skills')] },
    { templates: join(world, 'tpl'), at: '2026-12-13T00:00:00Z' });
  assert.deepEqual(born.errors, []);
  const fromHome = spawnSync('python3', ['-I', '.claude/skills/ui-hub/find.py', '--rules'], { cwd: home, encoding: 'utf8' });
  assert.equal(fromHome.status, 0, fromHome.stderr);
  assert.equal(fromHome.stdout.trim().split('\n').length, cat.rules.length);
});

test("guardrail codes: ADAPTERS flags & exact validation codes, flywheel codes, CLI force=false & visibility forwarding", (t) => {
  assert.equal(ADAPTERS.find((a) => a.id === "entire")?.privateRepoOnly, true);
  assert.equal(ADAPTERS.find((a) => a.id === "claude-mem")?.privateLocalOnly, true);
  const badSpec: AdapterSpec = {
    id: "beads", upstream: "not-slash", license: "MIT", cli: "BAD CLI", probeArgs: ["--version"],
    artifacts: ["/abs/path"], policy: "adopted", privateRepoOnly: false, privateLocalOnly: false, purpose: "x",
  };
  const dCodes = new Set(validateAdapterDeclarations([badSpec]).findings.map((f) => f.code));
  assert.ok(dCodes.has("ADAPTER_BAD_UPSTREAM"));
  assert.ok(dCodes.has("ADAPTER_BAD_CLI"));
  assert.ok(dCodes.has("ADAPTER_ABSOLUTE_ARTIFACT"));
  const dup = validateAdapterPolicy("private", ["beads", "beads"]);
  assert.ok(dup.findings.some((f) => f.code === "ADAPTER_DUPLICATE"));
  const pubOnly: AdapterSpec = { ...badSpec, id: "beads", upstream: "a/b", cli: "priv", artifacts: [".priv"], privateRepoOnly: true };
  assert.equal(validateAdapterPolicy("public-mit", ["beads"], [pubOnly]).ok, false);
  assert.equal(validateAdapterPolicy("private", ["beads"], [pubOnly]).ok, true);
  const notDir = join(makeTmp(t, "fh-notdir"), "file.txt");
  writeFileSync(notDir, "hi");
  assert.deepEqual(checkHarvestBundle(notDir).findings.map((f) => f.code), ["HARVEST_NOT_A_DIR"]);
  const binDir = makeTmp(t, "fh-bin");
  writeFileSync(join(binDir, "bin.dat"), Buffer.from([0, 1, 2]));
  assert.ok(checkHarvestBundle(binDir).findings.some((f) => f.code === "HARVEST_BINARY"));
  const badMan = makeTmp(t, "fh-man");
  writeFileSync(join(badMan, "harvest.json"), JSON.stringify({ schema: "wrong", items: [] }));
  assert.ok(checkHarvestBundle(badMan).findings.some((f) => f.code === "HARVEST_MANIFEST_INVALID"));
  const badPat = makeTmp(t, "fh-pat");
  writeFileSync(join(badPat, "r.md"), "rule"); writeFileSync(join(badPat, "fx.ts"), "bad();\n");
  const badItem = { id: "1", kind: "rule", path: "r.md", plantedFixture: { path: "fx.ts" }, pattern: "[unclosed" };
  const badPatDoc = { schema: "siso.harvest-bundle/1", items: [badItem] };
  writeFileSync(join(badPat, "harvest.json"), JSON.stringify(badPatDoc));
  assert.ok(checkHarvestBundle(badPat).findings.some((f) => f.code === "BAD_PATTERN"));
  const src = makeTmp(t, "cli-sync-src");
  const dst = makeTmp(t, "cli-sync-dst");
  globalKit(src, "1.0.0");
  assert.equal(runTs(CLI, ["sync", dst, "--source", src, "--kit-version", "1.0.0"]).status, 0);
  const lock1 = JSON.parse(readFileSync(join(dst, LOCK_FILE), "utf8")) as { files: Record<string, string> };
  const firstManaged = Object.keys(lock1.files)[0] ?? "";
  appendFileSync(join(dst, firstManaged), "\nhand-edited\n");
  const noForce = runTs(CLI, ["sync", dst, "--source", src, "--kit-version", "1.0.0"]);
  assert.equal(noForce.status, 1, "CLI sync must default force=false and refuse overwrite");
  assert.match(noForce.stdout, /localConflict: 1/);
  const pubArgs = ["sync", makeTmp(t, "cli-sync-pub"), "--source", src, "--kit-version", "1.0.0", "--visibility", "public-mit", "--adapters", "entire"];
  const pubRefuse = runTs(CLI, pubArgs);
  assert.equal(pubRefuse.status, 1);
});

test('runRouteCheck fails closed when .siso/claims.json has a fabricated claim', (t) => {
  const dir = makeTmp(t, 'ak-guard');
  mkdirSync(join(dir, '.siso'), { recursive: true });
  writeFileSync(join(dir, '.siso/claims.json'), JSON.stringify({ claims: [{ kind: 'file', path: 'ghost.ts' }] }));
  assert.ok(runRouteCheck(dir, { nowMs: Date.now() }).findings.some((f) => f.code === 'GUARD_CLAIMS_FAILED'));
});

test('a skill marked "audience": "bedrock" never lands in a client, and marking an installed one removes it on the next sync', (t) => {
  const s = stage(t);
  assert.equal(syncAgentKit(opts(s.clientB, s.v1, '1.0.0')).applied, true);
  assert.equal(existsSync(join(s.clientB, '.claude/skills/global-eval-first/SKILL.md')), true);
  put(s.v11, { 'skills/eval-first/skill.json': { machineGate: 'gate.sh', audience: 'bedrock' } });
  const r = syncAgentKit(opts(s.clientB, s.v11, '1.1.0'));
  assert.equal(r.ok && r.applied, true, JSON.stringify(r.errors));
  for (const h of ['.claude', '.codex', '.agents']) assert.equal(existsSync(join(s.clientB, h, 'skills/global-eval-first')), false, h);
  assert.equal(existsSync(join(s.clientB, '.claude/skills/global-route-discipline/SKILL.md')), true, 'client-facing skills still sync');
  assert.equal(doctorAgentKit(s.clientB, '1.1.0').ok, true);
});
