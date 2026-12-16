#!/usr/bin/env node
// siso-locks: the enforcement, workflow and lint locks over one repo.
//   siso-locks.ts [--repo .] [--workflow .github/workflows/verify.yml] [--oxlint packages/lint/oxlint.json] [--json]
// Prints each finding as file:line, rule, message, Fix and See. Exit 0: every lock holds. 1: a lock is broken. 2: usage.
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { formatV2Finding as formatFinding } from '../../gates/index.ts';
import { checkLocks } from '../enforcement-locks.ts';

export function main(argv: readonly string[]): number {
  let values;
  try {
    ({ values } = parseArgs({ args: [...argv], options: { repo: { type: 'string', default: '.' }, workflow: { type: 'string' }, oxlint: { type: 'string' }, json: { type: 'boolean', default: false } } }));
  } catch (error) {
    process.stderr.write(`siso-locks: ${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }
  const findings = checkLocks(resolve(values.repo), {
    ...(values.workflow === undefined ? {} : { workflow: values.workflow }),
    ...(values.oxlint === undefined ? {} : { oxlint: values.oxlint }),
  });
  if (values.json) process.stdout.write(`${JSON.stringify({ ok: findings.length === 0, findings }, null, 2)}\n`);
  else {
    for (const f of findings) process.stdout.write(`${formatFinding(f)}\n`);
    process.stdout.write(`siso-locks: ${findings.length === 0 ? 'every lock holds' : `${findings.length} broken lock(s)`}\n`);
  }
  return findings.length === 0 ? 0 : 1;
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2));
