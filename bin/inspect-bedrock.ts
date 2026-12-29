#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Render from tracked files only. Each pass has its own tree so that the Labs walker cannot see local scratch files.
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { field, isRecord, parseJson, sha256 } from '../packages/contract/contract.api.ts';
import { gitRead, safeRepoPath } from '../packages/host/index.ts';
import { cliCommandsOf, encode, objectAt, outputs, project } from './inspect-bedrock/inventory.ts';

const template = 'bin/inspect-bedrock/agents.in.md';
const ecosystem = 'ECOSYSTEM.json';
const required = [template, ecosystem, 'layers.json', 'artifacts.manifest.json', 'package.json',
  'bin/inspect-bedrock.ts', 'bin/inspect-bedrock/inventory.ts', 'bin/bedrock-bench.ts'];
const optional = new Set(['bin/siso.ts', 'bin/siso-bedrock-mcp.ts']);
type Render = ReturnType<typeof project>;

function git(root: string, args: string[]): Buffer {
  const result = gitRead(root, args);
  if (result.status !== 0) throw new Error('missing Git input: ' + args.join(' '));
  return result.out;
}

function snapshot(root: string, tree: string) {
  const paths = new Set<string>();
  const inputs = new Map<string, string>();
  // Git's index lists paths in byte order. Copy what the scanner walks; digest what the inventory reads of the root files.
  const records = git(root, ['ls-files', '--stage', '-z']).toString().split('\0');
  for (const record of records) {
    if (!record) continue;
    const match = /^(100644|100755) [a-f0-9]+ 0\t(.+)$/u.exec(record);
    const path = match?.[2];
    if (!path || !safeRepoPath(path) || paths.has(path.toLowerCase())) throw new Error('unsafe or duplicate Git path');
    paths.add(path.toLowerCase());
    if (!required.includes(path) && !optional.has(path) && !path.startsWith('packages/') && !path.endsWith('.gitignore')) continue;
    const file = join(root, path);
    if (!lstatSync(file).isFile() || realpathSync(file) !== file) throw new Error('unsafe input ' + path);
    const bytes = readFileSync(file);
    const target = join(tree, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, bytes);
    if (required.includes(path) || optional.has(path)) {
      inputs.set(path, path + '\0' + match?.[1] + '\0' + sha256(factsOf(path, tree, bytes)) + '\n');
    }
  }
  for (const path of required) if (!inputs.has(path)) throw new Error('missing tracked input ' + path);
  return [...inputs.values()].join('');
}

/** What the inventory reads of a root file. The digest is committed, so a byte it covers but never reads makes any two changes conflict:
 * the version is site-facts.json's own field, and of the bench only the path is cited. Source files count through their imports. */
function factsOf(path: string, tree: string, bytes: Buffer): string | Buffer {
  if (path === ecosystem) return encode(policyAt(tree));
  if (path === 'bin/bedrock-bench.ts' || path === 'bin/siso-bedrock-mcp.ts') return '';
  if (path === 'bin/siso.ts') return encode(cliCommandsOf(bytes.toString('utf8')).map((c) => c.verb));
  if (path !== 'package.json') return bytes;
  const pkg = objectAt(tree, path);
  return encode({ license: pkg['license'] ?? null, verify: field(pkg['scripts'], 'verify') ?? null });
}

function policyAt(tree: string) {
  const policy = objectAt(tree, ecosystem);
  if (policy['schema'] !== 'siso.ecosystem/1') throw new Error('invalid ecosystem policy');
  delete policy['inspection'];
  return policy;
}

export function render(root: string): Render {
  const tree = mkdtempSync(join(tmpdir(), 'bedrock-inspection-'));
  try {
    const inputs = snapshot(realpathSync(root), tree);
    return project(tree, readFileSync(join(tree, template), 'utf8'), inputs, policyAt(tree));
  } finally {
    rmSync(tree, { recursive: true, force: true });
  }
}

