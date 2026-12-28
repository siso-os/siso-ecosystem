import { join } from 'node:path';
import { capture, choice, json, object, optional, read, reject, text, type Issue, type Output } from '../input.ts';
import { kinds, pillars, slug, validateShardDirectory, type Shard } from '../shard-schema.ts';

const grave = object({
  id: slug, cut_reason: text, graveyard_ref: text, title: optional(text), pillar: optional(choice(...pillars)),
  sub_pillar: optional(text), kind: optional(choice(...kinds)),
});
export type Grave = Output<typeof grave>;

export function deadline(shard: Shard) {
  if (!['found', 'reasoned', 'admitted'].includes(shard.stage)) return undefined;
  const days = shard.ttl_days ?? (shard.stage === 'admitted' ? 14 : 7);
  return Date.parse(shard.renewal?.at ?? shard.stage_entered_at ?? shard.created_at) + days * 86_400_000;
}

function loadGraves(path: string, errors: Issue[]) {
  const graves = new Map<string, Grave>();
  let lines: string;
  try {
    lines = read(path);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return graves;
    throw error;
  }
  for (const [index, line] of lines.trimEnd().split(/\r?\n/).entries()) {
    if (!line && index === 0 && !lines.trim()) break;
    const at = path + ':' + (index + 1);
    const entry = capture(errors, at, () => json(line));
    if (entry === undefined || !grave(entry, at, errors)) continue;
    if (graves.has(entry.id)) reject(errors, at, 'duplicate grave ' + entry.id, 'duplicate');
    else graves.set(entry.id, entry);
  }
  return graves;
}

export function checkLifecycle(input: string, now = Date.now()) {
  const { errors, shards, root } = validateShardDirectory(input);
  const path = join(root, 'graveyard.jsonl');
  const graves = capture(errors, path, () => loadGraves(path, errors)) ?? new Map<string, Grave>();
  const stuck = new Set<string>();
  if (!Number.isFinite(now)) reject(errors, 'now', 'invalid clock');
  for (const shard of shards) {
    const prior = graves.get(shard.id);
    if (shard.stage === 'cut') {
      if (!prior || prior.cut_reason !== shard.cut_reason || prior.graveyard_ref !== shard.graveyard_ref) {
        reject(errors, shard.id, 'missing or conflicting graveyard entry', 'graveyard');
      }
    } else if (prior) reject(errors, shard.id, 'previously cut', 'resurrected');
    if (Date.parse(shard.updated_at) > now) reject(errors, shard.id, 'future update');
    const expires = deadline(shard);
    if (expires !== undefined && expires < now) {
      stuck.add(shard.id);
      reject(errors, shard.id, 'expired TTL at ' + new Date(expires).toISOString(), 'stuck');
    }
  }
  return { ok: !errors.length, errors, shards, graves, stuck };
}
