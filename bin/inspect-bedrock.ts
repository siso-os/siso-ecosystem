#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Render from tracked files only. Each pass has its own tree so that the Labs walker cannot see local scratch files.
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { field, parseJson, sha256 } from '../packages/contract/contract.api.ts';
import { gitRead, safeRepoPath } from '../packages/host/index.ts';
import { encode, objectAt, outputs, project } from './inspect-bedrock/inventory.ts';

const template = 'bin/inspect-bedrock/agents.in.md';
const ecosystem = 'ECOSYSTEM.json';
const required = [template, ecosystem, 'layers.json', 'artifacts.manifest.json', 'package.json',
  'bin/inspect-bedrock.ts', 'bin/inspect-bedrock/inventory.ts', 'bin/bedrock-bench.ts'];
type Render = ReturnType<typeof project>;

function git(root: string, args: string[]): Buffer {
  const result = gitRead(root, args);
  if (result.status !== 0) throw new Error('missing Git input: ' + args.join(' '));
  return result.out;
}

function snapshot(root: string, tree: string) {
  const paths = new Set<string>();
  const inputs = new Map<string, string>();
  // Git's index lists paths in byte order. Include scanner inputs, recipes and their implementations.
  const records = git(root, ['ls-files', '--stage', '-z']).toString().split('\0');
  for (const record of records) {
    if (!record) continue;
    const match = /^(100644|100755) [a-f0-9]+ 0\t(.+)$/u.exec(record);
    const path = match?.[2];
    if (!path || !safeRepoPath(path) || paths.has(path.toLowerCase())) throw new Error('unsafe or duplicate Git path');
    paths.add(path.toLowerCase());
    if (!required.includes(path) && !path.startsWith('packages/') && !path.endsWith('.gitignore')) continue;
    const file = join(root, path);
    if (!lstatSync(file).isFile() || realpathSync(file) !== file) throw new Error('unsafe input ' + path);
    const bytes = readFileSync(file);
    const target = join(tree, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, bytes);
    const data = path === ecosystem ? encode(policyAt(tree)) : bytes;
    inputs.set(path, path + '\0' + match?.[1] + '\0' + sha256(data) + '\n');
  }
  for (const path of required) if (!inputs.has(path)) throw new Error('missing tracked input ' + path);
  return sha256([...inputs.values()].join(''));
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
    const digest = snapshot(realpathSync(root), tree);
    return project(tree, readFileSync(join(tree, template), 'utf8'), digest, policyAt(tree));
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

export function inspect(root: string, check: boolean): void {
  const first = render(root);
  const second = check ? render(root) : first;
  for (const path of outputs) {
    const file = join(root, path);
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (stat && !stat.isFile()) throw new Error('unsafe output ' + path);
    const raw = Buffer.from(first[path]);
    if (!check) {
      writeFileSync(file, raw);
      continue;
    }
    compare(path, raw, Buffer.from(second[path]));
    compare(path, raw, readFileSync(file));
    compare(path, raw, git(root, ['show', ':' + path]));
  }
}

if (import.meta.main) {
  const [mode = '--write', ...extra] = process.argv.slice(2);
  if (extra.length || (mode !== '--write' && mode !== '--check')) {
    throw new Error('usage: node bin/inspect-bedrock.ts [--write | --check]');
  }
  inspect(process.cwd(), mode === '--check');
}
