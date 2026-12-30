// Root hygiene the repo promises in AGENTS.md: a short front page, a strict rules.json, exact pins and no committed
// generated output. Each assertion names the promise it holds.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseJson } from '../packages/contract/contract.api.ts';
import { BOOT_FILES, LIMITS, ROLES, checkLaws, repoFiles } from '../bin/siso-kit.ts';
import { loadConfig, runGates } from '../packages/gates/index.ts';

const ROOT = join(import.meta.dirname, '..');
const read = (p: string): string => readFileSync(join(ROOT, p), 'utf8');
const obj = (v: unknown): Record<string, unknown> => {
  assert.ok(typeof v === 'object' && v !== null && !Array.isArray(v), 'expected a JSON object');
  return v as Record<string, unknown>;
};

test('AGENTS.md stays at or under 45 non-blank lines', () => {
  const n = read('AGENTS.md').split('\n').filter((l) => l.trim() !== '').length;
  assert.ok(n <= 45, `AGENTS.md has ${n} non-blank lines`);
});

test('every rules.json row has exactly the strict template keys and a teeth fixture on disk', () => {
  const rules = obj(parseJson(read('rules.json')))['rules'];
  assert.ok(Array.isArray(rules) && rules.length > 0);
  const ids = new Set<string>();
  for (const raw of rules) {
    const r = obj(raw);
    assert.deepEqual(Object.keys(r).toSorted(), ['fixture', 'gate', 'id', 'incident', 'reviewBy', 'rule']);
    assert.equal(r['reviewBy'], '2027-03-09', `${String(r['id'])} reviewBy`);
    assert.ok(!ids.has(String(r['id'])), `duplicate rule id ${String(r['id'])}`);
    ids.add(String(r['id']));
    assert.ok(existsSync(join(ROOT, String(r['fixture']))), `${String(r['id'])}: fixture ${String(r['fixture'])} missing`);
  }
});

test('no runtime dependencies; every devDependency is an exact version', () => {
  const pkg = obj(parseJson(read('package.json')));
  assert.deepEqual(pkg['dependencies'], {});
  // One version, or one version under another name (`npm:name@1.2.3`): never a range.
  const exact = /^(?:npm:(?:@[\w.-]+\/)?[\w.-]+@)?\d+\.\d+\.\d+(?:-[\w.]+)?$/;
  for (const [name, v] of Object.entries(obj(pkg['devDependencies']))) assert.match(String(v), exact, `${name}@${String(v)} is not exact`);
  for (const loose of ['^7.1.2', 'npm:typescript@^7.1.2', 'npm:typescript@7', 'npm:typescript', 'latest']) assert.doesNotMatch(loose, exact);
});

test('generated output stays out of git: .out, scratch and .siso are ignored; docs holds only run records and decisions', () => {
  const ignored = new Set(read('.gitignore').split('\n').map((l) => l.trim()));
  for (const dir of ['.out/', 'scratch/', '.siso/', 'node_modules/']) assert.ok(ignored.has(dir), `${dir} not ignored`);
  // One committed RUN-<version>.json per release run and the living ADRs (docs/adr/ADR-NNN-*.md). Feature receipts are
  // proved live and never committed (.siso/receipts/features).
  assert.deepEqual(readdirSync(join(ROOT, 'docs')).toSorted(), ['adr', 'flywheel']);
  for (const f of readdirSync(join(ROOT, 'docs/adr'))) assert.match(f, /^ADR-\d{3}-[a-z0-9-]+\.md$/);
  for (const f of readdirSync(join(ROOT, 'docs/flywheel'))) assert.match(f, /^RUN-\d+\.\d+\.\d+\.json$/);
});

test('source is TypeScript: no .js or .mjs outside node_modules, fixtures and generated dirs', () => {
  const bad: string[] = [];
  const skip = new Set(['node_modules', '.git', '.out', 'scratch', '.siso', 'fixtures']);
  const visit = (dir: string): void => {
    for (const name of readdirSync(join(ROOT, dir))) {
      if (skip.has(name)) continue;
      const rel = dir ? `${dir}/${name}` : name;
      if (statSync(join(ROOT, rel)).isDirectory()) visit(rel);
      else if (/\.(?:m|c)?js$/.test(name)) bad.push(rel);
    }
  };
  visit('');
  assert.deepEqual(bad, []);
});

