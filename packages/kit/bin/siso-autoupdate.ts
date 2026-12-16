#!/usr/bin/env node
// siso-autoupdate: the fleet's self-check and fail-closed self-update (packages/kit/auto-update.ts).
//   siso-autoupdate.ts check [--repo DIR] [--upstream-version V] [--remote URL] [--min-free-gb N]   exit 0 up to date, 1 drift
//   siso-autoupdate.ts apply [--repo DIR] [--dry-run] [--verify-cmd "npm run verify"] [...check flags]
//     apply: clean tree only, lands on kit/vX.Y.Z, rolls back on a frozen path or a red verify; exit 0 ready to merge, 1 refused
// Prints JSON. Exit 2 on bad usage.
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { applyUpdate, checkUpdates } from '../auto-update.ts';
import type { UpdateOptions } from '../auto-update.ts';

export function main(argv: string[]): number {
  let parsed;
  try {
    parsed = parseArgs({ args: argv, allowPositionals: true, options: {
      repo: { type: 'string' }, 'upstream-version': { type: 'string' }, remote: { type: 'string' }, 'min-free-gb': { type: 'string' },
      'dry-run': { type: 'boolean' }, 'verify-cmd': { type: 'string' },
    } });
  } catch (e) { process.stderr.write(`siso-autoupdate: ${e instanceof Error ? e.message : String(e)}\n`); return 2; }
  const { values: v, positionals: [verb] } = parsed;
  if (verb !== 'check' && verb !== 'apply') { process.stderr.write('usage: siso-autoupdate <check|apply> [--repo DIR] [flags]\n'); return 2; }
  const opts: UpdateOptions = {
    ...(v['upstream-version'] === undefined ? {} : { upstreamVersion: v['upstream-version'] }),
    ...(v.remote === undefined ? {} : { remote: v.remote }),
    ...(v['min-free-gb'] === undefined ? {} : { minFreeGb: Number(v['min-free-gb']) }),
    ...(v['verify-cmd'] === undefined ? {} : { verifyCmd: v['verify-cmd'].split(' ').filter(Boolean) }),
    dryRun: v['dry-run'] === true,
  };
  const repo = resolve(v.repo ?? '.');
  const out = verb === 'check' ? checkUpdates(repo, opts) : applyUpdate(repo, opts);
  process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
  return ('upToDate' in out ? out.upToDate : out.ok) ? 0 : 1;
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2));
