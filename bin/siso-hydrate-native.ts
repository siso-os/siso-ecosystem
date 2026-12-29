#!/usr/bin/env node
// Build or verify the platform-specific native tool cache and its SHA-256 manifest. --status says which of the scanners' tools this
// machine would really run, and why not for the others; it is red when one is there and broken.
// SPDX-License-Identifier: MIT
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { sha256, writeFileWhole } from '../packages/contract/contract.api.ts';
import { nativeTools, resolveNativeBinary, type NativeTool } from '../packages/host/native-bin.api.ts';
import { probeNativeCapabilities } from '../packages/scan/index.ts';

const filename = (tool: NativeTool) => `${tool}-${process.platform}-${process.arch}`;

function check(dir: string, tools: readonly NativeTool[]) {
  let status = 0;
  for (const tool of tools) {
    try {
      if (!existsSync(join(dir, 'checksums.sha256'))) throw new Error('missing checksums.sha256');
      resolveNativeBinary(tool, { binary: join(dir, filename(tool)) });
    } catch (error) {
      process.stderr.write(`${tool}: ${String(error)}\n`);
      status = 1;
    }
  }
  return status;
}

function build(dir: string, tools: readonly NativeTool[]) {
  mkdirSync(dir, { recursive: true });
  const stage = mkdtempSync(join(dir, '.hydrate-'));
  const manifest = join(dir, 'checksums.sha256');
  try {
    const binaries = new Map<string, string>();
    for (const tool of tools) {
      const cwd = resolve(import.meta.dirname, '../crates', tool);
      const target = join(stage, 'target', tool);
      execFileSync('cargo', ['build', '--release', '--locked', '--target-dir', target], { cwd, stdio: 'inherit' });
      binaries.set(filename(tool), join(target, 'release', tool));
    }
    const lines = existsSync(manifest) ? readFileSync(manifest, 'utf8').split(/\r?\n/) : [];
    const kept = lines.filter(line => line && !binaries.has(line.replace(/^[a-f\d]{64}\s+\*?(?:\.\/)?/i, '')));
    for (const [name, path] of binaries) {
      const bytes = readFileSync(path);
      writeFileWhole(join(dir, name), bytes, { mode: 0o755 });
      kept.push(sha256(bytes) + '  ' + name);
    }
    writeFileWhole(manifest, kept.join('\n') + '\n');
    return check(dir, tools);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

function tellStatus(dir: string | undefined): number {
  const all = probeNativeCapabilities(dir === undefined ? {} : { env: { ...process.env, SISO_NATIVE_BIN_DIR: resolve(dir) } });
  for (const c of all) {
    const how = c.state === 'ready' ? `${c.at.path} (${c.at.trust}, version ${c.at.version ?? 'not told'})` : c.reason;
    process.stdout.write(`${c.state} ${c.tool}: ${how}\n`);
  }
  return all.some((c) => c.state === 'broken') ? 1 : 0;
}

export function main(args: readonly string[]) {
  const { values } = parseArgs({ args: [...args], options: {
    check: { type: 'boolean' }, status: { type: 'boolean' }, dir: { type: 'string' }, crate: { type: 'string' },
  } });
  if (values.status) return tellStatus(values.dir);
  const dir = resolve(values.dir ?? process.env['SISO_NATIVE_BIN_DIR'] ?? join(homedir(), '.cache/siso-ecosystem/bin'));
  if (values.check && values.crate !== undefined) throw new Error('--check verifies all crates');
  const tools = nativeTools.filter(tool => values.crate === undefined || values.crate === tool);
  if (!tools.length) throw new Error('Unknown native crate');
  return values.check ? check(dir, tools) : build(dir, tools);
}
if (import.meta.main) process.exitCode = main(process.argv.slice(2));
