// fleet-metrics.jsonl efficiency telemetry (BL-006), host sizing and the BL-001 pre-commit hook.
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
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
