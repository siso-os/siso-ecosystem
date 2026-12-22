// owner-store on a real disk: two owners side by side, every slot round-tripped, and each planted attack (path traversal,
// symlinked owner or slot, a cross-owner copy, a token, password or email, a malformed item, a crash's leftover temp file)
// refused fail-closed with the other owner's bytes untouched. Secret-shaped values are assembled at runtime.
import assert from 'node:assert/strict';
import { copyFileSync, chmodSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { makeTmp, runTs } from '../../test-support/support.ts';
import type { GateReport } from '../rewrite-gates/index.ts';
import { auditStore, getSlot, initOwner, OWNER_STORE_SCHEMA, putSlot, SLOT_FIELDS, SLOTS } from './owner-store.ts';
import type { Slot } from './owner-store.ts';

const CLI = 'bin/siso-agent-kit.ts';
const SAMPLE: Readonly<Record<Slot, readonly Record<string, string>[]>> = {
  plan: [{ step: 'ship the store', status: 'doing' }],
  corrections: [{ wrong: 'retry forever', right: 'retry three times, then page' }],
  'failure-tree': [{ node: 'deploy-red', parent: 'root', cause: 'stale lock' }, { node: 'stale-lock', parent: 'deploy-red', cause: 'no ttl' }],
  'active-lanes': [{ lane: 'lane-m', status: 'green' }],
  decisions: [{ decision: 'one store per owner', why: 'no cross-tenant reads' }],
  'familiar-runs': [{ runId: 'run-1', objectiveId: 'fix-1', prUrl: 'https://github.com/org/repo/pull/1', outcome: 'merged' }],
  tithe: [{ cycleId: 'c-1', kind: 'work', tokens: '50000', selfPr: 'false' }],
  scars: [{ scarId: 'scar-1', kind: 'guard', evidenceRef: 'exit:1', status: 'open' }],
  vaccines: [{ id: 'no-no-verify', invariant: 'block git commit --no-verify', status: 'active' }],
};
const TOKEN = ['ghp', '_', 'a1B2c3D4'.repeat(5)].join('');
const EMAIL = ['someone', 'example.invalid'].join('@');
const codes = (r: GateReport): string[] => r.findings.map((f) => f.code).toSorted();

function store(t: TestContext): string {
  const root = makeTmp(t, 'owner-store');
  for (const o of ['owner-a', 'owner-b']) assert.deepEqual(initOwner(root, o), [...SLOTS]);
  return root;
}

test('init makes a 0700 owner dir with five empty 0600 slot documents; every slot round-trips', (t) => {
  const root = store(t);
  assert.deepEqual(readdirSync(join(root, 'owner-a')).toSorted(), SLOTS.map((s) => `${s}.json`).toSorted());
  assert.equal(statSync(join(root, 'owner-a')).mode & 0o777, 0o700);
  assert.equal(statSync(join(root, 'owner-a', 'plan.json')).mode & 0o777, 0o600);
  assert.deepEqual(initOwner(root, 'owner-a'), [], 'init never overwrites');
  for (const slot of SLOTS) {
    assert.deepEqual(putSlot(root, 'owner-a', slot, SAMPLE[slot]), [], slot);
    const r = getSlot(root, 'owner-a', slot);
    assert.ok('doc' in r, slot);
    assert.deepEqual(r.doc, { schema: OWNER_STORE_SCHEMA, owner: 'owner-a', slot, items: SAMPLE[slot] });
    assert.deepEqual(Object.keys(r.doc.items[0] ?? {}).toSorted(), [...SLOT_FIELDS[slot]].toSorted());
  }
  const b = getSlot(root, 'owner-b', 'plan');
  assert.ok('doc' in b && b.doc.items.length === 0, 'owner-b is untouched by owner-a writes');
  assert.equal(auditStore(root).ok, true);
});

test('audit distinguishes an empty root from a complete owner with empty documents', (t) => {
  const root = makeTmp(t, 'store-without-owners');
  const empty = auditStore(root);
  assert.deepEqual(codes(empty), ['OWNER_MISSING']);
  assert.equal(empty.stats['owners'], 0);
  initOwner(root, 'active');
  assert.equal(auditStore(root).ok, true);
});

test('a requested owner that is absent reports its id without a filesystem error', (t) => {
  const root = store(t);
  const missing = auditStore(root, 'unknown');
  assert.deepEqual(missing.findings.map((f) => [f.code, f.subject]), [['OWNER_MISSING', 'unknown']]);
  assert.equal(auditStore(root).ok, true);
});

test('audit rejects a missing lane document and leaves the other owner untouched', (t) => {
  const root = store(t);
  const owner = 'owner-a', path = 'owner-a/active-lanes.json';
  rmSync(join(root, path));
  for (const r of [auditStore(root), auditStore(root, owner)]) {
    assert.equal(r.ok, false);
    assert.deepEqual(r.findings.map((f) => [f.code, f.subject]), [['SLOT_INVALID', path]]);
  }
  assert.equal(auditStore(root, 'owner-b').ok, true);
  assert.ok('errors' in getSlot(root, owner, 'active-lanes'));
});

test('planted path traversal and non-slug owner ids are refused before any disk access', (t) => {
  const root = store(t);
  for (const bad of ['../owner-b', 'owner-a/../owner-b', '..', '.', 'Owner-A', 'owner_a', '', '/etc', 'a'.repeat(65)]) {
    assert.throws(() => getSlot(root, bad, 'plan'), /is not a plain id/, JSON.stringify(bad));
    assert.throws(() => putSlot(root, bad, 'plan', []), /is not a plain id/);
  }
});

test('a cross-owner copy is refused on read and flagged by audit; owner-b bytes never change', (t) => {
  const root = store(t);
  assert.deepEqual(putSlot(root, 'owner-b', 'decisions', SAMPLE.decisions), []);
  const bBytes = readFileSync(join(root, 'owner-b', 'decisions.json'));
  copyFileSync(join(root, 'owner-b', 'decisions.json'), join(root, 'owner-a', 'decisions.json'));
  const r = getSlot(root, 'owner-a', 'decisions');
  assert.ok('errors' in r && r.errors.some((e) => e.includes('cross-owner read refused')));
  assert.deepEqual(auditStore(root, 'owner-a').findings.map((f) => `${f.code} ${f.subject}`), ['SLOT_INVALID owner-a/decisions.json']);
  assert.deepEqual(readFileSync(join(root, 'owner-b', 'decisions.json')), bBytes);
});

test('a symlinked slot file or owner dir is refused, never followed; the target owner is untouched', (t) => {
  const root = store(t);
  assert.deepEqual(putSlot(root, 'owner-b', 'plan', SAMPLE.plan), []);
  const bBytes = readFileSync(join(root, 'owner-b', 'plan.json'));
  rmSync(join(root, 'owner-a', 'plan.json'));
  symlinkSync(join(root, 'owner-b', 'plan.json'), join(root, 'owner-a', 'plan.json'));
  assert.throws(() => getSlot(root, 'owner-a', 'plan'), /symlink/);
  assert.throws(() => putSlot(root, 'owner-a', 'plan', [{ step: 'overwrite b', status: 'x' }]), /symlink/);
  assert.deepEqual(readFileSync(join(root, 'owner-b', 'plan.json')), bBytes);
  assert.deepEqual(auditStore(root).findings.map((f) => `${f.code} ${f.subject}`), ['OWNER_REFUSED owner-a']);
  symlinkSync(join(root, 'owner-b'), join(root, 'owner-c'));
  assert.throws(() => getSlot(root, 'owner-c', 'plan'), /symlink/);
  assert.throws(() => initOwner(root, 'owner-c'), /symlink/);
  assert.deepEqual(codes(auditStore(root)), ['OWNER_REFUSED', 'OWNER_REFUSED']);
});

test('planted secrets are refused and never written: a token, a password, a bearer header, an email', (t) => {
  const root = store(t);
  assert.deepEqual(putSlot(root, 'owner-a', 'corrections', SAMPLE.corrections), []);
  const was = readFileSync(join(root, 'owner-a', 'corrections.json'));
  const leaks = [`use ${TOKEN} for the push`, ['password:', 'hunter22'].join(' '), ['token', 'abc123'].join('='), `Authorization: Bearer ${'x'.repeat(24)}`,
    `mail ${EMAIL}`];
  for (const leak of leaks) {
    const problems = putSlot(root, 'owner-a', 'corrections', [{ wrong: 'kept a note', right: leak }]);
    assert.deepEqual(problems, ['items[0].right looks like a credential or email (withheld)'], leak.slice(0, 12));
    assert.ok(!problems.join().includes(leak), 'the value is never echoed');
  }
  assert.deepEqual(readFileSync(join(root, 'owner-a', 'corrections.json')), was);
});

test('schema: wrong, missing or extra fields, empty values, too many items and a dangling failure-tree parent fail closed', (t) => {
  const root = store(t);
  const refused: [Slot, unknown][] = [
    ['plan', [{ step: 'x' }]], ['plan', [{ step: 'x', status: 'y', extra: 'z' }]], ['plan', [{ step: '', status: 'y' }]],
    ['plan', [{ step: 'x', status: 7 }]], ['plan', 'not a list'], ['plan', Array.from({ length: 501 }, () => ({ step: 'x', status: 'y' }))],
    ['failure-tree', [{ node: 'a', parent: 'nowhere', cause: 'c' }]], ['decisions', [{ decision: 'x'.repeat(2001), why: 'y' }]],
  ];
  for (const [slot, items] of refused) assert.notDeepEqual(putSlot(root, 'owner-a', slot, items), [], JSON.stringify(items).slice(0, 60));
  assert.deepEqual(putSlot(root, 'owner-z', 'plan', []), ['owner "owner-z" has no store: run store init']);
  writeFileSync(join(root, 'owner-a', 'plan.json'), '{"schema":"siso.owner-store/1","owner":"owner-a","slot":"plan","items":[],"x":1}');
  const r = getSlot(root, 'owner-a', 'plan');
  assert.ok('errors' in r && r.errors.includes('unknown key "x"'));
});

test('atomic writes: a crash leftover never replaces the document, audit names it; a failed write keeps the old bytes', (t) => {
  const root = store(t);
  assert.deepEqual(putSlot(root, 'owner-a', 'plan', SAMPLE.plan), []);
  assert.deepEqual(readdirSync(join(root, 'owner-a')).filter((f) => !f.endsWith('.json')), [], 'no temp file survives a write');
  const was = readFileSync(join(root, 'owner-a', 'plan.json'));
  writeFileSync(join(root, 'owner-a', '.agent-kit-tmp-deadbeefdeadbeef'), '{"schema":"siso.owner-store/1","owner":"own');
  const r = getSlot(root, 'owner-a', 'plan');
  assert.ok('doc' in r && r.doc.items.length === 1, 'the old document is whole');
  assert.deepEqual(auditStore(root, 'owner-a').findings.map((f) => f.message), ['STRAY_FILE: not a slot document']);
  if (process.getuid?.() !== 0) { // root ignores directory permissions
    chmodSync(join(root, 'owner-a'), 0o500);
    try {
      assert.throws(() => putSlot(root, 'owner-a', 'plan', [{ step: 'new', status: 'new' }]), /EACCES/);
    } finally { chmodSync(join(root, 'owner-a'), 0o700); }
    assert.deepEqual(readFileSync(join(root, 'owner-a', 'plan.json')), was);
  }
});

test('CLI: store init, put (file or --stdin), get, list and audit with the 0/1/2 exit contract', (t) => {
  const root = makeTmp(t, 'owner-store-cli');
  const cli = (...args: string[]): ReturnType<typeof runTs> => runTs(CLI, ['store', ...args, '--root', root]);
  assert.equal(cli('init', '--owner', 'subagent-x').status, 0);
  const items = join(root, 'plan-items.json');
  writeFileSync(items, JSON.stringify(SAMPLE.plan));
  assert.equal(cli('put', '--owner', 'subagent-x', '--slot', 'plan', '--file', items).status, 0);
  const got = cli('get', '--owner', 'subagent-x', '--slot', 'plan');
  assert.equal(got.status, 0, got.stderr);
  assert.deepEqual((JSON.parse(got.stdout) as { items: unknown }).items, SAMPLE.plan);
  const stdinPut = (slot: string, body: unknown): ReturnType<typeof runTs> =>
    runTs(CLI, ['store', 'put', '--root', root, '--owner', 'subagent-x', '--slot', slot, '--stdin'], { input: JSON.stringify(body) });
  const viaStdin = stdinPut('decisions', SAMPLE.decisions);
  assert.equal(viaStdin.status, 0, viaStdin.stdout);
  assert.match(cli('list', '--owner', 'subagent-x').stdout, /plan\t1 item\(s\)\n[\s\S]*decisions\t1 item\(s\)/);
  const leak = stdinPut('plan', [{ step: TOKEN, status: 'x' }]);
  assert.equal(leak.status, 1);
  assert.ok(!leak.stdout.includes(TOKEN), 'a refused secret is never printed');
  assert.equal(cli('get', '--owner', '../subagent-x', '--slot', 'plan').status, 1);
  assert.equal(cli('get', '--owner', 'subagent-x', '--slot', 'passwords').status, 2);
  assert.equal(cli('frobnicate', '--owner', 'subagent-x', '--slot', 'plan').status, 2);
  const audit = cli('audit', '--json');
  assert.equal(audit.status, 1, 'the stray plan-items.json at the root is not an owner');
  assert.deepEqual((JSON.parse(audit.stdout) as GateReport).findings.map((f) => `${f.code} ${f.subject}`), ['OWNER_REFUSED plan-items.json']);
  assert.equal(cli('audit', '--owner', 'subagent-x').status, 0);
});

test("boundary and CLI guardrails: 500 items ok vs 501 refused, missing/symlink root refused, corrupt slot CLI verdict", (t) => {
  const root = makeTmp(t, "owner-store-bounds");
  initOwner(root, "bounds-owner");
  const exact500 = Array.from({ length: 500 }, (_, i) => ({ step: `s-${i}`, status: "ok" }));
  assert.deepEqual(putSlot(root, "bounds-owner", "plan", exact500), []);
  assert.ok(putSlot(root, "bounds-owner", "plan", [...exact500, { step: "s-200", status: "ok" }]).length > 0);
  assert.throws(() => getSlot(join(root, "missing-dir"), "bounds-owner", "plan"), /missing or a symlink/);
  const linkRoot = join(makeTmp(t, "owner-store-link"), "lnk");
  symlinkSync(root, linkRoot);
  assert.throws(() => getSlot(linkRoot, "bounds-owner", "plan"), /missing or a symlink/);
  const file = join(root, 'bounds-owner', 'plan.json');
  for (const invalid of [join(root, 'absent'), linkRoot, file, join(file, 'child')]) {
    assert.deepEqual(codes(auditStore(invalid)), ['STORE_ROOT_INVALID']);
    assert.deepEqual(codes(auditStore(invalid, 'bounds-owner')), ['STORE_ROOT_INVALID']);
  }
  const noRoot = runTs(CLI, ["store", "list", "--owner", "bounds-owner"]);
  assert.equal(noRoot.status, 2);
  assert.match(noRoot.stderr, /--root/);
  const noOwner = runTs(CLI, ["store", "list", "--root", root]);
  assert.equal(noOwner.status, 2);
  assert.match(noOwner.stderr, /--owner/);
  writeFileSync(join(root, "bounds-owner", "decisions.json"), "not-json");
  const badGet = runTs(CLI, ["store", "get", "--root", root, "--owner", "bounds-owner", "--slot", "decisions"]);
  assert.equal(badGet.status, 1);
  assert.match(badGet.stdout, /store get bounds-owner\/decisions/);
  const badList = runTs(CLI, ["store", "list", "--root", root, "--owner", "bounds-owner"]);
  assert.equal(badList.status, 1);
  assert.match(badList.stdout, /store list bounds-owner/);
});
