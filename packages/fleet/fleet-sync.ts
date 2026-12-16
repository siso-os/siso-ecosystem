// Multi-host fleet mirror/fetch (BL-009) + fleet-metrics.jsonl efficiency telemetry (BL-006).
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { isRecord, parseJson } from '../contract/contract.api.ts';

export type HostTier = 'laptop' | 'remote-mini' | 'spot-16g' | 'spot-32g';

export interface FleetMetric {
  readonly schema: 'siso.fleet-metric/1';
  readonly ts: string;
  readonly lane: string;
  readonly hostTier: HostTier;
  readonly filesTouched: number;
  readonly wallMs: number;
  readonly peakRamMiB: number;
  readonly passed: boolean;
}

export function appendFleetMetric(filePath: string, metric: FleetMetric): void {
  mkdirSync(dirname(filePath), { recursive: true });
  appendFileSync(filePath, `${JSON.stringify(metric)}\n`);
}

export function readFleetMetrics(filePath: string): FleetMetric[] {
  if (!existsSync(filePath)) return [];
  const out: FleetMetric[] = [];
  for (const raw of readFileSync(filePath, 'utf8').split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    const v = parseJson(line);
    if (
      isRecord(v) &&
      v['schema'] === 'siso.fleet-metric/1' &&
      typeof v['ts'] === 'string' &&
      typeof v['lane'] === 'string' &&
      typeof v['hostTier'] === 'string' &&
      typeof v['filesTouched'] === 'number' &&
      typeof v['wallMs'] === 'number' &&
      typeof v['peakRamMiB'] === 'number' &&
      typeof v['passed'] === 'boolean'
    ) {
      out.push({
        schema: 'siso.fleet-metric/1',
        ts: v['ts'],
        lane: v['lane'],
        hostTier: v['hostTier'] as HostTier,
        filesTouched: v['filesTouched'],
        wallMs: v['wallMs'],
        peakRamMiB: v['peakRamMiB'],
        passed: v['passed'],
      });
    }
  }
  return out;
}

export function recommendedHostTier(filesTouched: number, needsHeavySuite: boolean): HostTier {
  if (needsHeavySuite) return 'spot-32g';
  return filesTouched > 12 ? 'remote-mini' : 'laptop';
}

export function mirrorRepoToRemote(repoDir: string, remoteUrl: string): { readonly ok: boolean; readonly stderr: string } {
  const r = spawnSync('git', ['-C', repoDir, 'push', '--mirror', remoteUrl], {
    encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
  return { ok: r.status === 0, stderr: r.stderr.trim() };
}

export function fetchBranchFromRemote(
  repoDir: string,
  remoteUrl: string,
  remoteBranch: string,
  localRef: string,
): { readonly ok: boolean; readonly stderr: string } {
  const r = spawnSync('git', ['-C', repoDir, 'fetch', remoteUrl, `${remoteBranch}:${localRef}`], {
    encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
  return { ok: r.status === 0, stderr: r.stderr.trim() };
}

export function buildPreCommitHookScript(gatesRelPath = 'packages/gates/bin/siso-gates.ts'): string {
  return [
    '#!/usr/bin/env sh',
    'set -eu',
    `ROOT="$(git rev-parse --show-toplevel)"`,
    `if [ -f "$ROOT/${gatesRelPath}" ]; then`,
    `  TZ=UTC node "$ROOT/${gatesRelPath}" --repo "$ROOT" --changed --fail-below T3`,
    'fi',
    '',
  ].join('\n');
}

export function hookFilePath(repoDir: string): string {
  return join(repoDir, '.git', 'hooks', 'pre-commit');
}
