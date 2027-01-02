#!/usr/bin/env node
// siso-fix: the zero-AI mechanical autofix (packages/lint/healer/fix). Dry-run by default; --apply writes atomically.
//   siso-fix.ts [--root DIR] [--apply] [--rule ID]... [--json] [--check] [file...]
// --check exits 1 when anything is fixable (CI: the tree must already be fixed). Exit: 0 ok, 1 --check found a fix, 2 usage.
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { formatReceipt, RULE_IDS, runAutofix } from '../index.ts';
import type { RuleId } from '../index.ts';

export function main(argv: readonly string[]): number {
  let parsed;
  try {
    parsed = parseArgs({ args: [...argv], allowPositionals: true, options: {
      root: { type: 'string', default: '.' }, apply: { type: 'boolean', default: false }, 'dry-run': { type: 'boolean', default: false },
      rule: { type: 'string', multiple: true }, json: { type: 'boolean', default: false }, check: { type: 'boolean', default: false },
    } });
  } catch (e) {
    process.stderr.write(`siso-fix: ${e instanceof Error ? e.message : String(e)}\n`);
    return 2;
  }
  const v = parsed.values;
  const rules: RuleId[] = [];
  for (const r of v.rule ?? []) {
    const hit = RULE_IDS.find((id) => id === r || `ast-grep/${id}` === r);
    if (hit === undefined) { process.stderr.write(`siso-fix: unknown rule ${r}; known: ${RULE_IDS.join(', ')}\n`); return 2; }
    rules.push(hit);
  }
  if (v.apply && v['dry-run']) { process.stderr.write('siso-fix: pick one of --apply, --dry-run\n'); return 2; }
  try {
    const r = runAutofix({ root: v.root, apply: v.apply, rules, files: parsed.positionals });
    process.stdout.write(v.json ? `${JSON.stringify(r, null, 2)}\n` : formatReceipt(r));
    return v.check && r.fixable > 0 ? 1 : 0;
  } catch (e) {
    process.stderr.write(`siso-fix: ${e instanceof Error ? e.message : String(e)}\n`);
    return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) process.exitCode = main(process.argv.slice(2));
