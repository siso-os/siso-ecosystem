import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { render } from './report.ts';
import type { CacheLintOptions, CacheLintReport } from './run.ts';

const USAGE = 'usage: siso-cache-lint [--repo DIR] [--strict-budget] [--prompts FILE]... [--cost-report [--tokens N]] [--json]';
const OPTIONS = {
  'strict-budget': { type: 'boolean', default: false }, help: { type: 'boolean', short: 'h' },
  repo: { type: 'string', default: '.' }, prompts: { type: 'string', multiple: true },
  'cost-report': { type: 'boolean', default: false }, tokens: { type: 'string' }, json: { type: 'boolean', default: false },
} as const;

class Usage extends Error {}

export function cacheLintCli(runCacheLint: (options: CacheLintOptions) => CacheLintReport): number {
  try {
    const argv = process.argv.slice(2);
    const { values: v } = parseArgs({ args: argv, options: OPTIONS });
    if (v.help) { process.stdout.write(USAGE + '\n'); return 0; }
    const tokens = v.tokens === undefined ? null : Number(v.tokens);
    if (tokens !== null && (!Number.isSafeInteger(tokens) || tokens <= 0)) throw new Usage(`--tokens ${v.tokens ?? ''} is not a positive integer`);
    if (tokens !== null && !v['cost-report']) throw new Usage('--tokens only applies with --cost-report');
    const r = runCacheLint({ strictBudget: v['strict-budget'], repo: resolve(v.repo), prompts: v.prompts ?? [], costReport: v['cost-report'], tokens });
    if (v.json) process.stdout.write(`${JSON.stringify({ schema: 'siso.cache-lint-report/1', ...r }, null, 1)}\n`);
    else {
      const { out, err } = render(r);
      process.stdout.write(out);
      process.stderr.write(err);
    }
    return r.exit;
  } catch (e) {
    process.stderr.write(`siso-cache-lint: ${e instanceof Error ? e.message : String(e)}\n${USAGE}\n`);
    return 2;
  }
}
