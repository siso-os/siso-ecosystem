#!/usr/bin/env node
// siso-kit: stamp a repo that checks itself from commit #1, keep it in step with the kit, and check it.
//   siso-kit.ts init <dir> --name <name> [--role client|pack|data|source|core] [--live-hosts h1,h2] [--trunks b1,b2] [--owners @org/team]
//     [--skills a,b] [--no-git]
//   siso-kit.ts sync <dir> [--force] [--skills a,b]   |   doctor <dir> [--json]   |   typecheck <dir>   |   verify <dir>
//   siso-kit.ts skill [name]   print a kit skill for this repo, or list them (`node .agents/siso-kit.ts skill <name>` in a stamped repo)
//   siso-kit.ts strict-test-assert <dir> -- <node --test args>   |   prove <dir> mint|check [--verify-live]
//   siso-kit.ts crater --manifest <path> --base <dir> --candidate <dir> [--with-archetypes] [--json] [--fail-fast]
//   siso-kit.ts lifecycle [--repo <dir>] [--flags <path>] [--forks <path>] [--eol <path>] [--now <iso>] [--json]
// The logic is packages/kit (kit.ts: the stamp, doctor and verify; laws.ts: the five federated laws).
// Exit 0 green, 1 red, 2 usage.
import { runCraterCli } from '../packages/kit/crater.api.ts';
import { main as kitMain } from '../packages/kit/index.ts';
import { runLifecycleCli } from '../packages/kit/lifecycle.api.ts';

export { BOOT_FILES, checkLaws, LIMITS, repoFiles, ROLES, shardOf } from '../packages/kit/index.ts';

export async function main(argv: readonly string[]): Promise<number> {
  if (argv[0] === 'crater') return runCraterCli(argv.slice(1));
  if (argv[0] === 'lifecycle') return runLifecycleCli(argv.slice(1));
  return kitMain(argv);
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
