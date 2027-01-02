// SPDX-License-Identifier: MIT
// Project the existing Labs import graph and the two registries onto inspection/1.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { must } from '../../packages/contract/index.ts';
import { field, isRecord, parseStrictJson, sha256 } from '../../packages/contract/contract.api.ts';
import { canonicalJson } from '../../packages/contract/reliability.api.ts';
import { scanRepo, type Scan } from '../../packages/knowledge/labs-gen/labs-gen.api.ts';

export const outputs = ['AGENTS.md', 'ECOSYSTEM.json', 'site-facts.json'] as const;
export const encode = (value: unknown): string => canonicalJson(value) + '\n';
const artifacts = 'artifacts.manifest.json';
const ref = (path: string, pointer: string | null = null, line = 1) => ({ path, pointer, line });

/** Extract sorted CLI subcommand verbs (with 1-based line numbers) from `bin/siso.ts`. */
export function cliCommandsOf(source: string): Array<{ readonly verb: string; readonly line: number }> {
  const found = new Map<string, number>();
  const lineAt = (index: number): number => source.slice(0, index).split('\n').length;
  for (const m of source.matchAll(/\bcase\s+['"]([\w-]+)['"]\s*:/g)) {
    const verb = m[1];
    if (verb && !found.has(verb)) found.set(verb, lineAt(m.index));
  }
  const toolsMatch = /\bTOOLS[^=]*=\s*new Set\(\[([^\]]*)\]/.exec(source);
  if (toolsMatch && toolsMatch[1] !== undefined) {
    const base = toolsMatch.index + toolsMatch[0].indexOf(toolsMatch[1]);
    for (const m of toolsMatch[1].matchAll(/['"]([\w-]+)['"]/g)) {
      const verb = m[1];
      if (verb && !found.has(verb)) found.set(verb, lineAt(base + m.index));
    }
  }
  return [...found.entries()]
    .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([verb, line]) => ({ verb, line }));
}

export function objectAt(root: string, path: string) {
  const value = must(parseStrictJson(readFileSync(join(root, path), 'utf8')));
  if (!isRecord(value)) throw new Error(`invalid ${path}`);
  return value;
}

function registry(scan: Scan, entries: unknown) {
  if (!isRecord(entries) || !Object.keys(entries).length) throw new Error('missing artifact entries');
  const paths = new Set([...Object.keys(scan.layers.packages), ...Object.keys(entries)]);
  return [...paths].toSorted().map((path) => {
    if (!/^(packs|packages)\/[a-z][a-z0-9._-]*$/.test(path)) throw new Error(`invalid component ${path}`);
    const layer = scan.layers.packages[path] ?? null;
    const id = path.replace('/', '.');
    const key = path.replace('/', '~1');
    const row = entries[path];
    if (row === undefined) {
      return { id, path, layer, bucket: null, ships: null, evidence: ref('layers.json', '/packages/' + key) };
    }
    if (!isRecord(row) || typeof row['bucket'] !== 'string' || typeof row['shipsToClients'] !== 'boolean') {
      throw new Error(`invalid artifact ${path}`);
    }
    return { id, path, layer, bucket: row['bucket'], ships: row['shipsToClients'], evidence: ref(artifacts, '/entries/' + key) };
  });
}

type Components = ReturnType<typeof registry>;

function graph(scan: Scan, components: Components) {
  const byPath = new Map(components.map((c) => [c.path, 'bedrock/' + c.id]));
  const edges = new Map<string, { from: string; to: string; kind: string; evidence: ReturnType<typeof ref> }>();
  function add(a: string, b: string, kind: string, evidence: ReturnType<typeof ref>): void {
    const from = byPath.get(a), to = byPath.get(b);
    if (!from || !to) throw new Error(`unregistered import ${a} -> ${b}`);
    if (from !== to) edges.set([from, to, kind].join('\0'), { from, to, kind, evidence });
  }
  // Layers permit dependencies on the same or earlier layers. Unknown layers have no declared edges.
  const layered = components.filter((c) => c.layer !== null);
  const rank = (c: Components[number]) => scan.layers.order.indexOf(c.layer ?? '');
  for (const a of layered) {
    for (const b of layered) {
      if (rank(b) <= rank(a)) add(a.path, b.path, 'allows', ref('layers.json', '/order'));
    }
  }
  // A nested package.json still belongs to its registry component.
  const owner = (module: string) => module.split('/').slice(0, 2).join('/');
  for (const e of scan.edges) add(owner(e.fromModule), owner(e.toModule), 'imports', ref(e.from, null, e.line));
  return [...edges.entries()].toSorted(([a], [b]) => a < b ? -1 : 1).map(([, edge]) => edge);
}

function boot(template: string, components: Components) {
  const packages = components.filter((c) => c.path.startsWith('packages/')).map((c) => '`' + c.path.slice(9) + '`');
  const text = template.replace('{{packages}}', packages.join(' '));
  const bytes = Buffer.byteLength(text);
  if (bytes === 0 || bytes > 4096) throw new Error(`boot-bytes: ${bytes}`);
  return { text, bytes };
}

function inventory(root: string, template: string, inputs: string) {
  const scan = scanRepo(root);
  const manifest = objectAt(root, artifacts);
  const source = field(field(manifest['artifacts'], 'bedrock-check'), 'repo');
  const components = registry(scan, manifest['entries']);
  if (source !== 'siso-os/siso-ecosystem') throw new Error('invalid Bedrock source');
  const agents = boot(template, components);
  const edges = graph(scan, components);
  const inputsSha256 = sha256(inputs + encode(edges.filter((e) => e.kind === 'imports')));
  const sources = [{ id: 'bedrock', kind: 'local', repo: source, pin: null, license: 'MIT',
    into: components.map((c) => c.path), evidence: ref(artifacts, '/artifacts/bedrock-check/repo') }];
  const sisoPath = join(root, 'bin/siso.ts');
  const cliCapabilities = existsSync(sisoPath)
    ? cliCommandsOf(readFileSync(sisoPath, 'utf8')).map(({ verb, line }) => ({
      kind: 'cli', id: 'cli.' + verb, owner: 'bin/siso.ts', mode: 'cli', evidence: ref('bin/siso.ts', null, line),
    }))
    : [];
  const mcpPath = join(root, 'bin/siso-bedrock-mcp.ts');
  const mcpCapabilities = existsSync(mcpPath)
    ? [{ kind: 'mcp', id: 'mcp.siso-bedrock-mcp', owner: 'bin/siso-bedrock-mcp.ts', mode: 'stdio', evidence: ref('bin/siso-bedrock-mcp.ts') }]
    : [];
  const componentCapabilities = components.map(({ id, bucket, evidence }) => ({
    kind: bucket === 'parts' ? 'part' : 'unit', id, owner: id, mode: 'unknown', evidence,
  })).toSorted((a, b) => Number(a.kind === 'unit') - Number(b.kind === 'unit'));
  const capabilities = [...cliCapabilities, ...mcpCapabilities, ...componentCapabilities];
  const checks = [
    { id: 'inspection', argv: ['node', 'bin/inspect-bedrock.ts', '--check'], evidence: ref('bin/inspect-bedrock.ts') },
    { id: 'verify', argv: ['npm', 'run', 'verify'], evidence: ref('package.json', '/scripts/verify') },
  ];
  const benchmarks = [{ id: 'readiness', argv: ['node', 'bin/bedrock-bench.ts', '.', '--fast', '--json'],
    unit: 'score', direction: 'higher', receipt: null, maxAgeDays: 14, evidence: ref('bin/bedrock-bench.ts') }];
  const kinds = ['cli', 'hook', 'mcp', 'part', 'shelf', 'skill', 'unit'];
  const counts = { components: components.length, edges: edges.length, sources: sources.length, checks: checks.length,
    benchmarks: benchmarks.length, capabilities: capabilities.length,
    ...Object.fromEntries(kinds.map((kind) => ['capabilities.' + kind, capabilities.filter((c) => c.kind === kind).length])) };
  const inspection = { schema: 'siso.inspection/1', id: 'bedrock', domain: 'bedrock', repository: 'siso-os/bedrock',
    source, root: null, visibility: 'public', status: 'verified', inputsSha256, boot_bytes: agents.bytes,
    components, edges, sources, capabilities, checks, benchmarks, outputs, counts, receipts: {} };
  return { agents, inspection };
}

export function project(root: string, template: string, inputs: string, policy: Record<string, unknown>) {
  const { agents, inspection } = inventory(root, template, inputs);
  const raw = encode(inspection);
  // Preserve policy order (including the ordered roles) and its inline string lists.
  const prefix = JSON.stringify(policy, null, 2).replace(/\[\n(?: +".*",?\n)+ +\]/g, (list) =>
    list.replace(/\n +/g, '').replaceAll('","', '", "')).slice(0, -2);
  const ecosystem = prefix + ',\n  "inspection": ' + raw + '}\n';
  const line = prefix.split('\n').length + 1;
  const pkg = objectAt(root, 'package.json');
  if (pkg['license'] !== 'MIT' || typeof pkg['version'] !== 'string' || !field(pkg['scripts'], 'verify')) {
    throw new Error('invalid package metadata or verify script');
  }
  const facts = { schema: 'siso.site-facts/2', id: inspection.id, domain: inspection.domain, inputsSha256: inspection.inputsSha256,
    inventorySha256: sha256(raw), license: pkg['license'], version: pkg['version'], siteUrl: 'https://bedrock.sisolabs.space', demoUrl: null,
    docsUrl: 'https://github.com/siso-os/siso-ecosystem#readme',
    counts: Object.entries(inspection.counts).toSorted(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([id, value]) => ({
      id, value, rule: id, evidence: ref('ECOSYSTEM.json', '/inspection/counts/' + id, line),
    })),
    results: inspection.benchmarks.map(({ id, unit, evidence }) => ({ id, unit, evidence, status: 'unavailable',
      value: null, receipt: null, sha256: null, measuredInputsSha256: null, measuredAt: null })),
  };
  return { 'AGENTS.md': agents.text, 'ECOSYSTEM.json': ecosystem, 'site-facts.json': encode(facts) };
}
