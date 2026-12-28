import { dirname, resolve } from 'node:path';
import { isRecord, unknownKeys } from '../../contract/contract.api.ts';
import { checkOrphans } from './checks/orphan-packages.ts';
import { checkPins } from './checks/pin-skew.ts';
import { checkPlacement } from './checks/placement-and-dupes.ts';
import { checkLifecycle } from './checks/shard-lifecycle.ts';
import { capture, json, read, reject, text, type Issue } from './input.ts';

export function audit(configFile: string, only: 'pins' | 'orphans' | 'placement' | 'shards' | 'all' = 'all', now = Date.now()) {
  const base = dirname(resolve(configFile));
  const errors: Issue[] = [];
  const checks: Record<string, { ok: boolean; errors: Issue[] }> = {};
  const config = capture(errors, configFile, () => json(read(configFile)));
  if (!isRecord(config)) {
    if (!errors.length) reject(errors, configFile, 'expected config object');
    return { ok: false, errors, checks };
  }
  for (const key of unknownKeys(config, ['shards', 'pins', 'orphans', 'placement'])) reject(errors, key, 'unknown check');
  if (only !== 'all' && !Object.hasOwn(config, only)) reject(errors, only, 'check is not configured');
  if (!Object.keys(config).length) reject(errors, configFile, 'no checks enabled');
  const enabled = (key: string) => (only === 'all' || only === key) && Object.hasOwn(config, key);
  const input = config['shards'];
  const lifecycle = (enabled('shards') || (enabled('orphans') && input !== undefined)) && text(input, 'shards', errors)
    ? checkLifecycle(resolve(base, input), now) : undefined;
  if (lifecycle && enabled('shards')) {
    const { ok, errors: issues, shards, graves, stuck } = lifecycle;
    const result = { ok, errors: issues, shards: shards.length, graveyard: graves.size, stuck: [...stuck] };
    checks['shards'] = result;
  }
  if (enabled('pins')) checks['pins'] = checkPins(base, config['pins']);
  if (enabled('orphans')) checks['orphans'] = checkOrphans(base, config['orphans'], lifecycle);
  if (enabled('placement')) checks['placement'] = checkPlacement(base, config['placement']);
  return { ok: !errors.length && Object.values(checks).every(c => c.ok), errors, checks };
}
