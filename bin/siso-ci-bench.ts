#!/usr/bin/env node
import { basename, dirname, resolve } from 'node:path';
import { writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { exportCiEval, ciBench, ciBenchHtml, compareCiBench } from '../packages/bench/index.ts';

const str = { type: 'string' } as const,
  bool = { type: 'boolean' } as const;
const options = {
  repo: str,
  repos: str,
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
  'test-cmd': str,
  'ratchet-from': str,
  'fail-on-regression': bool,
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
    const paths = v.repos?.split(',') ?? [v.repo ?? '.'];
    const names = v['actions-repos']?.split(',');
    if (paths.some((p) => !p) || (v.repos && v.repo) || (names && (names.length !== paths.length || names.some((n) => !n))))
      throw new Error('Invalid repo list');
    const baseline = v['ratchet-from'] ?? v.compare;
    if (
      (v.repos && (baseline || v['actions-repo'] || v['actions-json'])) ||
      (!v.repos && names) ||
      (v['actions-json'] && v['actions-repo']) ||
      (v['export-eval'] !== undefined && (!v.compare || !v['export-eval'])) ||
      ((v.faults !== undefined || v['test-cmd'] !== undefined) && !v['audit-test-value']) ||
      (v.compare && v['ratchet-from']) ||
      (v['fail-on-regression'] && !baseline)
    )
      throw new Error('Incompatible benchmark options');
    const collected = [];
    for (const [i, path] of paths.entries()) {
      const actionsRepo = names?.[i] ?? v['actions-repo'];
      collected.push(await ciBench(path, {
        mode,
        ...(v.repos && paths.filter(p => basename(resolve(p)) === basename(resolve(path))).length > 1 &&
          { repoLabel: basename(dirname(resolve(path))) + '/' + basename(resolve(path)) }),
        auditTestValue: Boolean(v['audit-test-value']),
        faults: count(v.faults, 10),
        ...(v['test-cmd'] && { testCmd: v['test-cmd'] }),
        runs: count(v.runs, 5),
        commits: count(v.commits, 15),
        actionsLimit: count(v['actions-limit'], v.repos ? 15 : 30),
        runnerSlots: count(v['runner-slots'], 1),
        withActions: Boolean(v['with-actions']),
        ...(actionsRepo && { actionsRepo }),
        ...(v['actions-json'] && { actionsJson: v['actions-json'] }),
        ...(v.cmd && { commands: v.cmd.map(command) }),
      }));
    }
    const reports = collected.toSorted((a, b) => b.ec7.reachableCutPct - a.ec7.reachableCutPct || b.ec1.smellCount - a.ec1.smellCount);
    const first = reports[0];
    if (!first) throw new Error('Missing repo');
    const diff = baseline ? compareCiBench(first, baseline) : [];
    if (v.compare && v['export-eval']) exportCiEval(first, v.compare, v['export-eval'], paths[0] ?? '.', diff);
    const failures = diff.filter((d) => d.status === 'regressed').map((d) => d.metric);
    const report = v.repos ? { schema: 'siso.ci-bench-fleet/1', reports } : { ...first, diff };
    const json = JSON.stringify(report, null, 2) + '\n';
    if (v.save) writeFileSync(v.save, json);
    if (v.html) writeFileSync(v.html, ciBenchHtml(reports));
    if (v['otel-out']) writeFileSync(v['otel-out'], reports.flatMap((r) => r.spans.map((s) => JSON.stringify(s))).join('\n') + '\n');
    if (v.json) process.stdout.write(json);
    else {
      for (const r of reports) {
        process.stdout.write(
          `${r.repo} · ${r.ec1.smellCount} smells · Actions ${'reason' in r.ec2 ? r.ec2.reason : r.ec2.status} · probes ${r.ec3.status}\n`,
        );
        if (r.testValue) process.stdout.write(JSON.stringify(r.testValue) + '\n');
        process.stdout.write(JSON.stringify(r.thresholds) + '\n');
      }
      for (const d of diff) process.stdout.write(`${d.metric} ${d.prior} → ${d.current} (${d.status})\n`);
    }
    if (failures.length && (v['fail-on-regression'] || v['ratchet-from'])) {
      process.stderr.write('Regressed metrics: ' + failures.join(', ') + '\n');
      return 1;
    }
    return 0;
  } catch (error) {
    process.stderr.write(String(error) + '\n');
    return 2;
  }
}
if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
