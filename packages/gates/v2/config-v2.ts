// gates.config.json (+ gates.local.json), split in two: the v2 keys (liveHosts, trunks, exemptions) and the rest, which
// goes to the v1 parseConfig (it accepts the v2 keys too). LIVE hosts also come from $SISO_LIVE_HOSTS; none built in.
import { spawnSync } from 'node:child_process';
import { isRecord, parseJson, strings } from '../../contract/contract.api.ts';
import { readRepoConfigRaw } from '../config.ts';
const V2_KEYS = ['liveHosts', 'trunks', 'exemptions'] as const;
export const CONFIG_FILE = 'gates.config.json';
export interface V2Config {
  /** The user's config with the v2 keys removed: what bedrock's parseConfig receives. */
  readonly v1: Record<string, unknown>;
  readonly liveHosts: readonly string[];
  readonly trunks: readonly string[];
  /** Shrink-only budget of siso-exempt comments (default 0). */
  readonly exemptionsMax: number;
  readonly exclude: readonly string[];
  readonly present: boolean;
}
type Env = Readonly<Record<string, string | undefined>>;
function splitConfig(raw: unknown, env: Env = {}): V2Config {
  const user = isRecord(raw) ? raw : {};
  const v1: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(user)) if (!V2_KEYS.some((x) => x === k)) v1[k] = v;
  const fromEnv = (env['SISO_LIVE_HOSTS'] ?? '').split(/[\s,;]+/).filter((x) => x !== '');
  const exemptions = user['exemptions'];
  const max = isRecord(exemptions) && typeof exemptions['max'] === 'number' && Number.isInteger(exemptions['max']) && exemptions['max'] >= 0 ? exemptions['max'] : 0;
  return {
    v1,
    liveHosts: [...new Set([...strings(user['liveHosts']), ...fromEnv].map((h) => h.toLowerCase()))],
    trunks: strings(user['trunks']),
    exemptionsMax: max,
    exclude: strings(user['exclude']),
    present: isRecord(raw),
  };
}
/** gates.config.json (kit-owned) with the repo-owned gates.local.json merged on top: it may only add, never weaken. */
export function loadV2Config(repo: string, env: Env = process.env): V2Config {
  return splitConfig(readRepoConfigRaw(repo), env);
}
/** The committed config (HEAD), for the shrink-only checks; null outside git or before the first commit. */
export function headConfig(repo: string): V2Config | null {
  const r = spawnSync('git', ['-C', repo, 'show', `HEAD:${CONFIG_FILE}`], { encoding: 'utf8' });
  if (r.status !== 0) return null;
  try {
    return splitConfig(parseJson(r.stdout));
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}
