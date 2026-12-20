#!/usr/bin/env node
// siso-scar-guards: run every `.test.ts` machineGuard SCARS.json names, so a scar's guard is executed, not just present.
//   siso-scar-guards.ts [--repo DIR] [--json]
// Exit 0 = every guard ran >= 1 test and all passed (or SCARS.json names no .test.ts guard), 1 = a guard failed,
// skipped, registered nothing, is missing or none executed, 2 = usage.
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { runScarGuardTests } from '../repo-vaccines.ts';

export function scarGuardsMain(argv: readonly string[]): number {
  let values: { repo?: string; json?: boolean };
  try {
    ({ values } = parseArgs({ args: [...argv], options: { repo: { type: 'string' }, json: { type: 'boolean' } } }));
  } catch (e) {
    process.stderr.write(`siso-scar-guards: ${e instanceof Error ? e.message : String(e)}\nusage: siso-scar-guards.ts [--repo DIR] [--json]\n`);
    return 2;
  }
  const report = runScarGuardTests(resolve(values.repo ?? '.'));
  if (values.json) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  else {
    for (const r of report.rows) process.stdout.write(`${r.ok ? 'PASS' : 'FAIL'} ${r.guard} (${r.scars.join(', ')}): ${r.detail}\n`);
    process.stdout.write(`${report.ok ? 'PASS' : 'FAIL'} scar guards: ${String(report.executed)}/${String(report.guards)} executed\n`);
  }
  return report.ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) process.exitCode = scarGuardsMain(process.argv.slice(2));
