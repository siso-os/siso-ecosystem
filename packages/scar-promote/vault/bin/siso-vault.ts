#!/usr/bin/env node
// siso-vault: the Immortal Vault (`specs/`) command (Blueprint §3).
//   siso-vault.ts check  [--repo DIR] [--max-unenforced 0.1] [--json]   exit 0 clean, 1 on any error finding
//   siso-vault.ts ingest <audit.json> [--repo DIR]                     audit findings -> specs/scars/SCAR-<n>.json stubs
//   siso-vault.ts init   [--repo DIR]                                  creates VAULT.json, IMMORTAL-IDEAS.md, scars/
// Exit 2 on a usage error or an unreadable audit.
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { checkVault } from '../check.ts';
import { ingestAudit, initVault } from '../ingest.ts';

const USAGE = 'usage: siso-vault.ts check|ingest <audit.json>|init [--repo DIR] [--max-unenforced R] [--json]';

export function main(argv: readonly string[]): number {
  let parsed;
  try {
    parsed = parseArgs({
      args: [...argv], allowPositionals: true,
      options: { repo: { type: 'string' }, json: { type: 'boolean' }, 'max-unenforced': { type: 'string' } },
    });
  } catch (error) {
    console.error(`siso-vault: ${error instanceof Error ? error.message : String(error)}\n${USAGE}`);
    return 2;
  }
  const { values, positionals } = parsed;
  const repo = resolve(values.repo ?? '.');
  const [cmd, arg] = positionals;
  if (cmd === 'init') {
    const created = initVault(repo);
    console.log(created.length > 0 ? `siso-vault init: created ${created.join(', ')}` : 'siso-vault init: specs/ already initialised');
    return 0;
  }
  if (cmd === 'ingest') {
    if (arg === undefined || !existsSync(arg)) {
      console.error(`siso-vault ingest: no audit file ${arg ?? '(none)'}\n${USAGE}`);
      return 2;
    }
    try {
      const r = ingestAudit(repo, resolve(arg));
      console.log(`siso-vault ingest: ${r.written.length} scar stub(s) written, ${r.skipped.length} already ingested`);
      for (const w of r.written) console.log(`  ${w}  (UNENFORCED until it has a guard and bad/good fixtures)`);
      return 0;
    } catch (error) {
      console.error(`siso-vault ingest: ${error instanceof Error ? error.message : String(error)}`);
      return 2;
    }
  }
  if (cmd !== 'check') {
    console.error(USAGE);
    return 2;
  }
  const max = values['max-unenforced'] === undefined ? undefined : Number(values['max-unenforced']);
  if (max !== undefined && !(max >= 0 && max <= 1)) {
    console.error('siso-vault check: --max-unenforced takes a ratio in [0, 1]');
    return 2;
  }
  const report = checkVault(repo, max === undefined ? {} : { maxUnenforcedRatio: max });
  if (values.json === true) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    for (const f of report.findings) console.log(`${f.severity === 'info' ? 'info ' : 'error'} ${f.rule}  ${f.path}  ${f.message}`);
    const s = report.stats;
    console.log(`siso-vault check: ${report.ok ? 'PASS' : 'FAIL'}  ideas ${s.ideas} (${s.ideasUnenforced} unenforced)  scars ${s.scars}`
      + ` (${s.scarsUnenforced} stubs)  unenforced ${(s.unenforcedRatio * 100).toFixed(1)}%  obligations open ${s.obligationsOpen}`);
  }
  return report.ok ? 0 : 1;
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2));
