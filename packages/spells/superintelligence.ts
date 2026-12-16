import { join } from 'node:path';
import { field, isRecord, readJsonFile } from '../contract/contract.api.ts';
import { estimateTokens } from '../think/index.ts';

// realms.json: the kernel, the 12 world-graph shards, 16 rated realms and the v1 names with their checklist and lens.
export type Realm = Record<'id' | 'slug' | 'name' | 'tier' | 'operators' | 'alien', string> & { rating10: number; legends: string[]; shards: string[] };
const isText = (s: unknown): s is string => typeof s === 'string';
const texts = (v: unknown, keys: string[]): v is Record<string, string> => isRecord(v) && keys.every(k => isText(v[k]));
const lists = (v: Record<string, unknown>, keys: string[]) => keys.every(k => { const a: unknown = v[k]; return Array.isArray(a) && a.every(isText); });
export const isRealm = (v: unknown): v is Realm => texts(v, ['id', 'slug', 'name', 'tier', 'operators', 'alien'])
  && Number.isInteger(field(v, 'rating10')) && lists(v, ['legends', 'shards']);
export const isLegacy = (v: unknown): v is Record<'name' | 'realm' | 'operators' | 'lens', string> => texts(v, ['name', 'realm', 'operators', 'lens']);
const DATA = readJsonFile(join(import.meta.dirname, 'realms.json'));
const list = <T>(key: string, guard: (v: unknown) => v is T): T[] => { const v = field(DATA, key); return Array.isArray(v) ? v.filter(guard) : []; };
export const [REALMS, LEGACY] = [list('realms', isRealm), list('legacy', isLegacy)];
export const [KERNEL, CLOSING, WORLD_GRAPH_SHARDS] = [list('kernel', isText), list('closing', isText), list('worldGraphShards', isText)];
const FIELDS = ['DELETED', 'PHYSICS_FLOOR', 'KILLS_IT', 'DECISIVE_PROBE'];
/** Collide a realm with its high-alpha alien realm, so a second family of operators argues against the first. */
export function pickAlienCollision(realmId: string) {
  const home = REALMS.find(r => r.id === realmId), alien = REALMS.find(r => r.id === home?.alien);
  if (!home || !alien) throw new Error('Unknown realm');
  return { realm: home, alien, lens: `${alien.name} (${alien.legends.join(', ')}): ${alien.operators}` };
}

export function composeRealm(name: string, maxTokens = 650): string {
  const legacy = LEGACY.find(l => l.name === name);
  const { realm: home, alien, lens } = pickAlienCollision(legacy?.realm ?? REALMS.find(r => r.slug === name)?.id ?? name);
  const prompt = [...KERNEL, `B / ${legacy ? name : home.id}: ${legacy?.operators ?? home.operators}`,
    `${home.id} ${home.name} (${home.tier} ${(home.rating10 / 10).toFixed(1)}). Legends: ${home.legends.join(', ')}. Shards: ${home.shards.join(', ')}.`,
    `C / ${legacy?.lens ?? lens} Test the analogy against one local failure.`,
    `Alien collision ${home.id} x ${alien.id} ${alien.name}: argue the alien side first to break the hivemind.`, ...CLOSING].join('\n');
  if (estimateTokens(prompt) > Math.min(650, maxTokens)) throw new Error('Realm token budget exceeded');
  return prompt;
}
/** The four v1 fields must hold content; the UNVERIFIED_SURFACE disclosure may say none but, when present, is never blank. */
export function validOutput(value: unknown): boolean {
  const filled = (answer: unknown) => typeof answer === 'string' && /\S/.test(answer);
  return isRecord(value) && FIELDS.every(key => filled(value[key]) && !/^(?:none|n\/a|todo|tbd)$/i.test(String(value[key]).trim()))
    && (value['UNVERIFIED_SURFACE'] === undefined || filled(value['UNVERIFIED_SURFACE']));
}
