import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after as afterAll, test, type TestContext } from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { KIT_ROOT, makeTmp, put } from '../test-support/support.ts';
import { everyStop } from '../packages/dst/index.ts';
import { fastCloneSync } from '../packages/truth/index.ts';
import { BACKUP_DIR, BASELINE, applySync, checkRatchet, main, planSync, ratchet, readBaseline, shrunk, takeBackup, unifiedDiff, type Hit } from '../bin/siso-kit-sync-safe.ts';

const SCRIPT = join(KIT_ROOT, 'bin/siso-kit-sync-safe.ts');
const sha = (s: string | Buffer): string => createHash('sha256').update(s).digest('hex');
/** Default Array sort order (by the joined text), written out: the type-aware lint wants every sort to name its compare. */
const byText = (x: readonly string[], y: readonly string[]): number => { const a = x.join(','), b = y.join(','); return a < b ? -1 : a > b ? 1 : 0; };

// ---- a fake kit that speaks the real contract: `<kit>/bin/siso-kit.ts sync <dir>` rewrites kit-owned files + kit.lock ----------------
const FAKE_KIT = `import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
const [, , cmd, dir] = process.argv;
if (cmd !== 'sync' || !dir) process.exit(2);
const payload = JSON.parse(readFileSync(join(import.meta.dirname, '..', 'payload.json'), 'utf8'));
const sha = (s) => createHash('sha256').update(s).digest('hex');
for (const [p, body] of Object.entries(payload.files)) { mkdirSync(dirname(join(dir, p)), { recursive: true }); writeFileSync(join(dir, p), body); if (payload.modes?.[p]) chmodSync(join(dir, p), payload.modes[p]); }
for (const p of payload.deleted ?? []) rmSync(join(dir, p), { force: true });
for (const p of payload.extraWrites ?? []) writeFileSync(join(dir, p), 'the kit wrote this\\n');
if (payload.exit) { console.error('kit blew up half way'); process.exit(payload.exit); }
const files = Object.fromEntries(Object.entries(payload.files).map(([p, b]) => [p, sha(b)]).sort());
writeFileSync(join(dir, 'kit.lock'), JSON.stringify({ schema: 'siso.kit-lock/1', kit: 'fake', version: payload.version, files }, null, 2) + '\\n');
`;

const RULE_CONSOLE = { id: 'no-console', pattern: 'console\\.log\\(', include: ['**/*.ts'], message: 'no console.log' };
const RULE_ANY = { id: 'no-any-cast', pattern: '\\bas any\\b', include: ['src/**/*.ts'], message: 'no `as any` casts' };
type Payload = { version: string; files: Record<string, string>; modes?: Record<string, number>; deleted?: string[]; extraWrites?: string[]; exit?: number };

const V1: Payload = {
  version: '1.0.0',
  files: { 'AGENTS.md': '# client\nkit v1\nkeep this line\n', 'gates.config.json': '{ "exclude": [] }\n', '.agents/hooks/a.sh': '#!/bin/sh\necho a\n', 'kit.rules.json': `${JSON.stringify({ rules: [RULE_CONSOLE] }, null, 2)}\n` },
  modes: { '.agents/hooks/a.sh': 0o755 },
};
const V2: Payload = {
  version: '1.1.0',
  files: {
    'AGENTS.md': '# client\nkit v2\nkeep this line\nnew in v2: run siso-kit doctor\n', 'gates.config.json': '{ "exclude": [], "bundleBytes": 1000 }\n', '.agents/hooks/a.sh': '#!/bin/sh\necho a2\n', '.agents/hooks/b.sh': '#!/bin/sh\necho b\n',
    'kit.rules.json': `${JSON.stringify({ rules: [RULE_CONSOLE, RULE_ANY] }, null, 2)}\n`,
  },
  modes: { '.agents/hooks/a.sh': 0o755, '.agents/hooks/b.sh': 0o755 },
};

