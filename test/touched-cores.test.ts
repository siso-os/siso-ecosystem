// Which proved cores the merge queue proves again: the step of `plan` that names them, run as the workflow writes it, on small repos.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { isRecord, parseJson } from '../packages/contract/contract.api.ts';
import { ROOT } from '../test-support/harness.ts';

const wf = readFileSync(join(ROOT, '.github/workflows/verify.yml'), 'utf8');
const from = wf.indexOf('      - id: cores\n        run: |\n');
const body = wf.slice(from).split('\n').slice(2);
const script = body.slice(0, body.findIndex((l) => l !== '' && !l.startsWith('          '))).map((l) => l.slice(10)).join('\n');
const ALL = readdirSync(join(ROOT, 'packages/formal')).filter((d) => d.endsWith('-core')).map((d) => d.slice(0, -5)).toSorted();
const dirs: string[] = [];
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

/** A repo whose main is proved, with changes on top of it, one commit each, as the merge queue stacks them. */
function repo(...changes: readonly (readonly string[])[]): { git: (...a: string[]) => string; named: (event?: string) => string[] | null } {
  const dir = mkdtempSync(join(tmpdir(), 'siso-cores-'));
  dirs.push(dir);
  const git = (...a: string[]): string => {
    const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t.test', '-c', 'commit.gpgsign=false', ...a], { cwd: dir, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  const commit = (files: readonly string[]): void => {
    for (const f of files) { mkdirSync(dirname(join(dir, f)), { recursive: true }); writeFileSync(join(dir, f), `${files.join()}\n`, { flag: 'a' }); }
    git('add', '-A'); git('commit', '-q', '-m', 'x');
  };
  git('init', '-q');
  commit(['README.md', ...ALL.map((c) => `packages/formal/${c}-core/src/main.rt`)]);
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  for (const c of changes) commit(c);
  const named = (event = 'merge_group'): string[] | null => {
    const out = join(dir, '.git', 'said');
    writeFileSync(out, '');
    const r = spawnSync('bash', ['-e', '-c', script], { cwd: dir, encoding: 'utf8', env: { ...process.env, GITHUB_EVENT_NAME: event, GITHUB_OUTPUT: out } });
    const said = /^cores=(.*)\n$/.exec(readFileSync(out, 'utf8'))?.[1];
    if (r.status !== 0 || said === undefined) return null;
    const list = parseJson(said);
    assert.ok(Array.isArray(list) && list.every((x) => isRecord(x) && typeof x['crate'] === 'string'), said);
    return list.map((x: unknown) => String(isRecord(x) ? x['core'] : '')).toSorted();
  };
  return { git, named };
}

test('nothing of a core touched: an empty list, and it is a list', () => {
  assert.ok(from > 0 && ALL.length > 1);
  assert.deepEqual(repo(['docs/a.md'], ['packages/formal/README.md']).named(), []);
});

test('each thing a proof rests on names its core, and what all of them rest on names every one', () => {
  for (const [file, want] of [
    ['packages/formal/shard-core/src/main.rt', ['shard']], ['packages/formal/shard-core/mistakes.txt', ['shard']], ['packages/formal/new.ts', []],
    ['packages/formal/shard-proof.test.ts', ['shard']], ['packages/app/approvals/index.ts', ['approvals']], ['packages/deploy/release-gate.ts', ['release']],
    ['packages/ci/landing-line.ts', ['landing']], ['packages/formal/cores.api.ts', ['cache-invalidation', 'secret-egress']],
    ['packages/contract/a.ts', ['agent-lease', 'backoff', 'egress-relay', 'external-write', 'ledger', 'money', 'policy-rls', 'scar-ratchet', 'shard']],
    ['packages/formal/prove-core.sh', ALL],
    ['packages/formal/wasm-core.sh', ALL],
    ['packages/formal/fixtures/pair-core/src/main.rt', ALL], ['.github/workflows/proved-cores.yml', ALL],
  ] as const) assert.deepEqual(repo([file]).named(), want, file);
});

test('a core touched by a change ahead in the queue is named by every one behind it, until it is in main', () => {
  const { git, named } = repo(['packages/formal/ledger-core/src/main.rt'], ['docs/a.md'], ['docs/b.md']);
  assert.deepEqual(named(), ['ledger']);
  git('update-ref', 'refs/remotes/origin/main', 'HEAD~2');
  assert.deepEqual(named(), []);
});

test('in doubt it is all of them: main that is not there, not behind this commit, or this commit itself, and any other event', () => {
  const { git, named } = repo(['docs/a.md']);
  for (const event of ['schedule', 'workflow_dispatch', 'pull_request']) assert.deepEqual(named(event), ALL, event);
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  assert.deepEqual(named(), ALL);
  git('update-ref', 'refs/remotes/origin/main', git('commit-tree', '-m', 'other', 'HEAD^{tree}'));
  assert.deepEqual(named(), ALL);
  git('update-ref', '-d', 'refs/remotes/origin/main');
  assert.deepEqual(named(), ALL);
});
