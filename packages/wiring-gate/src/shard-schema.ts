import { statSync } from 'node:fs';
import { resolve } from 'node:path';
import { isoDay } from '../../contract/contract.api.ts';
import {
  capture, choice, expand, globRoot, integer, json, list, object, optional, read, reject, stringWhere, text, walk,
  type Issue, type Output,
} from './input.ts';

export const pillars = ['bedrock', 'agency-os', 'agent-os', 'great-library'] as const;
export const stages = ['found', 'reasoned', 'admitted', 'wired', 'proven', 'cut'] as const;
export const kinds = ['code', 'research', 'pattern', 'contract', 'url_pack', 'benchmark'] as const;
export const slug = stringWhere(s => /^[a-z0-9]+(?:[.-][a-z0-9]+)*$/.test(s), 'lowercase slug');
const subPillar = stringWhere(s => /^[a-z0-9]+(?:[._/-][a-z0-9]+)*$/.test(s), 'slash-separated slugs');
const timestamp = stringWhere(s => /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(s)
  && isoDay(s.slice(0, 10)) !== null && Number.isFinite(Date.parse(s)) && !s.includes('T24:'), 'UTC ISO timestamp');

const source = object({
  type: choice('url', 'repo', 'paper', 'file'), ref: text, commit: optional(text), note: optional(text),
});
const receipt = object({ command: text, before: optional(text), after: text, verified_at: timestamp });
const schema = object({
  schema: choice('siso.shard/1'), id: slug, title: text, kind: choice(...kinds), pillar: choice(...pillars),
  sub_pillar: subPillar, tier: integer(0, 3), stage: choice(...stages), why_10x: text,
  reasoning: list(text, 0), sources: list(source), success_criteria: optional(text), falsifier: optional(text),
  target_consumers: optional(list(text, 0)), wired_in: optional(list(object({ repo: text, path: text, symbol: optional(text) }), 0)),
  proof_receipt: optional(receipt), cut_reason: optional(text), graveyard_ref: optional(text),
  created_at: timestamp, updated_at: timestamp, ttl_days: optional(integer(1)),
  stage_entered_at: optional(timestamp), renewal: optional(object({ at: timestamp, reason: text })),
});

export type Shard = Output<typeof schema>;
type Stage = Shard['stage'];

export function validateStageTransition(from: unknown, to: unknown) {
  const errors: Issue[] = [];
  const stage = choice(...stages);
  if (stage(from, 'from', errors) && stage(to, 'to', errors)) {
    if (from === 'cut' || (to !== 'cut' && stages.indexOf(to) !== stages.indexOf(from) + 1)) {
      reject(errors, 'stage', `illegal transition ${from} -> ${to}`, 'transition');
    }
  }
  return { ok: !errors.length, errors };
}

export function webUrl(ref: string): boolean {
  if (!/^https?:\/\/[^\s]+$/i.test(ref) || !URL.canParse(ref)) return false;
  const url = new URL(ref);
  return !url.username && !url.password;
}

function requiredFields(s: Shard, path: string, errors: Issue[]) {
  const need = (field: keyof Shard, present: unknown) => {
    if (!present) reject(errors, path + '.' + field, 'required at ' + s.stage, 'required');
  };
  // Cut is a terminal branch from every live stage, including untested discoveries.
  if (s.stage === 'cut') {
    need('cut_reason', s.cut_reason);
    need('graveyard_ref', s.graveyard_ref);
    return;
  }
  const reached = (stage: Stage) => stages.indexOf(s.stage) >= stages.indexOf(stage);
  if (reached('reasoned')) {
    need('reasoning', s.reasoning.length);
    need('success_criteria', s.success_criteria);
    need('falsifier', s.falsifier);
  }
  if (reached('admitted')) need('target_consumers', s.target_consumers?.length);
  if (reached('wired')) need('wired_in', s.wired_in?.length);
  if (s.stage === 'proven') need('proof_receipt', s.proof_receipt);
}

export function validateShard(value: unknown, path = 'shard') {
  const errors: Issue[] = [];
  if (!schema(value, path, errors)) return { ok: false as const, errors };
  requiredFields(value, path, errors);
  for (const [i, sourceRef] of value.sources.entries()) {
    if (sourceRef.type === 'url' && !webUrl(sourceRef.ref)) reject(errors, `${path}.sources[${i}].ref`, 'expected HTTP(S) URL');
  }
  if (value.kind === 'url_pack' && !value.sources.some(s => webUrl(s.ref))) reject(errors, path + '.sources', 'URL pack needs a URL');
  const entered = Date.parse(value.stage_entered_at ?? value.created_at);
  const updated = Date.parse(value.updated_at);
  if (entered < Date.parse(value.created_at) || entered > updated) reject(errors, path, 'expected creation <= stage entry <= update');
  if (value.renewal && (Date.parse(value.renewal.at) < entered || Date.parse(value.renewal.at) > updated)) {
    reject(errors, path + '.renewal.at', 'renewal outside current stage');
  }
  if (value.proof_receipt && Date.parse(value.proof_receipt.verified_at) > updated) {
    reject(errors, path + '.proof_receipt.verified_at', 'proof after last update');
  }
  return errors.length ? { ok: false as const, errors } : { ok: true as const, errors, shard: value };
}

export function validateShardDirectory(input: string) {
  const errors: Issue[] = [];
  const shards: Shard[] = [];
  const ids = new Set<string>();
  const absolute = resolve(input);
  const root = globRoot(absolute) ?? absolute;
  const paths = capture(errors, input, () => {
    const files = root !== absolute || statSync(absolute).isFile() ? expand('.', absolute) : walk(absolute);
    const matches = files.filter(f => f.endsWith('.shard.json'));
    if (!matches.length) throw new Error('no *.shard.json files');
    return matches;
  });
  for (const file of paths ?? []) {
    const result = capture(errors, file, () => validateShard(json(read(file)), file));
    if (!result) continue;
    if (!result.ok) errors.push(...result.errors);
    else if (ids.has(result.shard.id)) reject(errors, file, 'duplicate shard ' + result.shard.id, 'duplicate');
    else {
      ids.add(result.shard.id);
      shards.push(result.shard);
    }
  }
  return { ok: !errors.length, errors, shards, root: root.endsWith('.shard.json') ? resolve(root, '..') : root };
}
