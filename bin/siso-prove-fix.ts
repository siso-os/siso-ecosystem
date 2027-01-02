#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { proveFix, type Options } from '../packages/testloop/prove-fix/index.ts';

const USAGE = 'usage: siso-prove-fix [--repo DIR] [--base REF] [--head REF | --worktree] --test "<cmd>"'
  + ' [--test-file PATH]... [--runs N] [--timeout-ms N] [--name LABEL] [--json]\n';
const FLAGS = {
  repo: { type: 'string', default: '.' }, base: { type: 'string', default: 'HEAD~1' }, head: { type: 'string' },
  worktree: { type: 'boolean' }, 'test-file': { type: 'string', multiple: true }, test: { type: 'string' },
  runs: { type: 'string' }, 'timeout-ms': { type: 'string' }, name: { type: 'string' },
  json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
} as const;

function reproduce(o: Options): string {
  const quote = (s: string): string => '"' + s.replace(/["\\$`]/g, '\\$&') + '"';
  const args = ['npx siso-prove-fix', '--base', o.base, '--test', quote(o.test)];
  if (o.head === null) args.push('--worktree');
  else if (o.head !== 'HEAD') args.push('--head', o.head);
  for (const file of o.testFiles) args.push('--test-file', quote(file));
  if (o.runs && o.runs > 1) args.push('--runs', String(o.runs));
  if (o.timeoutMs !== 120_000) args.push('--timeout-ms', String(o.timeoutMs));
  return args.join(' ');
}

async function main(args: string[]): Promise<number> {
  const { values: v } = parseArgs({ args, options: FLAGS });
  if (v.help) { process.stdout.write(USAGE); return 0; }
  if (!v.test?.trim() || (v.worktree && v.head !== undefined)) throw new Error('provide one test command and one head');
  const options = {
    repo: v.repo, base: v.base, head: v.worktree ? null : v.head ?? 'HEAD', test: v.test, testFiles: v['test-file'] ?? [],
    name: v.name ?? '', runs: v.runs === undefined ? 1 : Number(v.runs), timeoutMs: Number(v['timeout-ms'] ?? 120_000),
  };
  if ([options.test, options.name, ...options.testFiles].some((s) => /[\r\n]/.test(s))) throw new Error('expected single-line arguments');
  const r = await proveFix(options);
  if (v.json) process.stdout.write(`${JSON.stringify(r)}\n`);
  else if (r.proven) {
    const label = r.name ? `${r.name} — ` : '';
    process.stdout.write(`Before ❌ ${label}${r.base.summary}\nAfter  ✅ ${label}${r.head.summary}\nReproduce: ${reproduce(options)}\n`);
  } else process.stderr.write(`${r.reason}: before ${r.base.summary}, after ${r.head.summary}\n`);
  return r.exit;
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (process.argv.includes('--json')) {
      process.stdout.write(`${JSON.stringify({ schema: 'siso.prove-fix-report/1', proven: false, exit: 2, reason: 'invalid-input', message })}\n`);
    } else process.stderr.write(`siso-prove-fix: ${message}\n${USAGE}`);
    process.exitCode = 2;
  }
}
