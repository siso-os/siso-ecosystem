#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// siso security: the scorecard of a repo, or the CycloneDX list of what it installs. Exit: 0 nothing found, 1 found, 2 cannot tell.
import { readFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { isRecord, parseJson } from '../../contract/contract.api.ts';
import type { Scorecard } from '../index.ts';
import { LOCKFILE, openRepo, readLock, runSecurityAudit, toCycloneDx } from '../index.ts';

const USAGE =
  'usage: siso security [folder] [--advisories <osv.json|folder|kev.json>]... [--fail-at low|moderate|high|critical] [--exclude <glob>]... [--json]\n' +
  '       siso security sbom [folder]\n';
const MARK = { passed: 'PASS', failed: 'FAIL', 'nothing-to-check': ' -- ', 'not-run': ' ?? ' } as const;

export function render(card: Scorecard): string {
  const out = card.domains.flatMap((d) => [
    `${MARK[d.status]} ${d.id}: ${d.what}`,
    ...d.controls.map(
      (c) => `       ${MARK[c.status]} ${c.id}${c.findings ? ` (${c.findings})` : ''}${c.status === 'not-run' ? `: ${c.why ?? ''}, ${c.by}` : ''}`,
    ),
  ]);
  for (const f of card.findings) out.push('', `${f.file}:${f.line} ${f.rule}`, `  ${f.message}`, `  ${f.fix}`);
  const count = (status: string): number => card.domains.flatMap((d) => d.controls).filter((c) => c.status === status).length;
  out.push(
    '',
    `${card.ok ? 'PASS' : 'FAIL'} ${card.findings.length} finding(s) in ${card.files} files, ${card.ms} ms, 0 tokens. ` +
      `Controls: ${count('passed')} passed, ${count('failed')} failed, ${count('nothing-to-check')} had nothing` +
      ` to check, ${count('not-run')} not run here (??).`,
  );
  return `${out.join('\n')}\n`;
}

function sbom(root: string): string {
  const lock = openRepo(root).files.find((f) => LOCKFILE.test(f) && !f.includes('/'));
  if (lock === undefined) throw new Error(`no lockfile in ${root}`);
  let own: unknown = null;
  try {
    own = parseJson(readFileSync(join(root, 'package.json'), 'utf8'));
  } catch {
    own = null;
  }
  const said = (key: string, or: string): string => (isRecord(own) && typeof own[key] === 'string' ? own[key] : or);
  const bom = toCycloneDx(readLock(lock, readFileSync(join(root, lock), 'utf8')), {
    name: said('name', basename(root)),
    version: said('version', '0.0.0'),
  });
  return `${JSON.stringify(bom, null, 2)}\n`;
}

export function main(
  argv: readonly string[],
  print: (s: string) => void = (s) => {
    process.stdout.write(s);
  },
): number {
  try {
    const { values, positionals } = parseArgs({
      args: [...argv],
      allowPositionals: true,
      options: {
        advisories: { type: 'string', multiple: true },
        'fail-at': { type: 'string' },
        exclude: { type: 'string', multiple: true },
        json: { type: 'boolean' },
        help: { type: 'boolean' },
      },
    });
    if (values.help) {
      print(USAGE);
      return 0;
    }
    const listing = positionals[0] === 'sbom',
      root = resolve(positionals[listing ? 1 : 0] ?? '.');
    if (positionals.length > (listing ? 2 : 1)) throw new Error('name one folder');
    if (listing) {
      print(sbom(root));
      return 0;
    }
    const failAt = (['low', 'moderate', 'high', 'critical'] as const).find((one) => one === values['fail-at']);
    if (values['fail-at'] !== undefined && !failAt) throw new Error(`--fail-at does not know ${values['fail-at']}`);
    const card = runSecurityAudit(root, {
      ...(values.advisories ? { advisories: values.advisories } : {}),
      ...(failAt ? { failAt } : {}),
      ...(values.exclude ? { exclude: values.exclude } : {}),
    });
    print(values.json ? `${JSON.stringify(card, null, 2)}\n` : render(card));
    return card.ok ? 0 : 1;
  } catch (error) {
    process.stderr.write(`siso security: ${error instanceof Error ? error.message : String(error)}\n${USAGE}`);
    return 2;
  }
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2));
