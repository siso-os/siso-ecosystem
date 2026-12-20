// siso-scar-guards: run every `.test.ts` machineGuard SCARS.json names, so a scar's guard is executed, not just present.
//   siso-scar-guards.ts [--repo DIR] [--json]
// Exit 0 = every guard ran >= 1 test and all passed (or SCARS.json names no .test.ts guard), 1 = a guard failed,
// skipped, registered nothing, is missing or none executed, 2 = usage.
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { runScarGuardTests } from '../repo-vaccines.ts';

const USAGE = 'usage: siso-scar-guards.ts [--repo DIR] [--json]';

/** The parsed flags, or the parse error's message. */
function flags(argv: readonly string[]): { readonly repo?: string; readonly json?: boolean } | string {
  try { return parseArgs({ args: [...argv], options: { repo: { type: 'string' }, json: { type: 'boolean' } } }).values; } catch (e) { return String(e); }
}

export function scarGuardsMain(argv: readonly string[]): number {
  const values = flags(argv);
  if (typeof values === 'string') { process.stderr.write(`siso-scar-guards: ${values}\n${USAGE}\n`); return 2; }
  const report = runScarGuardTests(resolve(values.repo ?? '.'));
  const rows = report.rows.map((r) => `${r.ok ? 'PASS' : 'FAIL'} ${r.guard} (${r.scars.join(', ')}): ${r.detail}`);
  const summary = `${report.ok ? 'PASS' : 'FAIL'} scar guards: ${String(report.executed)}/${String(report.guards)} executed`;
  process.stdout.write(`${values.json === true ? JSON.stringify(report, null, 2) : [...rows, summary].join('\n')}\n`);
  return report.ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) process.exitCode = scarGuardsMain(process.argv.slice(2));
