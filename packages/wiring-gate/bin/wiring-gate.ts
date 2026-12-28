#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { audit } from '../src/audit.ts';
import { checkLifecycle } from '../src/checks/shard-lifecycle.ts';
import { buildIndex } from '../src/query.ts';
import { kinds, pillars, stages } from '../src/shard-schema.ts';

function emit(receipt: { ok: boolean }, summary?: string) {
  process.stdout.write((summary ?? JSON.stringify(receipt)) + '\n');
  if (!receipt.ok) process.exitCode = 1;
}

function run() {
  const [command, ...args] = process.argv.slice(2);
  const query = command === 'query';
  const direct = command === 'validate-shards' || query;
  const { values, positionals } = parseArgs({
    args, allowPositionals: true, options: {
      config: { type: 'string' }, dir: { type: 'string' }, pillar: { type: 'string' }, 'sub-pillar': { type: 'string' },
      stage: { type: 'string' }, kind: { type: 'string' }, text: { type: 'string' }, stuck: { type: 'boolean' },
      'urls-only': { type: 'boolean' }, summary: { type: 'boolean' }, json: { type: 'boolean' },
    },
  });
  for (const [key, value] of Object.entries(values)) {
    if (typeof value === 'string' && !value.trim()) throw new Error('empty --' + key);
    if (!query && !['dir', 'config', 'json'].includes(key)) throw new Error('query option --' + key);
  }
  const [path] = positionals;
  if (positionals.length > 1 || [values.config, values.dir, path].filter(Boolean).length > 1) throw new Error('expected one input');
  if (!direct && values.dir) throw new Error('expected --config');
  if (query && values.config) throw new Error('query expects a directory or glob');
  const input = values.dir ?? path ?? '.';
  if (query) {
    for (const [key, allowed] of Object.entries({ pillar: pillars, stage: stages, kind: kinds })) {
      const value = key === 'pillar' ? values.pillar : key === 'stage' ? values.stage : values.kind;
      if (value && !allowed.some(option => option === value)) throw new Error('unknown --' + key);
    }
    const index = buildIndex(input);
    const results = index.query({
      pillar: values.pillar, sub_pillar: values['sub-pillar'], kind: values.kind, stage: values.stage,
      text: values.text, stuck: values.stuck, urls_only: values['urls-only'],
    });
    const summary = values.summary && index.ok ? results.map(row => typeof row === 'string'
      ? row : `${row.id} (${row.stage}${row.stuck ? ', stuck' : ''}) ${row.title}${row.cut_reason ? ' — ' + row.cut_reason : ''}`
    ).join('\n') || 'No matches.' : undefined;
    const receipt = { ok: index.ok, errors: index.errors, results };
    emit(receipt, summary);
    return;
  }
  if (direct && !values.config) {
    const { ok, errors, shards, graves, stuck } = checkLifecycle(input);
    const receipt = { ok, errors, shards: shards.length, graveyard: graves.size, stuck: [...stuck] };
    emit(receipt);
    return;
  }
  const config = values.config ?? path ?? 'wiring-gate.config.json';
  switch (command) {
    case 'audit': return emit(audit(config));
    case 'check-pins': return emit(audit(config, 'pins'));
    case 'check-placement': return emit(audit(config, 'placement'));
    case 'check-orphans': return emit(audit(config, 'orphans'));
    case 'validate-shards': return emit(audit(config, 'shards'));
    default: throw new Error('expected validate-shards, query, check-pins, check-orphans, check-placement or audit');
  }
}

try {
  run();
} catch (error) {
  const message = error instanceof Error ? error.message : 'invalid input';
  const receipt = { ok: false, errors: [{ code: 'input', path: 'cli', message }] };
  emit(receipt);
}
