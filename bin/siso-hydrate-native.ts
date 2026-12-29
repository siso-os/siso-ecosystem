#!/usr/bin/env node
// Build or verify the platform-specific native tool cache and its SHA-256 manifest.
// SPDX-License-Identifier: MIT
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { sha256 } from '../packages/contract/contract.api.ts';
import { nativeTools, resolveNativeBinary, type NativeTool } from '../packages/host/native-bin.api.ts';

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
    const pins = new Map<string, string>();
    for (const tool of tools) {
      const cwd = resolve(import.meta.dirname, '../crates', tool);
      const target = join(stage, 'target', tool);
      execFileSync('cargo', ['build', '--release', '--locked', '--target-dir', target], { cwd, stdio: 'inherit' });
      const name = filename(tool);
      copyFileSync(join(target, 'release', tool), join(stage, name));
      pins.set(name, sha256(readFileSync(join(stage, name))));
    }
    const lines = existsSync(manifest) ? readFileSync(manifest, 'utf8').split(/\r?\n/) : [];
    const kept = lines.filter(line => line && !pins.has(line.replace(/^[a-f\d]{64}\s+\*?(?:\.\/)?/i, '')));
    for (const [name, hash] of pins) {
      renameSync(join(stage, name), join(dir, name));
      kept.push(hash + '  ' + name);
    }
    const next = join(stage, 'checksums.sha256');
    writeFileSync(next, kept.join('\n') + '\n');
    renameSync(next, manifest);
    return check(dir, tools);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

export function main(args: readonly string[]) {
  const { values } = parseArgs({ args: [...args], options: {
    check: { type: 'boolean' }, dir: { type: 'string' }, crate: { type: 'string' },
  } });
  const dir = resolve(values.dir ?? process.env['SISO_NATIVE_BIN_DIR'] ?? join(homedir(), '.cache/siso-ecosystem/bin'));
  if (values.check && values.crate !== undefined) throw new Error('--check verifies all crates');
  const tools = nativeTools.filter(tool => values.crate === undefined || values.crate === tool);
  if (!tools.length) throw new Error('Unknown native crate');
  return values.check ? check(dir, tools) : build(dir, tools);
}
if (import.meta.main) process.exitCode = main(process.argv.slice(2));
