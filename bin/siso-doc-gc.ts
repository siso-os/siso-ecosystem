#!/usr/bin/env node
// siso-doc-gc: DOC-GC-POLICY.json as a gate. Every check the policy names runs here:
//   orphan           an inbox doc (scope.inboxGlobs) without created/owner/status frontmatter, or a status outside open|distilled|retired
//   expired          status open and created more than lifecycle.inboxTtlDays before --now
//   fake-distill     status distilled, but a distill_to ref does not resolve or the commit that added it does not name the doc
//   over-cap         a permanentAllowlist doc over its maxLines
//   ungraded-number  an inbox doc states a number without a grade (the repo's bin/siso-unsourced-numbers.ts --check)
//   growth           markdown bytes in scope grew >10% over 30 days (5% warns)
//
//   siso-doc-gc.ts [--repo DIR] [--policy FILE] [--now YYYY-MM-DD] [--numbers-tool FILE] [--json]
//                  [--baseline doc-gc.baseline.json | --write-baseline doc-gc.baseline.json]
// Each failure prints `file:line: [code] message` and a `fix:` line. The baseline only shrinks: a finding beyond it fails,
// an entry no finding uses fails (delete it), and --write-baseline refuses to add an entry an existing baseline lacks.
// Exit: 0 clean, 1 findings (or a stale entry, or a refused rewrite), 2 usage or cannot judge (never reported as 0).
import { existsSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { render, runDocGc } from '../packages/knowledge/docgc/index.ts';

const USAGE = 'usage: siso-doc-gc.ts [--repo DIR] [--policy FILE] [--now YYYY-MM-DD] [--numbers-tool FILE] [--json] [--baseline FILE | --write-baseline FILE]';
const OPTIONS = {
  repo: { type: 'string', default: '.' }, policy: { type: 'string' }, now: { type: 'string' }, 'numbers-tool': { type: 'string' },
  baseline: { type: 'string' }, 'write-baseline': { type: 'string' }, json: { type: 'boolean', default: false },
} as const;

class Usage extends Error {}

function main(argv: string[]): number {
  const { values: v } = parseArgs({ args: argv, options: OPTIONS });
  const repo = resolve(v.repo);
  if (!existsSync(repo)) throw new Usage(`--repo ${repo} does not exist`);
  if (v.baseline && v['write-baseline']) throw new Usage('--baseline and --write-baseline are exclusive');
  const r = runDocGc({
    repo,
    policy: resolve(v.policy ?? join(repo, 'DOC-GC-POLICY.json')),
    now: v.now ?? new Date().toISOString().slice(0, 10),
    numbersTool: v['numbers-tool'] ? resolve(v['numbers-tool']) : null,
    baseline: v.baseline ? resolve(v.baseline) : null,
    writeBaseline: v['write-baseline'] ? resolve(v['write-baseline']) : null,
  });
  if (v.json) process.stdout.write(`${JSON.stringify({ schema: 'siso.doc-gc-report/1', ...r }, null, 1)}\n`);
  else {
    const { out, err } = render(r);
    process.stdout.write(out);
    process.stderr.write(err);
  }
  return r.exit;
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (e) {
    process.stderr.write(`siso-doc-gc: ${e instanceof Error ? e.message : String(e)}\n${USAGE}\n`);
    process.exitCode = 2;
  }
}