function makeKit(t: TestContext, payload: Payload): string {
  const dir = makeTmp(t, 'kit');
  put(dir, { 'bin/siso-kit.ts': FAKE_KIT, 'payload.json': payload });
  return dir;
}
const git = (cwd: string, ...args: string[]): string => {
  const r = spawnSync('git', ['-c', 'user.name=siso-bedrock', '-c', 'user.email=bedrock@localhost.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};

let clientBase: string | null = null;
afterAll(() => { if (clientBase !== null) rmSync(clientBase, { recursive: true, force: true }); });
/** A real git repo stamped by kit v1, with client code that already breaks the rule v2 will introduce (3 `as any` lines). */
function makeClient(t: TestContext, opts: { branch?: string; gitignore?: string } = {}): string {
  const repo = makeTmp(t, 'client');
  if (opts.gitignore === undefined) {
    if (clientBase === null) {
      clientBase = mkdtempSync(join(tmpdir(), 'kit-sync-base-'));
      git(clientBase, 'init', '-q', '-b', 'main');
      put(clientBase, {
        ...V1.files,
        '.gitignore': 'node_modules/\n',
        'gates.local.json': { migrations: { folders: ['db/migrations'] }, note: 'repo-owned: the kit never touches this' },
        'src/a.ts': "export const a = 1;\nconsole.log('legacy log');\nexport const x = (y as any).z;\n",
        'src/b.ts': 'export const b = (w as any).q;\nexport const c = (v as any).r;\nexport const ok = 2;\n',
        'package.json': { name: 'client', version: '0.0.0' },
      });
      chmodSync(join(clientBase, '.agents/hooks/a.sh'), 0o755);
      const lock = {
        schema: 'siso.kit-lock/1', kit: 'fake', version: V1.version,
        files: Object.fromEntries(Object.entries(V1.files).map(([p, b]) => [p, sha(b)]).toSorted(byText)),
      };
      writeFileSync(join(clientBase, 'kit.lock'), `${JSON.stringify(lock, null, 2)}\n`);
      git(clientBase, 'add', '-A');
      git(clientBase, 'commit', '-q', '-m', 'stamped by kit v1');
    }
    fastCloneSync(clientBase, repo);
    chmodSync(join(repo, '.agents/hooks/a.sh'), 0o755);
    if (opts.branch !== undefined) git(repo, 'switch', '-q', '-c', opts.branch);
    return repo;
  }
  git(repo, 'init', '-q', '-b', 'main');
  put(repo, {
    ...V1.files,
    '.gitignore': opts.gitignore,
    'gates.local.json': { migrations: { folders: ['db/migrations'] }, note: 'repo-owned: the kit never touches this' },
    'src/a.ts': "export const a = 1;\nconsole.log('legacy log');\nexport const x = (y as any).z;\n",
    'src/b.ts': 'export const b = (w as any).q;\nexport const c = (v as any).r;\nexport const ok = 2;\n',
    'package.json': { name: 'client', version: '0.0.0' },
  });
  chmodSync(join(repo, '.agents/hooks/a.sh'), 0o755);
  writeFileSync(join(repo, 'kit.lock'), `${JSON.stringify({ schema: 'siso.kit-lock/1', kit: 'fake', version: V1.version, files: Object.fromEntries(Object.entries(V1.files).map(([p, b]) => [p, sha(b)]).toSorted(byText)) }, null, 2)}\n`);
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'stamped by kit v1');
  if (opts.branch !== undefined) git(repo, 'switch', '-q', '-c', opts.branch);
  return repo;
}

interface Snap { readonly files: Record<string, { sha: string; mode: number; mtimeMs: number }>; readonly dirs: string[]; readonly status: string }
/** Everything in the working tree (and git's view of it): bytes, modes, mtimes, directories. */
function snapshot(repo: string): Snap {
  const files: Snap['files'] = {};
  const dirs: string[] = [];
  const walk = (rel: string): void => {
    for (const e of readdirSync(join(repo, rel), { withFileTypes: true })) {
      if (e.name === '.git') continue;
      const r = rel === '' ? e.name : `${rel}/${e.name}`;
      if (e.isDirectory()) { dirs.push(r); walk(r); } else { const st = statSync(join(repo, r)); files[r] = { sha: sha(readFileSync(join(repo, r))), mode: st.mode & 0o777, mtimeMs: st.mtimeMs }; }
    }
  };
  walk('');
  return { files, dirs: dirs.toSorted(), status: git(repo, 'status', '--porcelain', '--ignored') };
}
const bytesOnly = (s: Snap): unknown => ({ files: Object.fromEntries(Object.entries(s.files).map(([p, f]) => [p, `${f.sha} ${f.mode.toString(8)}`])), dirs: s.dirs, status: s.status });

const run = (args: string[], cwd: string, env: NodeJS.ProcessEnv = {}): { code: number; out: string } => {
  if (Object.keys(env).length === 0) {
    let out = '';
    const code = main(args, { out: (s) => { out += s; }, err: (s) => { out += s; } });
    return { code, out };
  }
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { cwd, encoding: 'utf8', env: { ...process.env, ...env } });
  return { code: r.status ?? -1, out: `${r.stdout}${r.stderr}` };
};
const OK_VERIFY = 'true';
/** Sandboxes under `root`: each test that counts them gives the tool a private TMPDIR, so a parallel run (the mutant runner
 * runs the pristine and the mutated copy side by side) can neither add to the count nor have its sandbox deleted by us. */
const planDirs = (root: string): string[] => readdirSync(root).filter((d) => d.startsWith('siso-sync-plan-'));

// ---- rule 1: dry-run by default ----------------------------------------------------------------------------------------------------
test('rule 1: the default is a DRY RUN: it prints the exact diff and the new rules and touches 0 files', (t) => {
  const kit = makeKit(t, V2);
  const repo = makeClient(t, { branch: 'chore/kit-upgrade' });
  const before = snapshot(repo);
  const plans = makeTmp(t, 'plans');
  const r = run([repo, '--kit', kit], repo, { TMPDIR: plans });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /DRY RUN \(nothing was written\)/);
  assert.match(r.out, /modified\s+AGENTS\.md/);
  assert.match(r.out, /added\s+\.agents\/hooks\/b\.sh/);
  assert.match(r.out, /--- a\/AGENTS\.md\n\+\+\+ b\/AGENTS\.md\n@@ -1,3 \+1,4 @@\n # client\n-kit v1\n\+kit v2\n keep this line\n\+new in v2: run siso-kit doctor/);
  assert.match(r.out, /\+ no-any-cast: no `as any` casts {2}\[3 existing hit\(s\) would be baselined in \.siso\/sync-baseline\.json/);
  assert.ok(!/no-console:/.test(r.out.split('new rule(s)')[1] ?? ''), 'a rule the client already had is not "new"');
  const after = snapshot(repo);
  assert.deepEqual(after, before, 'not a byte, mode, mtime, directory or git status changed');
  assert.ok(!existsSync(join(repo, '.siso')));
  assert.deepEqual(planDirs(plans), [], 'the sandbox was removed');
  // the same plan as JSON
  const j = JSON.parse(run([repo, '--kit', kit, '--json'], repo).out) as { ok: boolean; changes: Array<{ path: string }>; newRules: Array<{ rule: { id: string }; existingHits: number }> };
  assert.equal(j.ok, true);
  assert.deepEqual(j.newRules.map((n) => [n.rule.id, n.existingHits]), [['no-any-cast', 3]]);
  assert.ok(j.changes.some((c) => c.path === 'kit.lock'));
});

test('rule 1: --apply REFUSES main, master, a detached HEAD and the remote default branch; nothing is touched', (t) => {
  const kit = makeKit(t, V2);
  const repo = makeClient(t);
  const before = snapshot(repo);
  const r = run([repo, '--kit', kit, '--apply', '--verify-cmd', OK_VERIFY], repo);
  assert.equal(r.code, 1);
  assert.match(r.out, /REFUSED: --apply will not run on "main"\. Create a PR branch first: git switch -c chore\/kit-upgrade/);
  assert.deepEqual(snapshot(repo), before);
  git(repo, 'branch', '-m', 'master');
  assert.match(run([repo, '--kit', kit, '--apply', '--verify-cmd', OK_VERIFY], repo).out, /will not run on "master"/);
  git(repo, 'switch', '-q', '--detach');
  const det = run([repo, '--kit', kit, '--apply', '--verify-cmd', OK_VERIFY], repo);
  assert.equal(det.code, 1);
  assert.match(det.out, /HEAD is detached/);
  git(repo, 'switch', '-q', '-c', 'develop');
  git(repo, 'update-ref', 'refs/remotes/origin/develop', 'HEAD');
  git(repo, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/develop');
  assert.match(run([repo, '--kit', kit, '--apply', '--verify-cmd', OK_VERIFY], repo).out, /will not run on "develop"/, 'the remote default branch is protected whatever its name');
  assert.ok(!existsSync(join(repo, BACKUP_DIR)) && !existsSync(join(repo, BASELINE)));
  // a PR branch is fine, and so is the explicit override
  git(repo, 'switch', '-q', '-c', 'chore/kit-upgrade');
  assert.equal(run([repo, '--kit', kit, '--apply', '--verify-cmd', OK_VERIFY], repo).code, 0);
  const repo2 = makeClient(t);
  assert.equal(run([repo2, '--kit', kit, '--apply', '--allow-branch', '--verify-cmd', OK_VERIFY], repo2).code, 0, 'explicit --allow-branch');
  // and an apply with no verify command is not an apply at all
  const repo3 = makeClient(t, { branch: 'chore/x' });
  const nv = run([repo3, '--kit', kit, '--apply'], repo3);
  assert.equal(nv.code, 2);
  assert.match(nv.out, /needs --verify-cmd/);
});

// ---- rule 3: kit-owned never collides with repo-owned --------------------------------------------------------------------------------
test('rule 3: a kit that claims gates.local.json, writes it, or writes an unlisted file aborts with exit 1 before anything is touched', (t) => {
  const repo = makeClient(t, { branch: 'chore/kit-upgrade' });
  const before = snapshot(repo);
  const cases: Array<[string, Payload, RegExp]> = [
    ['claims it in kit.lock', { ...V2, files: { ...V2.files, 'gates.local.json': '{ "kit": "owns this now" }\n' } }, /COLLISION: gates\.local\.json is repo-owned but the kit claims it in kit\.lock/],
    ['rewrites it without listing it', { ...V2, extraWrites: ['gates.local.json'] }, /COLLISION: the kit's sync would rewrite repo-owned gates\.local\.json/],
    ['claims the baseline', { ...V2, files: { ...V2.files, '.siso/sync-baseline.json': '{}\n' } }, /COLLISION: \.siso\/sync-baseline\.json is repo-owned/],
    ['writes a file kit.lock does not list', { ...V2, extraWrites: ['src/sneaky.ts'] }, /UNLISTED: the kit's sync would create src\/sneaky\.ts, which kit\.lock does not list/],
  ];
  for (const [what, payload, re] of cases) {
    const kit = makeKit(t, payload);
    for (const mode of [[], ['--apply', '--verify-cmd', OK_VERIFY]]) {
      const r = run([repo, '--kit', kit, ...mode], repo);
      assert.equal(r.code, 1, `${what} ${mode.join(' ')}: ${r.out}`);
      assert.match(r.out, re, what);
      assert.deepEqual(snapshot(repo), before, `${what}: the repo must be untouched`);
    }
  }
  const custom = makeKit(t, { ...V2, files: { ...V2.files, 'ci/owners.json': '{}\n' } });
  assert.match(run([repo, '--kit', custom, '--repo-owned', 'ci'], repo).out, /COLLISION: ci\/owners\.json is repo-owned/, '--repo-owned adds a repo-owned directory');
  assert.equal(run([repo, '--kit', makeKit(t, V2)], repo).code, 0, 'the control: a clean kit passes');
  // the kit's own sync failing half way is just as harmless: it ran in the sandbox
  const half = makeKit(t, { ...V2, exit: 3 });
  const h = run([repo, '--kit', half, '--apply', '--verify-cmd', OK_VERIFY], repo);
  assert.equal(h.code, 1);
  assert.match(h.out, /the kit's sync exited 3:\nkit blew up half way/);
  assert.deepEqual(snapshot(repo), before);
});

// ---- rule 2: the shrink-only baseline ratchet -------------------------------------------------------------------------------------
test('rule 2: only a NEW rule is baselined; existing client code stays green, a new hit fails at once, and the baseline only shrinks', (t) => {
  const kit = makeKit(t, V2);
  const repo = makeClient(t, { branch: 'chore/kit-upgrade' });
  const r = run([repo, '--kit', kit, '--apply', '--verify-cmd', OK_VERIFY], repo);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /applied: \d+ file change\(s\), 1 new rule\(s\), 3 existing hit\(s\) baselined/);
  // the kit's files are now v2, byte for byte, with the right modes, and kit.lock matches them
  for (const [p, body] of Object.entries(V2.files)) assert.equal(readFileSync(join(repo, p), 'utf8'), body, p);
  assert.equal(statSync(join(repo, '.agents/hooks/b.sh')).mode & 0o777, 0o755);
  const lock = JSON.parse(readFileSync(join(repo, 'kit.lock'), 'utf8')) as { version: string; files: Record<string, string> };
  assert.equal(lock.version, '1.1.0');
  assert.equal(lock.files['AGENTS.md'], sha(V2.files['AGENTS.md'] as string));
  // repo-owned file untouched
  assert.equal(JSON.parse(readFileSync(join(repo, 'gates.local.json'), 'utf8')).note, 'repo-owned: the kit never touches this');
  // the baseline holds exactly the 3 pre-existing `as any` hits of the NEW rule and none of the old rule's
  const base = readBaseline(repo);
  assert.deepEqual(base.rules, ['no-any-cast']);
  assert.equal(base.entries.length, 3);
  assert.ok(base.entries.every((e) => e.startsWith('no-any-cast|src/')));
  assert.ok(!base.entries.some((e) => e.includes('console')), 'the console.log hit belongs to a rule the client already had');
  assert.ok(!existsSync(join(repo, BACKUP_DIR)), 'the backup is removed after a verified apply');
  // the existing client build is 100% green
  const ok = checkRatchet(repo);
  assert.equal(ok.code, 0, ok.lines.join('\n'));
  assert.match(ok.lines.join('\n'), /ratchet: 3 tolerated, 0 new, 0 stale/);
  assert.equal(run(['check', repo], repo).code, 0);
  // ...and the new code obeys the rule immediately: a fresh `as any` fails with file:line, on a line number that is not in the baseline
  writeFileSync(join(repo, 'src/new.ts'), 'export const n = 1;\nexport const bad = (q as any).z;\n');
  const bad = run(['check', repo], repo);
  assert.equal(bad.code, 1);
  assert.match(bad.out, /src\/new\.ts:2: \[no-any-cast\] new hit \(not in \.siso\/sync-baseline\.json\)/);
  // a tolerated line moving does not make it "new": the key is the line's content, not its number
  writeFileSync(join(repo, 'src/new.ts'), 'export const n = 1;\n');
  writeFileSync(join(repo, 'src/b.ts'), 'export const first = 0;\nexport const second = 0;\nexport const b = (w as any).q;\nexport const c = (v as any).r;\nexport const ok = 2;\n');
  assert.equal(run(['check', repo], repo).code, 0, 'a line shift is not a new hit');
  // an old rule's NEW hit is not the baseline's business (the client's own gates own it)
  appendFileSync(join(repo, 'src/a.ts'), "console.log('another');\n");
  assert.equal(run(['check', repo], repo).code, 0);
  // shrink: paying debt removes entries; the stale entry is reported and then dropped; shrink never adds
  writeFileSync(join(repo, 'src/b.ts'), 'export const c = (v as any).r;\nexport const ok = 2;\n');
  const stale = run(['check', repo], repo);
  assert.equal(stale.code, 0);
  assert.match(stale.out, /1 stale baseline entry \(debt paid\)/);
  assert.equal(run(['check', repo, '--strict-stale'], repo).code, 1, '--strict-stale makes unpaid-for entries fail');
  writeFileSync(join(repo, 'src/new.ts'), 'export const bad = (q as any).z;\n'); // a NEW violation before the shrink
  const sh = run(['shrink', repo], repo);
  assert.equal(sh.code, 0, sh.out);
  assert.match(sh.out, /baseline: 3 -> 2 entries/);
  assert.equal(readBaseline(repo).entries.length, 2);
  assert.equal(run(['check', repo], repo).code, 1, 'shrinking did not swallow the new hit');
  assert.ok(!readBaseline(repo).entries.some((e) => e.includes('src/new.ts')), 'nothing but a sync of a new rule can add an entry');
});

test('rule 2 (units): the ratchet is a multiset, shrunk() never adds, the baseline file is validated', (t) => {
  const hit = (key: string): Hit => ({ rule: 'r', file: 'f', line: 1, key });
  const r = ratchet([hit('a'), hit('a'), hit('b')], ['a', 'b', 'c']);
  assert.deepEqual([r.tolerated, r.violations.map((h) => h.key), r.stale], [2, ['a'], ['c']], 'two identical lines need two entries');
  assert.deepEqual(shrunk([hit('a'), hit('z')], ['a', 'a', 'b']), ['a'], 'only entries that still hit survive; the new hit z is not added');
  const dir = makeTmp(t, 'base');
  put(dir, { '.siso/sync-baseline.json': { schema: 'wrong', rules: [], entries: [] } });
  assert.throws(() => readBaseline(dir), /is not a siso\.sync-baseline\/1 file/);
  assert.deepEqual(readBaseline(makeTmp(t, 'empty')), { rules: [], entries: [] });
});

test('rule 2: a git-ignored baseline would never reach CI, so the upgrade is refused before touching anything', (t) => {
  const kit = makeKit(t, V2);
  const repo = makeClient(t, { branch: 'chore/kit-upgrade', gitignore: 'node_modules/\n.siso/\n' });
  const before = snapshot(repo);
  const r = run([repo, '--kit', kit, '--apply', '--verify-cmd', OK_VERIFY], repo);
  assert.equal(r.code, 1);
  assert.match(r.out, /BASELINE IGNORED: git ignores \.siso\/sync-baseline\.json/);
  assert.deepEqual(snapshot(repo), before);
  // the documented fix works
  writeFileSync(join(repo, '.gitignore'), 'node_modules/\n.siso/*\n!.siso/sync-baseline.json\n');
  assert.equal(run([repo, '--kit', kit, '--apply', '--verify-cmd', OK_VERIFY], repo).code, 0);
});

test('rule 2: a kit upgrade whose own .gitignore un-ignores the baseline is judged on the synced tree, and the baseline lands committable', (t) => {
  // the real kit owns .gitignore: 1.1.0 stamped ".siso/", 1.1.1 stamps ".siso/*" + "!.siso/sync-baseline.json"
  const old: Payload = { ...V1, files: { ...V1.files, '.gitignore': 'node_modules/\n.siso/\n' } };
  const next: Payload = { ...V2, files: { ...V2.files, '.gitignore': 'node_modules/\n.siso/*\n!.siso/sync-baseline.json\n' } };
  const repo = makeClient(t, { branch: 'chore/kit-upgrade', gitignore: 'node_modules/\n.siso/\n' });
  writeFileSync(join(repo, 'kit.lock'), `${JSON.stringify({ schema: 'siso.kit-lock/1', kit: 'fake', version: old.version, files: Object.fromEntries(Object.entries(old.files).map(([p, b]) => [p, sha(b)]).toSorted(byText)) }, null, 2)}\n`);
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'kit owns .gitignore');
  const r = run([repo, '--kit', makeKit(t, next), '--apply', '--verify-cmd', OK_VERIFY], repo);
  assert.equal(r.code, 0, r.out);
  assert.doesNotMatch(r.out, /BASELINE IGNORED/);
  assert.ok(existsSync(join(repo, BASELINE)), 'the baseline was written');
  assert.equal(spawnSync('git', ['check-ignore', '-q', BASELINE], { cwd: repo }).status, 1, 'git would commit the baseline');
});

// ---- rule 4: atomic backup and automatic rollback ---------------------------------------------------------------------------------
test('rule 4: a failing post-sync verify-cmd restores EVERY file and kit.lock byte for byte (created files removed, modes back), exit 1', (t) => {
  const kit = makeKit(t, V2);
  const repo = makeClient(t, { branch: 'chore/kit-upgrade' });
  const before = snapshot(repo);
  // the verify command proves the sync really was applied at that moment, then fails
  const verify = `node -e "const s=require('fs').readFileSync('AGENTS.md','utf8'); const b=require('fs').existsSync('.siso/sync-baseline.json'); console.error('seen v2:'+s.includes('kit v2')+' baseline:'+b); process.exit(1)"`;
  const r = run([repo, '--kit', kit, '--apply', '--verify-cmd', verify], repo);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /verify: .* -> exit 1/);
  assert.match(r.out, /ROLLED BACK: verify-cmd failed \(exit 1\):\nseen v2:true baseline:true/);
  assert.match(r.out, /restored \d+ path\(s\) byte for byte \(every managed file and kit\.lock\); the repo is as it was\./);
  const after = snapshot(repo);
  assert.deepEqual(bytesOnly(after), bytesOnly(before), 'every file, mode and directory is back; git sees no change');
  assert.equal(readFileSync(join(repo, 'kit.lock'), 'utf8'), JSON.stringify({ schema: 'siso.kit-lock/1', kit: 'fake', version: '1.0.0', files: Object.fromEntries(Object.entries(V1.files).map(([p, b]) => [p, sha(b)]).toSorted(byText)) }, null, 2) + '\n');
  for (const [p, body] of Object.entries(V1.files)) assert.equal(readFileSync(join(repo, p), 'utf8'), body, p);
  assert.ok(!existsSync(join(repo, '.agents/hooks/b.sh')) && !existsSync(join(repo, '.siso')), 'files and directories the sync created are gone');
  assert.equal(statSync(join(repo, '.agents/hooks/a.sh')).mode & 0o777, 0o755);
  assert.equal(git(repo, 'status', '--porcelain'), '');
  // planted-fault proof: the byte-for-byte check is sensitive to one flipped byte, a stray file and a stray directory
  for (const plant of [(): void => appendFileSync(join(repo, 'kit.lock'), ' '), (): void => writeFileSync(join(repo, 'stray.txt'), 'x'), (): void => put(repo, { 'empty-dir-marker/x': '' })]) {
    const s0 = snapshot(repo);
    plant();
    assert.notDeepEqual(bytesOnly(snapshot(repo)), bytesOnly(s0));
    git(repo, 'checkout', '-q', '--', '.');
    git(repo, 'clean', '-fdq');
    assert.deepEqual(bytesOnly(snapshot(repo)), bytesOnly(s0));
  }
});

test('rule 4: a baseline-ratchet failure after the sync rolls back too; so does a verify command that cannot start; a passing verify keeps the upgrade', (t) => {
  const repo = makeClient(t, { branch: 'chore/kit-upgrade' });
  const kit = makeKit(t, V2);
  assert.equal(run([repo, '--kit', kit, '--apply', '--verify-cmd', OK_VERIFY], repo).code, 0);
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'kit v2');
  // the client then adds a violation of the (now baselined) rule and syncs the next kit release: the ratchet refuses the upgrade
  writeFileSync(join(repo, 'src/c.ts'), 'export const c3 = (u as any).z;\n');
  const V3: Payload = { ...V2, version: '1.2.0', files: { ...V2.files, 'AGENTS.md': '# client\nkit v3\n' } };
  const kit3 = makeKit(t, V3);
  const before = snapshot(repo);
  const r = run([repo, '--kit', kit3, '--apply', '--verify-cmd', OK_VERIFY], repo);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /ROLLED BACK: the baseline ratchet failed: 1 new hit\(s\):\n {2}src\/c\.ts:1 \[no-any-cast\]/);
  assert.deepEqual(bytesOnly(snapshot(repo)), bytesOnly(before));
  assert.match(readFileSync(join(repo, 'AGENTS.md'), 'utf8'), /kit v2/, 'still on v2');
  // a verify command that cannot even start
  const missing = run([repo, '--kit', kit3, '--apply', '--verify-cmd', 'definitely-not-a-command-xyz'], repo);
  assert.equal(missing.code, 1);
  assert.match(missing.out, /ROLLED BACK: .*/);
  assert.deepEqual(bytesOnly(snapshot(repo)), bytesOnly(before));
  // control: fix the client, and the same upgrade with a passing verify stays
  writeFileSync(join(repo, 'src/c.ts'), 'export const c3 = 3;\n');
  assert.equal(run([repo, '--kit', kit3, '--apply', '--verify-cmd', OK_VERIFY], repo).code, 0);
  assert.equal(readFileSync(join(repo, 'AGENTS.md'), 'utf8'), '# client\nkit v3\n');
  const again = run([repo, '--kit', kit3, '--apply', '--verify-cmd', OK_VERIFY], repo);
  assert.equal(again.code, 0);
  assert.match(again.out, /already current/);
});

test('rule 4: whatever an apply was stopped after, `recover` puts back every byte and the next apply goes through', async (t) => {
  const kit = makeKit(t, V2), plans = makeTmp(t, 'plans'); // a killed process cannot clean its own sandbox
  const client = makeClient(t, { branch: 'chore/kit-upgrade' });
  const before = bytesOnly(snapshot(client));
  let after: unknown = null; // the first, unbroken run
  await everyStop({
    world: () => { const repo = makeTmp(t, 'stopped'); fastCloneSync(client, repo); return repo; },
    start: async (repo, life) => {
      if (life.nth > 0 && existsSync(join(repo, BACKUP_DIR))) {
        await life.node([SCRIPT, 'recover', repo], { cwd: repo });
        const now = bytesOnly(snapshot(repo)); // an upgrade that was verified and only had its backup to remove stays
        if (!isDeepStrictEqual(now, after)) assert.deepEqual(now, before);
      }
      await life.node([SCRIPT, repo, '--kit', kit, '--apply', '--verify-cmd', OK_VERIFY], { cwd: repo, env: { TMPDIR: plans } });
    },
    holds: (repo) => { after ??= bytesOnly(snapshot(repo)); assert.deepEqual(bytesOnly(snapshot(repo)), after); },
  }, { breaks: 1, ways: ['stop', 'half'], atOnce: 4, skip: (act) => act.includes(' tmp/siso-sync-plan-') });
});

test('rule 4: while a backup lies there nothing is applied over it, and `recover` with nothing left to put back is exit 1', (t) => {
  const kit = makeKit(t, V2), repo = makeClient(t, { branch: 'chore/kit-upgrade' }), before = bytesOnly(snapshot(repo));
  takeBackup(repo, ['AGENTS.md']);
  put(repo, { 'AGENTS.md': 'half' });
  const again = run([repo, '--kit', kit, '--apply', '--verify-cmd', OK_VERIFY], repo);
  assert.equal(again.code, 1);
  assert.match(again.out, /^REFUSED: .*an earlier apply was interrupted\. Run `siso-kit-sync-safe\.ts recover/);
  assert.throws(() => { takeBackup(repo, ['AGENTS.md']); }, /a previous apply was interrupted/, 'a half-made repo is never kept as the good one');
  assert.equal(readFileSync(join(repo, 'AGENTS.md'), 'utf8'), 'half');
  assert.equal(run(['recover', repo], repo).code, 0);
  assert.deepEqual(bytesOnly(snapshot(repo)), before);
  const none = run(['recover', repo], repo);
  assert.equal(none.code, 1);
  assert.match(none.out, /nothing to restore/);
});

test('rule 4: a `recover` that is stopped, and stopped again, is finished by the next one', async (t) => {
  const client = makeClient(t, { branch: 'chore/kit-upgrade' }), before = bytesOnly(snapshot(client));
  await everyStop({
    world: () => {
      const repo = makeTmp(t, 'half');
      fastCloneSync(client, repo);
      takeBackup(repo, ['AGENTS.md', 'new/folder/x.txt']);
      put(repo, { 'AGENTS.md': 'half', 'new/folder/x.txt': 'x' });
      return repo;
    },
    start: async (repo, life) => { if (existsSync(join(repo, BACKUP_DIR))) await life.node([SCRIPT, 'recover', repo], { cwd: repo }); },
    holds: (repo) => {
      assert.ok(!existsSync(join(repo, BACKUP_DIR)));
      rmSync(join(repo, '.siso'), { recursive: true, force: true }); // empty: stopped between the backup and its folder, which git does not see
      assert.deepEqual(bytesOnly(snapshot(repo)), before);
    },
  }, { atOnce: 4 });
});

// ---- the pieces ---------------------------------------------------------------------------------------------------------------------------
test('planSync leaves no sandbox behind even when the kit is broken; a repo with no kit.lock is refused', (t) => {
  const repo = makeClient(t, { branch: 'chore/kit-upgrade' });
  const plans = makeTmp(t, 'plans');
  const saved = process.env['TMPDIR'];
  process.env['TMPDIR'] = plans; // os.tmpdir() reads it per call: planSync's sandboxes land here
  t.after(() => { if (saved === undefined) delete process.env['TMPDIR']; else process.env['TMPDIR'] = saved; });
  const leftovers = (): number => planDirs(plans).length;
  const base = leftovers();
  assert.equal(base, 0);
  const p = planSync(repo, { kit: join(tmpdir(), 'no-such-kit-dir-v111') });
  assert.equal(p.ok, false);
  assert.match(p.errors.join('\n'), /the kit's sync exited/);
  p.dispose();
  assert.equal(leftovers(), base);
  const bare = makeTmp(t, 'bare');
  git(bare, 'init', '-q', '-b', 'main');
  assert.throws(() => planSync(bare, { kit: '.' }), /has no kit\.lock/);
  assert.equal(leftovers(), base);
  const plain = makeTmp(t, 'plain');
  assert.throws(() => planSync(plain, { kit: '.' }), /not a git repository/);
  assert.equal(leftovers(), base);
});

test('unifiedDiff: hunks with context, added / deleted files, identical text, and the usage / error exits', (t) => {
  assert.equal(unifiedDiff('f', 'a\nb\nc\n', 'a\nb\nc\n'), '--- a/f\n+++ b/f\n(no line changes)');
  assert.equal(unifiedDiff('f', null, 'x'), '--- /dev/null\n+++ b/f\n@@ -1,0 +1,1 @@\n+x');
  assert.match(unifiedDiff('f', 'x', null), /^--- a\/f\n\+\+\+ \/dev\/null\n@@ -1,1 \+1,0 @@\n-x$/);
  const long = Array.from({ length: 40 }, (_, i) => `line ${i}`).join('\n');
  const d = unifiedDiff('f', long, long.replace('line 3\n', 'LINE 3\n').replace('line 30\n', 'LINE 30\n'));
  assert.equal(d.split('\n@@').length - 1, 2, 'two far-apart edits make two hunks');
  assert.match(d, /@@ -1,7 \+1,7 @@/);
  const io = { out: () => undefined, err: () => undefined };
  assert.equal(main([], io), 2);
  assert.equal(main(['--bogus'], io), 2);
  const saved = process.env['SISO_BEDROCK'];
  delete process.env['SISO_BEDROCK'];
  try { assert.equal(main(['/tmp', '--apply'], io), 2, 'no --kit'); } finally { if (saved !== undefined) process.env['SISO_BEDROCK'] = saved; }
  assert.equal(main([makeTmp(t, 'nogit'), '--kit', '.'], io), 1);
  assert.equal(applySync(makeClient(t, { branch: 'x' }), { kit: makeKit(t, V1), verifyCmd: OK_VERIFY }).lines.join(' ').includes('already current'), true);
});
