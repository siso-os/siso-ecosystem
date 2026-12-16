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
import { formatQuery, propose, query, status } from '../packages/kb/index.ts';
import type { Proposal } from '../packages/kb/index.ts';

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
  writeFileSync(join(v, 'tombstones.jsonl'), `${JSON.stringify({ key: 'pglite', item: 'pglite', approach: 'PGlite as the server-side/CI Postgres test DB', why: 'WASM PG lacks extensions, triggers and role parity.', evidence: { cmd: 'read research/x.md', exit: 0 }, ts: '2026-12-09T00:00:00Z' })}\n`);
  writeFileSync(join(v, 'attempts.jsonl'), '');
  return v;
})();
const gitStatus = (dir: string): string => spawnSync('git', ['status', '--porcelain'], { cwd: dir, encoding: 'utf8' }).stdout;
const before = { bedrock: gitStatus(BEDROCK), vault: gitStatus(VAULT) };

/** A throwaway repo holding copies of the real registries, so propose can write. */
function repoCopy(): string {
  const root = mkdtempSync(join(tmp, 'repo-'));
  for (const p of ['STACK-DECISIONS.json', 'ASSUMPTIONS.json', 'corpus', 'GOD-QUESTIONS/registry', 'packages/radar/candidates.json', 'packages/radar/benchmarks.json', 'packages/radar/floors.json']) {
    cpSync(join(BEDROCK, p), join(root, p), { recursive: true });
  }
  return root;
}
const best = (f: () => void): { wall: number; cpu: number } => {
  let wall = Infinity, cpu = Infinity;
  for (let i = 0; i < 3; i++) {
    const c0 = process.cpuUsage(), t0 = performance.now();
    f();
    const c = process.cpuUsage(c0);
    wall = Math.min(wall, performance.now() - t0);
    cpu = Math.min(cpu, (c.user + c.system) / 1000);
  }
  return { wall, cpu };
};

