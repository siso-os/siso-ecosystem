// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { compare, inspect, render } from '../bin/inspect-bedrock.ts';
import { project } from '../bin/inspect-bedrock/inventory.ts';
import { isRecord, parseJson, sha256 } from '../packages/contract/contract.api.ts';
import { canonicalJson } from '../packages/contract/reliability.api.ts';
import { checkOrWriteRepoMap } from '../packages/fleet/index.ts';

const temp = mkdtempSync(join(tmpdir(), 'inspection-test-'));
after(() => rmSync(temp, { recursive: true, force: true }));
const template = 'bin/inspect-bedrock/agents.in.md';
const ecosystem = 'ECOSYSTEM.json';
const artifacts = 'artifacts.manifest.json';
const policy = { schema: 'siso.ecosystem/1', roles: { core: {}, pack: { mayImport: ['core'] } }, laws: [{ id: 'boot' }] };
const layers = { order: ['core', 'shell'], packages: { 'packages/a': 'core', 'packages/b': 'shell', 'packages/c': 'shell' } };
const manifest = {
  artifacts: { 'bedrock-check': { repo: 'siso-os/siso-ecosystem' } },
  entries: {
    'packages/b': { bucket: 'check', shipsToClients: true },
    'packs/a': { bucket: 'lab', shipsToClients: false },
    'packages/a': { bucket: 'parts', shipsToClients: true },
  },
};
const files: Record<string, string> = {
  [ecosystem]: JSON.stringify(policy), [artifacts]: JSON.stringify(manifest), [template]: 'Modules {{packages}}\n',
  'layers.json': JSON.stringify(layers), 'package.json': '{"version":"1.2.3","license":"MIT","scripts":{"verify":"check"}}',
  'bin/inspect-bedrock.ts': 'inspect', 'bin/bedrock-bench.ts': 'bench', 'bin/inspect-bedrock/inventory.ts': 'inventory',
  'packages/a/index.ts': 'export const a = 1;\n', 'packages/b/nested/package.json': '{}',
  'packages/b/nested/index.ts': "// uses core\nimport { a } from '../../a/index.ts';\nexport const b = a;\n",
  'packages/c/index.ts': 'export const c = 1;\n', 'packs/a/index.ts': 'export const d = 1;\n',
};
function git(root: string, ...args: string[]): void {
  execFileSync('git', ['-C', root, ...args], { stdio: 'pipe' });
}
function put(root: string, path: string, text: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}
function fixture(): string {
  const root = mkdtempSync(join(temp, 'repo-'));
  git(root, 'init', '-q');
  for (const [path, text] of Object.entries(files)) put(root, path, text);
  git(root, 'add', '.');
  git(root, 'update-index', '--chmod=+x', 'bin/bedrock-bench.ts');
  return root;
}
function record(value: unknown) {
  assert.ok(isRecord(value));
  return value;
}
function inventory(bytes: string) {
  return record(record(parseJson(bytes))['inspection']);
}
function rows(value: unknown) {
  assert.ok(Array.isArray(value));
  return value.map(record);
}

test('inspection joins full paths, keeps layer-only and artifact-only records, and distinguishes import and allowed edges', () => {
  const root = fixture();
  const out = render(root);
  const info = inventory(out[ecosystem]);
  const envelope = record(parseJson(out[ecosystem]));
  delete envelope['inspection'];
  assert.deepEqual(envelope, policy);
  assert.equal(out['AGENTS.md'], 'Modules `a` `b` `c`\n');
  assert.equal(info['boot_bytes'], Buffer.byteLength(out['AGENTS.md']));
  assert.deepEqual(rows(info['components']).map((r) => [r['id'], r['layer'], r['bucket'], r['ships'], record(r['evidence'])['pointer']]), [
    ['packages.a', 'core', 'parts', true, '/entries/packages~1a'], ['packages.b', 'shell', 'check', true, '/entries/packages~1b'],
    ['packages.c', 'shell', null, null, '/packages/packages~1c'], ['packs.a', null, 'lab', false, '/entries/packs~1a'],
  ]);
  const edges = rows(info['edges']);
  assert.deepEqual(edges.map((r) => [r['from'], r['to'], r['kind']]), [
    ['bedrock/packages.b', 'bedrock/packages.a', 'allows'], ['bedrock/packages.b', 'bedrock/packages.a', 'imports'],
    ['bedrock/packages.b', 'bedrock/packages.c', 'allows'], ['bedrock/packages.c', 'bedrock/packages.a', 'allows'],
    ['bedrock/packages.c', 'bedrock/packages.b', 'allows'],
  ]);
  assert.deepEqual(edges[1]?.['evidence'], { path: 'packages/b/nested/index.ts', line: 2, pointer: null });
  assert.deepEqual(edges[0]?.['evidence'], { path: 'layers.json', line: 1, pointer: '/order' });
  assert.deepEqual(info['outputs'], ['AGENTS.md', 'ECOSYSTEM.json', 'site-facts.json']);
  assert.deepEqual(info['counts'], { components: 4, edges: 5, sources: 1, capabilities: 4, checks: 2, benchmarks: 1,
    'capabilities.cli': 0, 'capabilities.hook': 0, 'capabilities.mcp': 0, 'capabilities.part': 1,
    'capabilities.shelf': 0, 'capabilities.skill': 0, 'capabilities.unit': 3 });
  assert.deepEqual(rows(info['capabilities']).map((r) => r['owner']), ['packages.a', 'packages.b', 'packages.c', 'packs.a']);
});

