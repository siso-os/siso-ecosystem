import { appendFileSync, closeSync, constants, lstatSync, mkdirSync, openSync } from 'node:fs';
import { join } from 'node:path';
import { isoDay } from '../../contract/contract.api.ts';
import type { RuleEvent } from '../rule-hygiene.ts';
import type { Finding } from './types.ts';

type Hit = Pick<Finding, 'file' | 'line' | 'rule'>;

// One outcome per gate finding, even when two detectors report the same line.
// Only rule IDs leave the scan. Paths, messages and exemption reasons stay out of the ledger.
export function appendRuleEvents(repo: string, today: string, findings: readonly Hit[], suppressed: readonly Hit[]): void {
  const tsMs = isoDay(today);
  if (tsMs === null) return;
  const events = new Map<string, RuleEvent>();
  for (const [kind, hits] of [['fire', findings], ['suppress', suppressed]] as const) {
    for (const { file, line, rule } of hits) {
      events.set(`${file}:${line}:${rule}`, { ruleId: rule, kind, tsMs });
    }
  }
  if (events.size === 0) return;
  const lines = [...events.values()].map(event => JSON.stringify(event)).toSorted();
  try {
    const dir = join(repo, '.siso');
    mkdirSync(dir, { recursive: true });
    if (!lstatSync(dir).isDirectory()) return;
    const file = join(dir, 'rule-events.jsonl');
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (stat && (!stat.isFile() || stat.nlink !== 1)) return;
    const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW;
    const fd = openSync(file, flags, 0o600);
    try { appendFileSync(fd, lines.join('\n') + '\n'); } finally { closeSync(fd); }
  } catch {
    // Optional telemetry must never change a verdict in a read-only checkout.
    return;
  }
}
