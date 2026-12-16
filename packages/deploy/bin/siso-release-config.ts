#!/usr/bin/env node
// siso-release-config: check release-config artifacts before they ship.
//   siso-release-config.ts --check <file|dir>...   every .json artifact must load fresh through loadReleaseConfig
// A runtime config is untrusted input (Cloudflare, 18 Nov and 5 Dec 2025): oversized, duplicate, empty or malformed
// artifacts are refused here, in CI, so the loader's last-known-good fallback is the second line, not the first.
// Exit: 0 every artifact loads, 1 an artifact would fall back to last-known-good, 2 bad usage.
import { readdirSync, readFileSync, statSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadReleaseConfig } from '../release-gate.ts';

export function checkArtifacts(paths: readonly string[]): Array<{ file: string; problem: string }> {
  const files = paths.flatMap((p) => (statSync(p).isDirectory() ? readdirSync(p).filter((f) => f.endsWith('.json')).toSorted().map((f) => join(p, f)) : [p]));
  return files.flatMap((file) => {
    const r = loadReleaseConfig(readFileSync(file, 'utf8'));
    return r.source === 'fresh' ? [] : [{ file, problem: r.problem ?? 'refused' }];
  });
}

function main(argv: readonly string[]): number {
  const [flag, ...paths] = argv;
  if (flag !== '--check' || paths.length === 0) {
    console.error('usage: siso-release-config.ts --check <file|dir>...');
    return 2;
  }
  const bad = checkArtifacts(paths);
  for (const b of bad) console.log(`FAIL ${b.file}: ${b.problem}`);
  console.log(bad.length ? `release config: ${bad.length} artifact(s) refused` : 'release config: every artifact loads');
  return bad.length ? 1 : 0;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) process.exitCode = main(process.argv.slice(2));