test('the root files AGENTS.md names all exist', () => {
  for (const f of ['CLAUDE.md', 'rules.json', 'STACK-DECISIONS.json', 'ASSUMPTIONS.json', 'DOC-GC-POLICY.json', 'INVARIANTS.json',
    'mutants.json', 'feature-map.json', 'FIRST-PRINCIPLES-OS.md', 'GOALS/INTENT.md', 'GOD-QUESTIONS/DOCTRINE.md', '.gitattributes',
    '.claude/settings.json', '.github/workflows/verify.yml', 'corpus/PHYSICS-BREAKERS.json', 'corpus/RETIRED-CLAIMS.json', 'corpus/ELITE-ORG-RULES.json', 'corpus/SOURCES.json', 'corpus/PEOPLE-GRAPH.json',
    'corpus/LAB-PAPERS-INDEX.json', 'corpus/SISO-OPERATIONAL-SAVES.json', 'ECOSYSTEM.json', 'bin/siso-kit.ts']) {
    assert.ok(existsSync(join(ROOT, f)), `${f} missing`);
  }
});

// ---- the five federated laws (ECOSYSTEM.json "laws"), held on siso-bedrock itself; siso-kit doctor holds every stamped repo
const files = repoFiles(ROOT);
const law = (id: string): string[] => checkLaws(ROOT, files).filter((f) => f.law === id).map((f) => f.message);

test('law 1 no-submodules: test ! -e .gitmodules (CVE-2025-48384)', () => {
  assert.equal(existsSync(join(ROOT, '.gitmodules')), false);
  assert.deepEqual(law('no-submodules'), []);
});

test('law 2 repo-size: the files git sees total at most 128 MiB', () => {
  assert.equal(LIMITS.repoBytes, 128 * 1024 * 1024);
  const total = files.reduce((n, f) => n + statSync(join(ROOT, f)).size, 0);
  assert.ok(total <= LIMITS.repoBytes, `${total} bytes`);
  assert.deepEqual(law('repo-size'), []);
});

test('law 3 blob-size: no file over 2 MiB', () => {
  assert.equal(LIMITS.blobBytes, 2 * 1024 * 1024);
  assert.deepEqual(law('blob-size'), []);
});

test('law 4 boot-bytes: AGENTS.md and CLAUDE.md each at most 4,096 bytes', () => {
  for (const b of BOOT_FILES) assert.ok(statSync(join(ROOT, b)).size <= LIMITS.bootBytes, b);
  assert.deepEqual(law('boot-bytes'), []);
});

test('law 5 tz-utc: every CI workflow pins TZ: UTC; ECOSYSTEM.json names the same five laws and five roles', () => {
  assert.deepEqual(law('tz-utc'), []);
  const eco = obj(parseJson(read('ECOSYSTEM.json')));
  const laws = eco['laws'];
  assert.ok(Array.isArray(laws));
  assert.deepEqual(laws.map((l) => obj(l)['id']), ['no-submodules', 'repo-size', 'blob-size', 'boot-bytes', 'tz-utc']);
  assert.deepEqual(Object.keys(obj(eco['roles'])), [...ROLES]);
  assert.deepEqual(obj(eco['shards']), { ...obj(eco['shards']), rule: 'sha256(key)[:3]', count: 4096 });
});

test('.gitleaks.toml allowlists only gitignored output: no source file, fixture or doc can hide from the secret scan', () => {
  const toml = readFileSync(join(ROOT, '.gitleaks.toml'), 'utf8');
  assert.match(toml, /^useDefault = true$/m, 'the default rules stay on');
  const ignored = new Set(readFileSync(join(ROOT, '.gitignore'), 'utf8').split('\n').map((l) => l.trim()).filter(Boolean));
  const paths = [...toml.matchAll(/'''\^([^']+)'''/g)].map((m) => (m[1] ?? '').replace(/\\\./g, '.'));
  assert.ok(paths.length > 0, 'the allowlist is read');
  for (const p of paths) assert.ok(ignored.has(p), `${p} is allowlisted but not in .gitignore`);
  assert.equal([...toml.matchAll(/^\s*(?:regexes|stopwords|commits)\s*=/gm)].length, 0, 'no regex, stopword or commit allowlist: paths only');
});

// `siso-gates` calls this one a note and `siso-kit doctor` an error (packages/kit/held.test.ts). For this repository it is an error, and only
// test/bypass-75.test.ts said so, in the merge queue: 10 queue runs were red for it from 28 to 30 Dec 2026 after the pull request had passed.
test('no package holds more code than its slice budget', async () => {
  const { findings, metrics } = await runGates(ROOT, loadConfig(join(ROOT, 'gates.config.json')), { today: '2026-12-30', only: ['slice-layout'] });
  assert.ok(Number(metrics['slice-layout']?.['slices']) > 10, 'the packages were read');
  assert.deepEqual(findings.filter((f) => f.rule === 'layout/slice-budget').map((f) => `${f.file}: ${f.message} ${f.fix}`), []);
});
