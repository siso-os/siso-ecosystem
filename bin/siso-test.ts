#!/usr/bin/env node
// siso-test: verdict-cached test runner (packages/testloop). Exit: 0 green, 1 red, 2 usage.
import { availableParallelism } from 'node:os';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { formatSuiteTelemetry } from '../packages/testloop/index.ts';
import { formatCompactTestResult, formatHuman, isCompactMode, oldTools, runSuite, slowest, UsageError } from '../packages/testloop/index.ts';
import type { SuiteOptions, SuiteResult } from '../packages/testloop/index.ts';
import { greensFile, treeSha } from '../packages/truth/index.ts';
import type { CleanRun } from '../packages/truth/index.ts';
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

const USAGE = 'usage: siso-test.ts [--mode=cached|cold] [--isolation=none|process] [--concurrency=N] [--changed [--base REF]]'
  + ' [--select=graph|symbol] [--shard I/N]'
  + ' [--trace=auto|on|off] [--ftrace-src FILE] [--ftrace-dir DIR] [--timeout-ms N] [--repo DIR] [--json] [--compact] [--telemetry]'
  + ' [--service-daemon PATH] [--service-env NAME] [--service-digest HEX] [--allow-local-heavy] [--greens FILE] [--no-warm] [file...]';

function options(argv: string[]): SuiteOptions & { json: boolean; telemetry: boolean; compact: boolean; allowLocalHeavy: boolean; greens?: string } {
  const { values: v, positionals } = parseArgs({ args: argv, allowPositionals: true, options: {
    mode: { type: 'string', default: 'cached' }, isolation: { type: 'string', default: 'none' }, concurrency: { type: 'string' },
    changed: { type: 'boolean', default: false }, shard: { type: 'string' }, base: { type: 'string', default: 'HEAD' },
    select: { type: 'string', default: 'graph' }, trace: { type: 'string', default: 'auto' },
    'ftrace-src': { type: 'string' }, 'ftrace-dir': { type: 'string' }, 'timeout-ms': { type: 'string', default: '600000' },
    repo: { type: 'string', default: '.' }, json: { type: 'boolean', default: false }, compact: { type: 'boolean', default: false },
    telemetry: { type: 'boolean', default: false }, 'allow-local-heavy': { type: 'boolean', default: false },
    'service-daemon': { type: 'string' }, 'service-env': { type: 'string' }, 'service-digest': { type: 'string' },
    greens: { type: 'string' }, 'no-warm': { type: 'boolean', default: false },
  } });
  const pick = <T extends string>(name: string, value: string, allowed: readonly T[]): T => {
    const hit = allowed.find((a) => a === value);
    if (hit === undefined) throw new UsageError(`--${name} takes ${allowed.join('|')}, got ${value}`);
    return hit;
  };
  const envCap = Number(process.env['SISO_TEST_MAX_CONCURRENCY']) || 256;
  const concurrency = Number(v.concurrency ?? Math.min(availableParallelism(), Math.max(1, envCap)));
  const timeoutMs = Number(v['timeout-ms']);
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 256) throw new UsageError('--concurrency takes 1..256');
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1) throw new UsageError('--timeout-ms takes a positive integer');
  const mode = pick('mode', v.mode, ['cached', 'cold'] as const);
  if (mode === 'cold' && !v.changed && positionals.length === 0 && !v['allow-local-heavy']
    && process.env['SISO_LAPTOP_GUARD'] === '1' && process.env['CI'] !== 'true') {
    throw new UsageError('SISO_LAPTOP_GUARD=1 blocked full cold suite on laptop; pass --changed, explicit files, --allow-local-heavy, or run siso-cert-remote');
  }
  return {
    root: v.repo, mode, isolation: pick('isolation', v.isolation, ['none', 'process'] as const),
    select: pick('select', v.select, ['graph', 'symbol'] as const),
    concurrency, changed: v.changed || v.select === 'symbol', base: v.base, timeoutMs, trace: pick('trace', v.trace, ['auto', 'on', 'off'] as const),
    ...(v.shard === undefined ? {} : { shard: v.shard }),
    ...(v['ftrace-src'] ? { ftraceSrc: v['ftrace-src'] } : {}), ...(v['ftrace-dir'] ? { ftraceDir: v['ftrace-dir'] } : {}),
    ...(v['service-digest'] ? { serviceDigest: v['service-digest'] } : {}),
    ...(v['service-daemon'] ? { serviceDaemon: v['service-daemon'] } : {}), ...(v['service-env'] ? { serviceEnv: v['service-env'] } : {}),
    ...(positionals.length ? { files: positionals } : {}), warm: !v['no-warm'], json: v.json, telemetry: v.telemetry,
    compact: isCompactMode(v.compact), allowLocalHeavy: v['allow-local-heavy'], ...(v.greens === undefined ? {} : { greens: v.greens }),
  };
}

/** The files that run alone in a process, as the command that would run each; one whose pass was kept says so. Files that shared a process ran as
 *  another command. */
function cleanRunsOf(r: SuiteResult): CleanRun[] {
  return r.files.filter((f) => f.isolation === 'process').map((f) => {
    if (f.status === 'cached' || f.status === 'unaffected') {
      return { command: `node --test ${f.file}`, exit: null, harnessOk: false, tests: null, kept: [f.status, f.reason].filter(Boolean).join(': ') };
    }
    const c = f.counts ?? { pass: 0, fail: 0, skip: 0, todo: 0 };
    return { command: `node --test ${f.file}`, exit: f.status === 'pass' ? 0 : 1, harnessOk: f.status === 'pass' && c.fail + c.skip + c.todo === 0,
      tests: c.pass + c.fail + c.skip + c.todo };
  });
}

async function main(argv: string[]): Promise<number> {
  let o: ReturnType<typeof options>;
  try {
    o = options(argv);
  } catch (e) {
    process.stderr.write(`siso-test: ${e instanceof Error ? e.message : String(e)}\n${USAGE}\n`);
    return 2;
  }
  const old = oldTools(o.root);
  if (old !== null) process.stderr.write(`siso-test: ${old}\n`);
  try {
    const tree = o.greens === undefined ? '' : treeSha(o.root), r = await runSuite(o);
    if (o.greens !== undefined) {
      mkdirSync(dirname(o.greens), { recursive: true });
      writeFileSync(o.greens, greensFile(o.root, `tests ${o.shard ?? ''}`.trim(), tree, cleanRunsOf(r)));
    }
    const processMs = Math.round(process.uptime() * 1000);
    const output = o.json ? `${JSON.stringify({ schema: 'siso.test/1', ...r, processMs, slowest: slowest(r) }, null, 1)}\n`
      : o.compact ? formatCompactTestResult(r, processMs) : formatHuman(r, processMs);
    process.stdout.write(output);
    if (o.telemetry) process.stderr.write(formatSuiteTelemetry(r, processMs, output));
    return r.ok ? 0 : 1;
  } catch (e) {
    process.stderr.write(`siso-test: ${e instanceof Error ? e.message : String(e)}\n`);
    return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) process.exitCode = await main(process.argv.slice(2));
