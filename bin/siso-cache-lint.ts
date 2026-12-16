#!/usr/bin/env node
// siso-cache-lint: keeps the prompt prefix byte-stable so the prompt cache can serve it. A cached prefix bills about
// 0.025x (Fable 5.2), 0.05x (Opus 5.5, Sonnet 5.5) or 0.1x (Haiku 5.5) of the input price; one changed byte bills
// everything after it at full price. Findings:
//   volatile-time  a clock read in prompt text (`!`date``, `$(date)`, `{{now}}`, `new Date()` in a prompt builder)
//   entropy        a per-call value (`Math.random()`, `randomUUID()`, `process.pid`, `$RANDOM`, `{{uuid}}`)
//   unsorted-keys  Object.keys/entries/values or readdir feeding a prompt builder with no sort in the statement
//   over-budget    AGENTS.md or CLAUDE.md over 8 KB or 100 lines; SKILL.md over 120 lines
//   price-drift    the price table here disagrees with STACK-DECISIONS.json promptCachePricing
//
//   siso-cache-lint.ts [--repo DIR] [--prompts FILE]... [--cost-report [--tokens N]] [--json]
// --prompts checks a whole file as prompt code (or adds a markdown file). --cost-report prices the boot prefix
// (CLAUDE.md and its @imports) per model, from its bytes, or from a measured --tokens N.
// Exit: 0 clean, 1 findings, 2 usage or an unreadable repo (never reported as 0).
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { render, runCacheLint } from '../packages/cachelint/index.ts';
import { realpathSync } from 'node:fs';

const USAGE = 'usage: siso-cache-lint.ts [--repo DIR] [--prompts FILE]... [--cost-report [--tokens N]] [--json]';
const OPTIONS = {
  repo: { type: 'string', default: '.' }, prompts: { type: 'string', multiple: true },
  'cost-report': { type: 'boolean', default: false }, tokens: { type: 'string' }, json: { type: 'boolean', default: false },
} as const;

class Usage extends Error {}

function main(argv: string[]): number {
  const { values: v } = parseArgs({ args: argv, options: OPTIONS });
  const tokens = v.tokens === undefined ? null : Number(v.tokens);
  if (tokens !== null && (!Number.isSafeInteger(tokens) || tokens <= 0)) throw new Usage(`--tokens ${v.tokens ?? ''} is not a positive integer`);
  if (tokens !== null && !v['cost-report']) throw new Usage('--tokens only applies with --cost-report');
  const r = runCacheLint({ repo: resolve(v.repo), prompts: v.prompts ?? [], costReport: v['cost-report'], tokens });
  if (v.json) process.stdout.write(`${JSON.stringify({ schema: 'siso.cache-lint-report/1', ...r }, null, 1)}\n`);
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
    process.stderr.write(`siso-cache-lint: ${e instanceof Error ? e.message : String(e)}\n${USAGE}\n`);
    process.exitCode = 2;
  }
}
