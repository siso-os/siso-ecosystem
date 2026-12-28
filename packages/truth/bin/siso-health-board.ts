#!/usr/bin/env node
// siso-health-board: every check of a project on one board, each under its own time limit.
//   siso health-board --config FILE [--repo DIR] [--html FILE] [--jobs N] [--json]
// FILE: { "checks": [{ "name": "tests", "run": "npm test", "limitMs": 60000, "saw": "(\\d+) files checked" }] }
// "saw" is a pattern whose first group counts what the check looked at; node's own test summary is read without it.
// The run lines come from the settings file and go to a shell: use only a settings file the project owns.
// Exit 0 = GREEN, 1 = RED (something failed or ran over), 2 = UNPROVEN (something was not measured) or usage.
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { parseJson } from '../../contract/contract.api.ts';
import { boardHtml, boardStatus, readChecks, runBoard } from '../health-board.ts';

async function main(argv: readonly string[]): Promise<number> {
  const { values } = parseArgs({
    args: [...argv],
    options: { config: { type: 'string' }, repo: { type: 'string' }, html: { type: 'string' }, jobs: { type: 'string' }, json: { type: 'boolean' } },
  });
  if (values.config === undefined) {
    process.stderr.write('usage: siso health-board --config FILE [--repo DIR] [--html FILE] [--jobs N] [--json]\n');
    return 2;
  }
  const checks = readChecks(parseJson(readFileSync(values.config, 'utf8')));
  if (typeof checks === 'string') {
    process.stderr.write(`health-board: ${checks}\n`);
    return 2;
  }
  const rows = await runBoard(checks, resolve(values.repo ?? '.'), Number(values.jobs ?? 4));
  const status = boardStatus(rows);
  if (values.html !== undefined) writeFileSync(values.html, boardHtml(rows, new Date().toISOString()));
  if (values.json) process.stdout.write(`${JSON.stringify({ status, rows }, null, 2)}\n`);
  else {
    for (const r of rows) process.stdout.write(`${r.verdict.padEnd(12)} ${r.name}: ${r.why} (${(r.ms / 1000).toFixed(1)}s)\n`);
    process.stdout.write(`health-board: ${status}, ${rows.filter((r) => r.verdict === 'pass').length} of ${rows.length} checks passed\n`);
  }
  if (status === 'GREEN') return 0;
  return status === 'RED' ? 1 : 2;
}

process.exitCode = await main(process.argv.slice(2));