test('the Git-mode digest covers the facts the inventory reads and no other byte, and binds the exact v2 inventory', () => {
  const root = fixture();
  put(root, 'packages/b/untracked.ts', "import { c } from '../c/index.ts';");
  const out = render(root);
  const info = inventory(out[ecosystem]);
  const data: Record<string, string> = { ...files, [ecosystem]: canonicalJson(policy) + '\n', 'bin/bedrock-bench.ts': '',
    'package.json': canonicalJson({ license: 'MIT', verify: 'check' }) + '\n' };
  const imports = [{ from: 'bedrock/packages.b', to: 'bedrock/packages.a', kind: 'imports',
    evidence: { path: 'packages/b/nested/index.ts', line: 2, pointer: null } }];
  const expected = Object.entries(data).filter(([path]) => !/^pack(age)?s\//.test(path))
    .toSorted(([a], [b]) => Buffer.compare(Buffer.from(a), Buffer.from(b))).map(([path, text]) =>
      [path, path === 'bin/bedrock-bench.ts' ? '100755' : '100644', sha256(text)].join('\0') + '\n').join('');
  assert.equal(info['inputsSha256'], sha256(expected + canonicalJson(imports) + '\n'));
  assert.equal(info['schema'], 'siso.inspection/1');
  assert.equal(info['repository'], 'siso-os/bedrock');
  assert.equal(info['source'], 'siso-os/siso-ecosystem');
  assert.equal(info['status'], 'verified');
  assert.deepEqual(info['receipts'], {});
  assert.deepEqual(info['sources'], [{ id: 'bedrock', kind: 'local', repo: 'siso-os/siso-ecosystem', license: 'MIT',
    pin: null, into: Object.keys(layers.packages).concat('packs/a'),
    evidence: { path: artifacts, line: 1, pointer: '/artifacts/bedrock-check/repo' } }]);
  assert.deepEqual(rows(info['checks']).map((r) => r['argv']), [['node', 'bin/inspect-bedrock.ts', '--check'], ['npm', 'run', 'verify']]);
  assert.deepEqual(rows(info['benchmarks'])[0]?.['argv'], ['node', 'bin/bedrock-bench.ts', '.', '--fast', '--json']);
  const facts = record(parseJson(out['site-facts.json']));
  assert.equal(out['site-facts.json'], canonicalJson(facts) + '\n');
  assert.equal(facts['schema'], 'siso.site-facts/2');
  assert.equal(facts['inputsSha256'], info['inputsSha256']);
  assert.equal(facts['inventorySha256'], sha256(canonicalJson(info) + '\n'));
  assert.equal(facts['version'], '1.2.3');
  assert.equal(facts['license'], 'MIT');
  assert.equal(facts['siteUrl'], 'https://bedrock.sisolabs.space');
  assert.equal(facts['docsUrl'], 'https://github.com/siso-os/siso-ecosystem#readme');
  assert.deepEqual(rows(facts['results'])[0], { id: 'readiness', status: 'unavailable', value: null, unit: 'score',
    receipt: null, sha256: null, measuredInputsSha256: null, measuredAt: null, evidence: { path: 'bin/bedrock-bench.ts', line: 1, pointer: null } });
  const counts = rows(facts['counts']);
  assert.deepEqual(Object.fromEntries(counts.map((r) => [r['id'], r['value']])), info['counts']);
  assert.deepEqual(counts[0]?.['evidence'], { path: ecosystem, pointer: '/inspection/counts/benchmarks', line: 14 });
  assert.equal(counts[0]?.['rule'], 'benchmarks');
  assert.equal(rows(info['edges']).length, 5);
  put(root, ecosystem, JSON.stringify({ ...policy, reviewBy: '2027-01-01' }));
  assert.notEqual(inventory(render(root)[ecosystem])['inputsSha256'], info['inputsSha256']);
});

test('a change that moves no fact leaves every committed byte alone, and one that moves a fact does not', () => {
  const root = fixture();
  const before = render(root);
  const edit = (path: string, text: string) => {
    put(root, path, text);
    const out = render(root);
    put(root, path, files[path] ?? '');
    return out;
  };
  const pkg = (change: Record<string, unknown>) => JSON.stringify({ version: '1.2.3', license: 'MIT', scripts: { verify: 'check' }, ...change });
  assert.deepEqual(edit('packages/a/index.ts', 'export const a = 2;\nexport const more = a;\n'), before);
  assert.deepEqual(edit('bin/bedrock-bench.ts', 'a faster bench'), before);
  assert.deepEqual(edit('package.json', pkg({ scripts: { verify: 'check', other: 'x' } })), before);
  // A release rewrites site-facts.json alone, so it conflicts with no change that moves the inventory.
  const released = edit('package.json', pkg({ version: '1.2.4' }));
  assert.equal(released[ecosystem], before[ecosystem]);
  assert.equal(record(parseJson(released['site-facts.json']))['version'], '1.2.4');
  const digest = (out: typeof before) => inventory(out[ecosystem])['inputsSha256'];
  for (const [path, text] of [
    ['packages/c/index.ts', "import { a } from '../a/index.ts';\nexport const c = a;\n"], ['package.json', pkg({ scripts: { verify: 'other' } })],
    ['layers.json', files['layers.json'] + '\n'], [artifacts, files[artifacts] + '\n'], [template, files[template] + 'More\n'],
    ['bin/inspect-bedrock.ts', 'new'], ['bin/inspect-bedrock/inventory.ts', 'new'],
  ] as const) assert.notEqual(digest(edit(path, text)), digest(before), path);
});

test('two branches that edit different packages merge without a conflict and pass the check, and a new import still needs a fresh inventory', () => {
  const root = fixture();
  const commit = (message: string) => {
    git(root, 'add', '.');
    git(root, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', message);
  };
  inspect(root, false);
  commit('base');
  git(root, 'branch', 'other');
  put(root, 'packages/a/index.ts', 'export const a = 2;\n');
  inspect(root, false);
  commit('a');
  git(root, 'switch', '-q', 'other');
  put(root, 'packages/c/index.ts', 'export const c = 2;\n');
  inspect(root, false);
  commit('c');
  git(root, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'merge', '-q', '--no-edit', '-');
  inspect(root, true);
  put(root, 'packages/c/index.ts', "import { a } from '../a/index.ts';\nexport const c = a;\n");
  git(root, 'add', '.');
  assert.throws(() => inspect(root, true), /ECOSYSTEM.json:\d+ drift/);
});

test('byte check rejects unchanged totals with a missing path, edge substitution, unstaged bytes and stale Git blobs', () => {
  const root = fixture();
  inspect(root, false);
  git(root, 'add', 'AGENTS.md', ecosystem, 'site-facts.json');
  inspect(root, true);
  const clean = readFileSync(join(root, ecosystem), 'utf8');
  const info = inventory(clean);
  const components = rows(info['components']).filter((c) => c['path'] !== 'packs/a');
  put(root, ecosystem, JSON.stringify({ ...policy, inspection: { ...info, components } }));
  assert.throws(() => inspect(root, true), /drift missing packs\/a/);
  const edges = rows(info['edges']);
  edges[0] = { ...edges[0], to: 'bedrock/packages.c' };
  put(root, ecosystem, clean.replace(canonicalJson(info), canonicalJson({ ...info, edges })));
  assert.throws(() => inspect(root, true), /ECOSYSTEM.json:\d+ drift/);
  put(root, ecosystem, clean);
  put(root, 'layers.json', JSON.stringify({ ...layers, order: ['shell', 'core'] }));
  assert.throws(() => inspect(root, true), /ECOSYSTEM.json:\d+ drift/);
  put(root, 'layers.json', JSON.stringify(layers));
  const facts = readFileSync(join(root, 'site-facts.json'), 'utf8');
  put(root, 'site-facts.json', facts + '\n');
  assert.throws(() => inspect(root, true), /site-facts.json:2 drift/);
  git(root, 'add', 'site-facts.json');
  put(root, 'site-facts.json', facts);
  assert.throws(() => inspect(root, true), /site-facts.json:2 drift/);
  git(root, 'add', 'site-facts.json');
  inspect(root, true);
  assert.throws(() => compare('AGENTS.md', Buffer.from('a\nb'), Buffer.from('a\nc')), /AGENTS.md:2 drift.*expected .*got .*inspect-bedrock.ts/);
});

test('boot bytes count UTF-8 after template expansion, accepting exactly 4096 and rejecting 4097', () => {
  const root = fixture();
  const bytes = 'é'.repeat(2048);
  assert.equal(inventory(project(root, bytes, 'x', policy)[ecosystem])['boot_bytes'], 4096);
  assert.throws(() => project(root, bytes + '!', 'x', policy), /boot-bytes: 4097/);
  assert.throws(() => project(root, '', 'x', policy), /boot-bytes: 0/);
});

test('invalid or untracked evidence cannot produce a verified inventory', () => {
  const root = fixture();
  put(root, artifacts, '[]');
  assert.throws(() => render(root), /invalid artifacts.manifest.json/);
  put(root, artifacts, '{"entries":{}}');
  assert.throws(() => render(root), /missing artifact entries/);
  put(root, artifacts, '{"entries":{"../x":{}}}');
  assert.throws(() => render(root), /invalid component/);
  put(root, artifacts, '{"entries":{"packages/a":{}}}');
  assert.throws(() => render(root), /invalid artifact/);
  put(root, artifacts, JSON.stringify({ entries: manifest.entries }));
  assert.throws(() => render(root), /invalid Bedrock source/);
  put(root, artifacts, JSON.stringify(manifest));
  put(root, 'package.json', '{"license":"MIT","version":"1.2.3"}');
  assert.throws(() => render(root), /invalid package metadata/);
  put(root, 'package.json', files['package.json'] ?? '');
  put(root, ecosystem, '{"schema":"wrong"}');
  assert.throws(() => render(root), /invalid ecosystem policy/);
  put(root, ecosystem, JSON.stringify(policy));
  git(root, 'rm', '--cached', template);
  assert.throws(() => render(root), /missing tracked input/);
  git(root, 'add', template);
  symlinkSync('layers.json', join(root, 'AGENTS.md'));
  assert.throws(() => inspect(root, false), /unsafe output/);
  git(root, 'add', 'AGENTS.md');
  assert.throws(() => render(root), /unsafe or duplicate Git path/);
});

test('graph rejects a tracked import whose endpoint is absent from both registries', () => {
  const root = fixture();
  put(root, 'packages/other/index.ts', "import { a } from '../a/index.ts';");
  git(root, 'add', 'packages/other/index.ts');
  assert.throws(() => render(root), /unregistered import packages\/other -> packages\/a/);
});

test('two branches that each add a new module merge cleanly one after the other without generated-file conflicts', () => {
  const root = fixture();
  const commit = (message: string) => {
    git(root, 'add', '.');
    git(root, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', message);
  };
  const register = (name: string) => {
    const lyr = record(parseJson(readFileSync(join(root, 'layers.json'), 'utf8')));
    const lyrPkgs = record(lyr['packages']);
    const entries = Object.fromEntries(
      [...Object.entries(lyrPkgs), [`packages/${name}`, 'shell'] as [string, unknown]].toSorted(([a], [b]) => a.localeCompare(b)),
    );
    put(root, 'layers.json', JSON.stringify({ order: lyr['order'], packages: entries }, null, 2) + '\n');
    const man = record(parseJson(readFileSync(join(root, artifacts), 'utf8')));
    const manEntries = record(man['entries']);
    const next = Object.fromEntries(
      [...Object.entries(manEntries), [`packages/${name}`, { bucket: 'check', shipsToClients: true }] as [string, unknown]]
        .toSorted(([a], [b]) => a.localeCompare(b)),
    );
    put(root, artifacts, JSON.stringify({ artifacts: man['artifacts'], entries: next }, null, 2) + '\n');
  };
  // Format base registries in sorted multi-line layout (matching real repo) with >= 4 entries so top/bottom inserts stay disjoint.
  put(root, 'packages/m/index.ts', 'export const m = 1;\n');
  const sortedLayers = {
    order: layers.order,
    packages: Object.fromEntries(
      [...Object.entries(layers.packages), ['packages/m', 'shell'] as [string, string]].toSorted(([a], [b]) => a.localeCompare(b)),
    ),
  };
  const sortedManifest = {
    artifacts: manifest.artifacts,
    entries: Object.fromEntries(
      [...Object.entries(manifest.entries), ['packages/m', { bucket: 'check', shipsToClients: true }] as [string, unknown]]
        .toSorted(([a], [b]) => a.localeCompare(b)),
    ),
  };
  put(root, 'layers.json', JSON.stringify(sortedLayers, null, 2) + '\n');
  put(root, artifacts, JSON.stringify(sortedManifest, null, 2) + '\n');
  inspect(root, 'write');
  checkOrWriteRepoMap(root, 'write');
  commit('base');
  const mainBranch = execFileSync('git', ['-C', root, 'branch', '--show-current'], { encoding: 'utf8' }).trim();

  // Branch A adds packages/aa-first (near top of sorted lists) without rewriting release-time ECOSYSTEM/site-facts.
  git(root, 'checkout', '-qb', 'branch-a', mainBranch);
  put(root, 'packages/aa-first/index.ts', '// First module\nexport const aa = 1;\n');
  register('aa-first');
  checkOrWriteRepoMap(root, 'write');
  commit('add aa-first');
  assert.equal(checkOrWriteRepoMap(root, 'check').ok, true);
  inspect(root, 'check-tree');

  // Branch B adds packages/zz-last (near bottom of sorted lists) from the same base.
  git(root, 'checkout', '-qb', 'branch-b', mainBranch);
  put(root, 'packages/zz-last/index.ts', '// Last module\nexport const zz = 2;\n');
  register('zz-last');
  checkOrWriteRepoMap(root, 'write');
  commit('add zz-last');
  assert.equal(checkOrWriteRepoMap(root, 'check').ok, true);
  inspect(root, 'check-tree');

  // Merge A then B into main: zero conflicts, REPO-MAP.md stays exact, --check-tree stays green.
  git(root, 'checkout', '-q', mainBranch);
  git(root, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'merge', '-q', '--no-edit', 'branch-a');
  git(root, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'merge', '-q', '--no-edit', 'branch-b');
  assert.equal(checkOrWriteRepoMap(root, 'check').ok, true);
  const map = readFileSync(join(root, 'REPO-MAP.md'), 'utf8');
  assert.match(map, /packages\/aa-first\/index\.ts/);
  assert.match(map, /packages\/zz-last\/index\.ts/);
  inspect(root, 'check-tree');

  // Tampering with committed ECOSYSTEM.json still fails --check-tree immediately.
  const goodEco = readFileSync(join(root, ecosystem), 'utf8');
  put(root, ecosystem, goodEco.replace('"components":5', '"components":99'));
  git(root, 'add', ecosystem);
  assert.throws(() => inspect(root, 'check-tree'), /inventorySha256 drift/);
  put(root, ecosystem, goodEco);
  git(root, 'add', ecosystem);

  // Release refreshes ECOSYSTEM.json, site-facts.json, AGENTS.md and passes strict --check.
  inspect(root, 'write');
  git(root, 'add', 'AGENTS.md', ecosystem, 'site-facts.json');
  inspect(root, 'check');
  assert.ok(readFileSync(join(root, ecosystem), 'utf8').includes('packages/aa-first'));
  assert.ok(readFileSync(join(root, ecosystem), 'utf8').includes('packages/zz-last'));
});

test('bin/siso.ts CLI verbs and bin/siso-bedrock-mcp.ts populate capabilities.cli and capabilities.mcp without body-edit churn', () => {
  const root = fixture();
  put(root, 'bin/siso.ts', [
    "const TOOLS = new Set(['bench', 'canary-trial']);",
    'export function main(verb: string) {',
    "  switch (verb) { case 'check': return 0; case 'ship': return 0; default: return 2; }",
    '}',
    '',
  ].join('\n'));
  put(root, 'bin/siso-bedrock-mcp.ts', '#!/usr/bin/env node\n');
  git(root, 'add', 'bin/siso.ts', 'bin/siso-bedrock-mcp.ts');
  const first = render(root);
  const info = inventory(first[ecosystem]);
  const counts = record(info['counts']);
  assert.equal(counts['capabilities.cli'], 4);
  assert.equal(counts['capabilities.mcp'], 1);
  assert.equal(counts['capabilities'], 9);
  const facts = record(parseJson(first['site-facts.json']));
  assert.equal(facts['siteUrl'], 'https://bedrock.sisolabs.space');
  const factCounts = Object.fromEntries(rows(facts['counts']).map((r) => [r['id'], r['value']]));
  assert.equal(factCounts['capabilities.cli'], 4);
  assert.equal(factCounts['capabilities.mcp'], 1);

  // Editing an implementation comment without adding/removing verbs leaves inputsSha256 stable.
  put(root, 'bin/siso.ts', readFileSync(join(root, 'bin/siso.ts'), 'utf8') + '// harmless comment\n');
  assert.equal(inventory(render(root)[ecosystem])['inputsSha256'], info['inputsSha256']);
});