describe('siso-kb query: the live registries, read-only', () => {
  it('pglite: the tombstone comes first, with why it died and what reopens it, inside 50 ms and 40 lines', (t) => {
    const r = query(BEDROCK, VAULT, 'pglite');
    const dead = r.sections.dead.map((x) => x.ref);
    assert.ok(dead.includes('vault:tombstones.jsonl#pglite'), dead.join(', '));
    const tomb = r.sections.dead.find((x) => x.ref === 'vault:tombstones.jsonl#pglite');
    assert.equal(tomb?.status, 'TOMBSTONED');
    assert.match(tomb?.why ?? '', /\S/);
    assert.match(tomb?.reopen ?? '', /evidence/);
    if (VAULT === LIVE_VAULT) assert.ok(dead.includes('STACK-DECISIONS.json#D04') && dead.some((d) => d.startsWith('corpus/RETIRED-CLAIMS.json#R02')), dead.join(', '));
    const text = formatQuery(r).trimEnd().split('\n');
    assert.ok(text.length <= 40, `${text.length} lines`);
    assert.match(text[1] ?? '', /^DEAD ENDS/);
    assert.ok(text.findIndex((l) => l.includes('vault:tombstones.jsonl#pglite')) < Math.max(...['ADOPTED', 'RADAR', 'ASSUMPTIONS', 'CORPUS'].map((h) => text.findIndex((l) => l.startsWith(h)))));
    const m = best(() => query(BEDROCK, VAULT, 'pglite'));
    t.diagnostic(`query pglite: best of 3 ${m.wall.toFixed(1)} ms wall, ${m.cpu.toFixed(1)} ms CPU (vault: ${VAULT === LIVE_VAULT ? 'live' : 'fixture'})`);
    // The budget is CPU time: on a shared host wall time measures the neighbours (a load of 20 on 8 cores stretched it
    // past 50 ms with the query itself unchanged). Wall is printed above for the record.
    assert.ok(m.cpu < 50, `${m.wall} ms wall, ${m.cpu} ms CPU`);
  });

  it('tsgo: the adopted radar row and the STACK row come back as ADOPTED/STACK, including the measured type-aware lint trial', () => {
    const r = query(BEDROCK, VAULT, 'tsgo');
    const adopt = r.sections.adopted.find((x) => x.ref === 'packages/radar/candidates.json#tsgo-typecheck');
    assert.equal(adopt?.status, 'ADOPT');
    assert.ok(r.sections.adopted.some((x) => x.ref === 'STACK-DECISIONS.json#D05' && /tsgo/.test(x.title)));
    assert.ok(r.sections.adopted.some((x) => x.ref === 'packages/radar/candidates.json#oxlint-tsgolint'));
    assert.deepEqual(r.sections.dead, []);
  });

  it('a term that matches hundreds of rows still prints at most 40 lines, every non-empty section with its heading', () => {
    const r = query(BEDROCK, VAULT, 'e');
    const text = formatQuery(r).trimEnd().split('\n');
    assert.ok(text.length <= 40, `${text.length} lines`);
    for (const [s, h] of [['adopted', 'ADOPTED'], ['radar', 'RADAR'], ['assumption', 'ASSUMPTIONS'], ['corpus', 'CORPUS']] as const) {
      if (r.sections[s].length) assert.ok(text.some((l) => l.startsWith(h)), `${h} heading missing`);
    }
    assert.ok(text.some((l) => /^ {2}\+\d+ more/.test(l)));
  });

  it('the CLI prints the same verdict and exits 0; a missing term or repo exits 2', () => {
    const r = spawnSync(process.execPath, [CLI, 'query', 'pglite', '--repo', BEDROCK, '--vault', VAULT], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /TOMBSTONED {2}vault:tombstones\.jsonl#pglite/);
    assert.equal(spawnSync(process.execPath, [CLI, 'query', '--repo', BEDROCK], { encoding: 'utf8' }).status, 2);
    assert.equal(spawnSync(process.execPath, [CLI, 'query', 'x', '--repo', join(tmp, 'nope')], { encoding: 'utf8' }).status, 2);
  });
});

describe('siso-kb propose: fail-closed on dead ends, then one schema-valid row', () => {
  const idea = (over: Partial<Proposal>): Proposal => ({ id: 'hyperfine-bench-harness', title: 'hyperfine as the benchmark harness', claim: 'Interleaved runs cut benchmark noise.', falsifier: 'its CV on 10 interleaved runs is not below the shell loop', category: 'D06', bottleneck: null, ...over });
  const radar = (root: string): string => readFileSync(join(root, 'packages/radar/candidates.json'), 'utf8');

  it('a tombstoned idea is refused with the tombstone named, and nothing is written', () => {
    const root = repoCopy();
    const was = radar(root);
    const r = propose(idea({ id: 'pglite-ci-db', title: 'PGlite for the CI test database', category: 'D04' }), root, VAULT, null);
    assert.equal(r.ok, false);
    assert.ok(!r.ok && r.code === 1 && r.reasons.some((x) => x.includes('vault:tombstones.jsonl#pglite')), JSON.stringify(r));
    assert.equal(radar(root), was);
  });

  it('reopen evidence must resolve; when it does, the dead end is reopened and the row records why', () => {
    const root = repoCopy();
    const bad = propose(idea({ id: 'pglite-ci-db', title: 'PGlite for the CI test database', category: 'D04' }), root, VAULT, 'docs/receipts/none.json#x');
    assert.ok(!bad.ok && /does not resolve/.test(bad.reasons.join()), JSON.stringify(bad));
    mkdirSync(join(root, 'docs/receipts'), { recursive: true });
    writeFileSync(join(root, 'docs/receipts/pglite-roles.json'), '{"id":"pglite-roles-pass"}\n');
    const ok = propose(idea({ id: 'pglite-ci-db', title: 'PGlite for the CI test database', category: 'D04' }), root, VAULT, 'docs/receipts/pglite-roles.json#pglite-roles-pass');
    assert.ok(ok.ok, JSON.stringify(ok));
    assert.ok(ok.ok && ok.reopened.includes('vault:tombstones.jsonl#pglite') && /Reopens .*pglite-roles-pass/.test(String(ok.entry['note'])));
  });

  it('a retired claim it re-words, or a retired candidate id, is refused even with evidence that resolves', () => {
    const root = repoCopy();
    writeFileSync(join(root, 'evidence.json'), '{}\n');
    for (const over of [{ id: 'pglite-default', title: 'PGlite as the default test database', category: 'D04' }, { id: 'pglite', title: 'A wasm Postgres', category: 'D04' }]) {
      const r = propose(idea(over), root, VAULT, 'evidence.json');
      assert.ok(!r.ok && r.code === 1 && /retired claim corpus\/RETIRED-CLAIMS\.json#R02/.test(r.reasons.join()), JSON.stringify(r));
    }
  });

  it('a duplicate id or name is refused; a bad category or bottleneck is a usage error', () => {
    const root = repoCopy();
    const dup = propose(idea({ id: 'tsgo-typecheck', title: 'tsgo for typecheck', category: 'D05' }), root, VAULT, null);
    assert.ok(!dup.ok && dup.code === 1 && /already tracked as packages\/radar\/candidates\.json#tsgo-typecheck/.test(dup.reasons.join()), JSON.stringify(dup));
    const usage = propose(idea({ category: 'D99', bottleneck: 'warp-drive', id: 'Not_Kebab' }), root, VAULT, null);
    assert.ok(!usage.ok && usage.code === 2 && usage.reasons.length === 3, JSON.stringify(usage));
  });

  it('a novel idea is appended as one CANDIDATE row that bedrock\'s own checkRadar accepts', async () => {
    const root = repoCopy();
    const was = JSON.parse(radar(root)) as { candidates: unknown[] };
    const r = propose(idea({}), root, VAULT, null);
    assert.ok(r.ok, JSON.stringify(r));
    const now = JSON.parse(radar(root)) as { candidates: Record<string, unknown>[] };
    assert.equal(now.candidates.length, was.candidates.length + 1);
    assert.deepEqual(now.candidates.slice(0, -1), was.candidates, 'the old rows are untouched');
    assert.deepEqual(now.candidates.at(-1), { id: 'hyperfine-bench-harness', name: 'hyperfine as the benchmark harness', dimension: 'D06', bottleneck: null, status: 'CANDIDATE', grade: 'UNVERIFIED', receipt: null, falsifier: 'its CV on 10 interleaved runs is not below the shell loop', note: 'Interleaved runs cut benchmark noise.' });
    const { checkRadar } = await import(join(BEDROCK, 'packages/radar/src/registry.ts')) as { checkRadar: (dir: string, retired: readonly { id: string; pattern: string; candidateIds?: string[] }[]) => string[] };
    const retired = (JSON.parse(readFileSync(join(root, 'corpus/RETIRED-CLAIMS.json'), 'utf8')) as { claims: { id: string; pattern: string; candidateIds?: string[] }[] }).claims;
    assert.deepEqual(checkRadar(join(root, 'packages/radar'), retired), []);
    assert.equal(propose(idea({}), root, VAULT, null).ok, false, 'the same idea twice is a duplicate');
  });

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
    const novel = ['propose', '--repo', root, '--vault', VAULT, '--id', 'hyperfine-bench-harness', '--title', 'hyperfine as the benchmark harness', '--claim', 'c', '--falsifier', 'f', '--category', 'D06'];
    assert.equal(spawnSync(process.execPath, [CLI, ...novel], { encoding: 'utf8' }).status, 0);
  });
});

describe('siso-kb status', () => {
  it('counts every tier by status and lists each review due within 14 days, expired ones included', () => {
    const root = repoCopy();
    const doc = JSON.parse(readFileSync(join(root, 'ASSUMPTIONS.json'), 'utf8')) as { assumptions: Record<string, unknown>[] };
    const first = doc.assumptions[0];
    if (first) first['reviewBy'] = '2026-12-01';
    writeFileSync(join(root, 'ASSUMPTIONS.json'), `${JSON.stringify(doc, null, 2)}\n`);
    const s = status(root, VAULT, '2026-12-09');
    assert.ok((s.hot['STACK-DECISIONS.json']?.['ADOPT'] ?? 0) > 0 && (s.hot['packages/radar/candidates.json']?.['ADOPT'] ?? 0) > 0);
    assert.ok((s.cold?.['vault:tombstones.jsonl']?.['TOMBSTONED'] ?? 0) >= 1);
    const expired = s.due.find((d) => d.ref === `ASSUMPTIONS.json#${String(first?.['id'])}`);
    assert.equal(expired?.days, -8, 'a planted past reviewBy is listed as 8 days expired');
    assert.ok(s.due.every((d) => d.days <= 14));
    assert.ok(status(root, null, '2026-12-09').cold === null);
  });

  it('left both live repos exactly as they were', () => {
    assert.deepEqual({ bedrock: gitStatus(BEDROCK), vault: gitStatus(VAULT) }, before);
  });
});

describe('siso-kb query: every term must hold', () => {
  it('a second term that matches nothing empties the result; the first term alone still finds rows', () => {
    const rows = (term: string): number => Object.values(query(BEDROCK, VAULT, term).sections).flat().length;
    assert.ok(rows('pglite') > 0, 'pglite alone finds its rows');
    assert.equal(rows('pglite qqzx-no-such-word'), 0, 'a query is an AND of its terms, never an OR');
  });

  it('query with bundled corpus surfaces oss-physics-breakers candidates, landmines, and archived tombstones', () => {
    const corpusDir = join(BEDROCK, 'corpus');
    const daytona = query(BEDROCK, VAULT, 'daytona', corpusDir);
    assert.ok(daytona.sections.dead.some((r) => r.ref === 'corpus:infra/oss-physics-breakers.json#daytonaio/daytona'));
    const codemode = query(BEDROCK, VAULT, 'codemode', corpusDir);
    assert.ok(codemode.sections.corpus.some((r) => r.ref === 'corpus:infra/oss-physics-breakers.json#cloudflare-agents-codemode'));
    const trap = query(BEDROCK, VAULT, 'busl', corpusDir);
    assert.ok(trap.sections.corpus.some((r) => r.ref === 'corpus:infra/oss-physics-breakers.json#agent-compute-license-and-billing-traps'));
  });
});
