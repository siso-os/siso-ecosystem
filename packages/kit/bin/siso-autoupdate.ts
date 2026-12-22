#!/usr/bin/env node
// siso-autoupdate: check a client's kit.lock against the published kit (packages/kit/auto-update.ts).
//   siso-autoupdate.ts check [--repo DIR] [--upstream-version V] [--remote URL] [--min-free-gb N]   exit 0 up to date, 1 drift
// Prints JSON. Exit 2 on bad usage. Use `siso deliver` to upgrade a client.
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { checkUpdates, type UpdateOptions } from '../auto-update.ts';

export function main(argv: string[]): number {
  let parsed;
  try {
    parsed = parseArgs({ args: argv, allowPositionals: true, options: {
      repo: { type: 'string' }, 'upstream-version': { type: 'string' }, remote: { type: 'string' }, 'min-free-gb': { type: 'string' },
    } });
  } catch (e) { process.stderr.write(`siso-autoupdate: ${e instanceof Error ? e.message : String(e)}\n`); return 2; }
  const { values: v, positionals: [verb] } = parsed;
  if (verb !== 'check') { process.stderr.write('usage: siso-autoupdate check [--repo DIR] [flags]\n'); return 2; }
  const opts: UpdateOptions = {
    ...(v['upstream-version'] === undefined ? {} : { upstreamVersion: v['upstream-version'] }),
    ...(v.remote === undefined ? {} : { remote: v.remote }),
    ...(v['min-free-gb'] === undefined ? {} : { minFreeGb: Number(v['min-free-gb']) }),
  };
  const out = checkUpdates(resolve(v.repo ?? '.'), opts);
  process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
  return out.upToDate ? 0 : 1;
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2));