function componentPaths(bytes: Buffer): string[] {
  const rows = field(field(parseJson(bytes.toString()), 'inspection'), 'components');
  return Array.isArray(rows) ? rows.map((row) => String(field(row, 'path'))) : [];
}

export function compare(path: string, expected: Buffer, actual: Buffer): void {
  if (expected.equals(actual)) return;
  const found = path === ecosystem ? new Set(componentPaths(actual)) : new Set<string>();
  const missing = path === ecosystem ? componentPaths(expected).filter((p) => !found.has(p)) : [];
  let line = 1;
  for (let i = 0; i < expected.length && expected[i] === actual[i]; i++) {
    if (expected[i] === 10) line++;
  }
  throw new Error(`${path}:${line} drift${missing.map((p) => ' missing ' + p).join('')}`
    + ` expected ${sha256(expected)}, got ${sha256(actual)}. Run node bin/inspect-bedrock.ts and stage the outputs.`);
}

export type InspectMode = 'write' | 'check' | 'check-tree';

function checkCommittedConsistency(root: string): void {
  for (const path of outputs) {
    const file = join(root, path);
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (!stat || !stat.isFile()) throw new Error('missing or unsafe output ' + path);
    compare(path, readFileSync(file), git(root, ['show', ':' + path]));
  }
  const agents = readFileSync(join(root, 'AGENTS.md'));
  if (agents.byteLength === 0 || agents.byteLength > 4096) throw new Error(`boot-bytes: ${agents.byteLength}`);
  const eco = objectAt(root, ecosystem);
  const ins = eco['inspection'];
  if (eco['schema'] !== 'siso.ecosystem/1' || !isRecord(ins) || ins['schema'] !== 'siso.inspection/1') {
    throw new Error('ECOSYSTEM.json: invalid schema or inspection');
  }
  if (ins['boot_bytes'] !== agents.byteLength) {
    throw new Error(`ECOSYSTEM.json: boot_bytes ${String(ins['boot_bytes'])} does not match AGENTS.md (${agents.byteLength})`);
  }
  const facts = objectAt(root, 'site-facts.json');
  if (facts['schema'] !== 'siso.site-facts/2') throw new Error('site-facts.json: invalid schema');
  const expectedInv = sha256(encode(ins));
  if (facts['inventorySha256'] !== expectedInv) {
    throw new Error(`site-facts.json: inventorySha256 drift (expected ${expectedInv}, got ${String(facts['inventorySha256'])})`);
  }
  if (facts['inputsSha256'] !== ins['inputsSha256']) {
    throw new Error('site-facts.json: inputsSha256 does not match ECOSYSTEM.json');
  }
}

export function inspect(root: string, modeOrCheck: InspectMode | boolean): void {
  const mode: InspectMode = typeof modeOrCheck === 'boolean' ? (modeOrCheck ? 'check' : 'write') : modeOrCheck;
  const first = render(root);
  const second = mode === 'write' ? first : render(root);
  if (mode === 'check-tree') {
    for (const path of outputs) compare(path, Buffer.from(first[path]), Buffer.from(second[path]));
    checkCommittedConsistency(root);
    return;
  }
  for (const path of outputs) {
    const file = join(root, path);
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (stat && !stat.isFile()) throw new Error('unsafe output ' + path);
    const raw = Buffer.from(first[path]);
    if (mode === 'write') {
      writeFileSync(file, raw);
      continue;
    }
    compare(path, raw, Buffer.from(second[path]));
    compare(path, raw, readFileSync(file));
    compare(path, raw, git(root, ['show', ':' + path]));
  }
}

if (import.meta.main) {
  const [arg = '--write', ...extra] = process.argv.slice(2);
  const mode: InspectMode | null = arg === '--write' ? 'write' : arg === '--check' ? 'check' : arg === '--check-tree' ? 'check-tree' : null;
  if (extra.length || mode === null) {
    throw new Error('usage: node bin/inspect-bedrock.ts [--write | --check | --check-tree]');
  }
  inspect(process.cwd(), mode);
}
