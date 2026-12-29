#!/usr/bin/env node
import { basename, dirname, resolve } from 'node:path';
import { appendFileSync, lstatSync, realpathSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { parentPort, Worker, workerData } from 'node:worker_threads';
import { mapBounded, writeFileWhole } from '../packages/contract/contract.api.ts';
import {
  ciBench, ciBenchHtml, ciBenchMarkdown, ciCoverage, compareCiBench, compareToOss, exportCiEval, fleetText, powerText,
} from '../packages/bench/ci-bench.api.ts';
import type { CiBenchOptions, CiBenchReport } from '../packages/bench/ci-bench.api.ts';

const str = { type: 'string' } as const,
  bool = { type: 'boolean' } as const;
const options = {
  repo: str,
  repos: str,
  concurrency: str,
  'write-baseline': bool,
  mode: str,
  runs: str,
  cmd: { ...str, multiple: true },
  'with-actions': bool,
  'actions-repo': str,
  'actions-repos': str,
  'actions-json': str,
  'actions-limit': str,
  'runner-slots': str,
  commits: str,
  save: str,
  html: str,
  'otel-out': str,
  compare: str,
  'export-eval': str,
  'audit-test-value': bool,
  faults: str,
  'coverage-file': str,
  'mutation-summary': str,
  'github-summary': bool,
  'test-cmd': str,
  'ratchet-from': str,
  'fail-on-regression': bool,
  coverage: bool,
  'require-coverage': bool,
  'vs-oss': bool,
  json: bool,
  help: bool,
} as const;
function count(input: string | undefined, fallback: number) {
  if (input === undefined) return fallback;
  const n = Number(input);
  if (!Number.isSafeInteger(n) || n < 1) throw new Error('Expected positive integer');
  return n;
}
function command(spec: string) {
  const match = /^([\w.-]+)=(.+)$/.exec(spec);
  if (!match?.[1] || !match[2]) throw new Error('Expected --cmd name=command');
  return { name: match[1], command: match[2] };
}
// Scanning, copying and running probes are synchronous. A promise pool alone would still serialize them.
function inWorker(path: string, opts: CiBenchOptions) {
  return new Promise<CiBenchReport>((done, reject) => {
    // Node strips no types under node_modules, and a worker starts without the loader of the installed command.
    const installed = import.meta.url.includes('/node_modules/') && import.meta.url.endsWith('.ts');
    const execArgv = installed ? ['--import', new URL('../.out/speed/load.mjs', import.meta.url).href] : [];
    const worker = new Worker(new URL(import.meta.url), { workerData: { path, options: opts }, execArgv });
    worker.once('message', done);
    worker.once('error', reject);
    worker.once('exit', code => reject(new Error('Benchmark worker exited without a report (' + code + ')')));
  });
}

function writeBaseline(path: string, { schema, thresholds }: CiBenchReport) {
  const dir = resolve(path, '.github');
  if (lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error('Refusing linked .github directory');
  // ci-fast runs without Actions or probes. Store only reproducible thresholds, never local paths or traces.
  const limits = { ...thresholds, computeP50Sec: null, queueWaitP50Sec: null, coldP50Ms: null, warmP50Ms: null, flakeRatePct: null,
    powerScore: null };
  writeFileWhole(resolve(dir, 'ci-bench.baseline.json'), JSON.stringify({ schema, thresholds: limits }, null, 2) + '\n');
}

export async function main(args: readonly string[]): Promise<number> {
  try {
    const { values: v } = parseArgs({ args: [...args], options });
    if (v.help) {
      process.stdout.write(
        'ci-bench --repo DIR | --repos A,B [--mode fast|full] [--cmd name=command] [--' + Object.keys(options).join('] [--') + ']\n',
      );
      return 0;
    }
    const mode = v.mode ?? 'fast';
    if (mode !== 'fast' && mode !== 'full') throw new Error('Expected fast or full');
    const concurrency = count(v.concurrency, v.repos ? 4 : 1);
    if (concurrency > 8) throw new Error('Expected --concurrency between 1 and 8');
    const paths = v.repos?.split(',') ?? [v.repo ?? '.'];
    const names = v['actions-repos']?.split(',');
    if (paths.some((p) => !p) || (v.repos && v.repo) || (names && (names.length !== paths.length || names.some((n) => !n))))
      throw new Error('Invalid repo list');
    const baseline = v['ratchet-from'] ?? v.compare, summary = process.env['GITHUB_STEP_SUMMARY'];
    if (
      (v['write-baseline'] && (v.repos || baseline)) ||
      (v.repos && (baseline || v['actions-repo'] || v['actions-json'] || v['coverage-file'] || v['mutation-summary'])) ||
      (!v.repos && names) ||
      (v['actions-json'] && v['actions-repo']) ||
      (v['export-eval'] !== undefined && (!v.compare || !v['export-eval'])) ||
      ((v.faults !== undefined || v['test-cmd'] !== undefined) && !v['audit-test-value']) ||
      (v.compare && v['ratchet-from']) ||
      (v['fail-on-regression'] && !baseline) ||
      (v['github-summary'] && v.json && !summary) // both would go to stdout
    )
      throw new Error('Incompatible benchmark options');
    const run = concurrency > 1 && paths.length > 1 ? inWorker : ciBench;
    const collected = await mapBounded(paths, concurrency, (path, i) => {
      const actionsRepo = names?.[i] ?? v['actions-repo'];
      return run(path, {
        mode,
        ...(v.repos && paths.filter(p => basename(resolve(p)) === basename(resolve(path))).length > 1 &&
          { repoLabel: basename(dirname(resolve(path))) + '/' + basename(resolve(path)) }),
        auditTestValue: Boolean(v['audit-test-value']),
        faults: count(v.faults, 10),
        ...(v['coverage-file'] && { coverageFile: v['coverage-file'] }),
        ...(v['mutation-summary'] && { mutationSummary: v['mutation-summary'] }),
        ...(v['test-cmd'] && { testCmd: v['test-cmd'] }),
        runs: count(v.runs, 5),
        commits: count(v.commits, 15),
        actionsLimit: count(v['actions-limit'], v.repos ? 15 : 30),
        runnerSlots: count(v['runner-slots'], 1),
        withActions: Boolean(v['with-actions']),
        ...(actionsRepo && { actionsRepo }),
        ...(v['actions-json'] && { actionsJson: v['actions-json'] }),
        ...(v.cmd && { commands: v.cmd.map(command) }),
      });
    });
    const reports = collected.toSorted((a, b) => b.ec7.reachableCutPct - a.ec7.reachableCutPct || b.ec1.smellCount - a.ec1.smellCount);
    const first = reports[0];
    if (!first) throw new Error('Missing repo');
    const diff = baseline ? compareCiBench(first, baseline) : [];
    if (v.compare && v['export-eval']) exportCiEval(first, v.compare, v['export-eval'], paths[0] ?? '.', diff);
    const failures = diff.filter((d) => d.status === 'regressed').map((d) => d.metric);
    // Written first, so a run that adds the baseline also counts it.
    if (v['write-baseline']) writeBaseline(v.repo ?? '.', first);
    const coverage = v.coverage || v['require-coverage']
      ? ciCoverage(collected.map((r, i) => ({ path: resolve(paths[i] ?? '.'), report: r }))) : undefined;
    const extra = { ...(coverage && { coverage }), ...(v['vs-oss'] && { vsOss: compareToOss(reports) }) };
    const report = v.repos ? { schema: 'siso.ci-bench-fleet/1', reports, ...extra } : { ...first, diff, ...extra };
    const json = JSON.stringify(report, null, 2) + '\n';
    if (v.save) writeFileSync(v.save, json);
    if (v.html) writeFileSync(v.html, ciBenchHtml(reports, extra));
    if (v['otel-out']) writeFileSync(v['otel-out'], reports.flatMap((r) => r.spans.map((s) => JSON.stringify(s))).join('\n') + '\n');
    if (v['github-summary']) {
      const page = ciBenchMarkdown(reports, diff);
      if (summary) appendFileSync(summary, page);
      else process.stdout.write(page);
    }
    if (v.json) process.stdout.write(json);
    else if (!v['github-summary'] || summary) {
      for (const r of reports) {
        process.stdout.write(
          `${r.repo} · power ${powerText(r.powerScore)} · ${r.ec1.smellCount} smells` +
          ` · Actions ${'reason' in r.ec2 ? r.ec2.reason : r.ec2.status} · probes ${r.ec3.status}\n`,
        );
        if (r.testValue) process.stdout.write(JSON.stringify(r.testValue) + '\n');
        process.stdout.write(JSON.stringify(r.thresholds) + '\n');
      }
      for (const d of diff) process.stdout.write(`${d.metric} ${d.prior} → ${d.current} (${d.status})\n`);
      process.stdout.write(fleetText(extra));
    }
    const uncovered = v['require-coverage'] ? (coverage?.repos ?? []).filter((r) => !r.hasBaseline).map((r) => r.repo) : [];
    if (uncovered.length) process.stderr.write('No ci-bench baseline: ' + uncovered.join(', ') + '\n');
    if (failures.length && (v['fail-on-regression'] || v['ratchet-from'])) {
      process.stderr.write('Regressed metrics: ' + failures.join(', ') + '\n');
      return 1;
    }
    return uncovered.length ? 1 : 0;
  } catch (error) {
    process.stderr.write(String(error) + '\n');
    return 2;
  }
}
// The installed command loads this file and names it as the program, so import.meta.main is false there.
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  if (parentPort) {
    const task: { path: string; options: CiBenchOptions } = workerData;
    parentPort.postMessage(await ciBench(task.path, task.options), []);
  } else process.exitCode = await main(process.argv.slice(2));
}
