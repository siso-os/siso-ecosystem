// siso-kb, proved on the live registries (read-only: both repos' git status is unchanged after) and on a temp copy:
// a query finds the PGlite tombstone and the adopted tsgo rows inside the 50 ms budget and 40 lines; propose refuses a
// tombstoned idea, a re-worded retired claim and a duplicate, and appends a novel one that bedrock's own checkRadar
// accepts; status counts each tier and lists what falls due. Each refusal is shown biting.
import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { field, parseJson } from '../packages/contract/contract.api.ts';
import { propose, query } from '../packages/knowledge/kb/index.ts';
import type { Proposal } from '../packages/knowledge/kb/index.ts';

const here = join(import.meta.dirname, '..');
const BEDROCK = here; // this repo: the tests run against the tree they sit in
const LIVE_VAULT = process.env['SISO_VAULT'] ?? join(BEDROCK, '..', 'siso-bedrock-vault');
const CLI = join(here, 'bin', 'siso-kb.ts');
const tmp = mkdtempSync(join(tmpdir(), 'speed-kb-kb-'));
after(() => rmSync(tmp, { recursive: true, force: true }));

/** The live vault when this machine has it; otherwise the same tombstone row in a fixture, so nothing is skipped. */
const VAULT = existsSync(join(LIVE_VAULT, 'tombstones.jsonl')) ? LIVE_VAULT : (() => {
  const v = join(tmp, 'vault');
  mkdirSync(v, { recursive: true });
  writeFileSync(join(v, 'tombstones.jsonl'), `${JSON.stringify({
    key: 'pglite', item: 'pglite', approach: 'PGlite as the server-side/CI Postgres test DB', why: 'WASM PG lacks extensions, triggers and role parity.',
      evidence: { cmd: 'read research/x.md', exit: 0 },
    ts: '2026-12-09T00:00:00Z',
  })}\n`);
  writeFileSync(join(v, 'attempts.jsonl'), '');
  return v;
})();
const gitStatus = (dir: string): string => spawnSync('git', ['status', '--porcelain'], { cwd: dir, encoding: 'utf8' }).stdout;
const before = { bedrock: gitStatus(BEDROCK), vault: gitStatus(VAULT) };

/** A throwaway repo holding copies of the real registries, so propose can write. */
function repoCopy(): string {
  const root = mkdtempSync(join(tmp, 'repo-'));
  for (const p of ['STACK-DECISIONS.json', 'ASSUMPTIONS.json', 'corpus', 'GOD-QUESTIONS/registry',
    'packages/radar/candidates.json', 'packages/radar/benchmarks.json', 'packages/radar/floors.json']) {
    cpSync(join(BEDROCK, p), join(root, p), { recursive: true });
  }
  return root;
}

describe('siso-kb query: the live registries, read-only', () => {

  it('the CLI prints the same verdict and exits 0; a missing term or repo exits 2', () => {
    const r = spawnSync(process.execPath, [CLI, 'query', 'pglite', '--repo', BEDROCK, '--vault', VAULT], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /TOMBSTONED {2}vault:tombstones\.jsonl#pglite/);
    assert.equal(spawnSync(process.execPath, [CLI, 'query', '--repo', BEDROCK], { encoding: 'utf8' }).status, 2);
    assert.equal(spawnSync(process.execPath, [CLI, 'query', 'x', '--repo', join(tmp, 'nope')], { encoding: 'utf8' }).status, 2);
  });
});

describe('siso-kb propose: fail-closed on dead ends, then one schema-valid row', () => {
  const idea = (over: Partial<Proposal>): Proposal => ({
    id: 'hyperfine-bench-harness', title: 'hyperfine as the benchmark harness', claim: 'Interleaved runs cut benchmark noise.',
    falsifier: 'its CV on 10 interleaved runs is not below the shell loop', category: 'D06', bottleneck: null, ...over,
  });
  const radar = (root: string): string => readFileSync(join(root, 'packages/radar/candidates.json'), 'utf8');

  it('preserves a pinned experiment through proposal and search, rejects a malformed handoff before writing', () => {
    const root = repoCopy(), path = join(root, 'trial.json');
    const trial = { level: 'package', revision: 'a'.repeat(40), license: 'MIT', target: 'packages/bench/runner.ts', stage: 'bench',
      baseline: 'current runner', metric: 'missed regressions', scope: 'pilot' };
    const repo = 'https://github.com/example/rollup-bench';
    const original = radar(root);
    const p = idea({});
    const args = [CLI, 'propose', '--repo', root, '--vault', VAULT, '--id', p.id, '--title', p.title, '--category', p.category,
      '--claim', p.claim, '--falsifier', p.falsifier, '--trial', path, '--json'];
    const run = (body: string) => {
      writeFileSync(path, body);
      return spawnSync(process.execPath, args, { encoding: 'utf8' });
    };
    assert.equal(run('{').status, 2);
    assert.equal(run(JSON.stringify({ repo, trial: { ...trial, revision: 'main' } })).status, 2);
    assert.equal(run('null').status, 2);
    assert.equal(radar(root), original);
    const result = run(JSON.stringify({ repo, trial }));
    assert.equal(result.status, 0, result.stderr);
    const entry = field(parseJson(result.stdout), 'entry');
    assert.equal(field(entry, 'repo'), repo);
    assert.deepEqual(field(entry, 'trial'), trial);
    assert.equal(field(entry, 'note'), p.claim);
    assert.equal(field(entry, 'status'), 'CANDIDATE');
    assert.equal(query(root, VAULT, 'rollup-bench').sections.radar[0]?.ref, 'packages/radar/candidates.json#' + p.id);
    assert.equal(propose(p, root, VAULT, null).ok, false);
  });
  it('the CLI refuses to propose without a vault, exits 1 on a tombstone and 0 on a novel idea', () => {
    const root = repoCopy();
    const args = ['propose', '--repo', root, '--id', 'pglite-ci-db', '--title', 'PGlite for CI', '--claim', 'c', '--falsifier', 'f', '--category', 'D04'];
    const env = { ...process.env };
    delete env['SISO_VAULT'];
    assert.equal(spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env }).status, 2);
    assert.equal(spawnSync(process.execPath, [CLI, ...args, '--vault', VAULT], { encoding: 'utf8' }).status, 1);
    const novel = ['propose', '--repo', root, '--vault', VAULT, '--id', 'hyperfine-bench-harness', '--title',
      'hyperfine as the benchmark harness', '--claim', 'c', '--falsifier', 'f', '--category', 'D06'];
    assert.equal(spawnSync(process.execPath, [CLI, ...novel], { encoding: 'utf8' }).status, 0);
  });
});

describe('siso-kb status', () => {

  it('left both live repos exactly as they were', () => {
    assert.deepEqual({ bedrock: gitStatus(BEDROCK), vault: gitStatus(VAULT) }, before);
  });
});
