#!/usr/bin/env node
// Validate, project and cast spells, then record evidence for dormant stewards.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { field, isRecord, parseJson, readJsonOrNull } from '../packages/contract/contract.api.ts';
import { loadRegistry } from '../packages/knowledge/god-questions/index.ts';
import { compileSpells, composeRealm, emitEcho, evaluateSteward, scanSpells, validOutput } from '../packages/think/spells/index.ts';
import { estimateTokens } from '../packages/think/index.ts';

const USAGE = 'usage: spell validate | compile [target] [--verify] | cast <id> [realm] | cast superintelligence --check <json>\n'
  + '  echo|gq-echo <id> <json> | [SISO_GOD_QUESTIONS_BANK=<dir>] gq-lookup <id> | steward-check <id> [proposedTokens] [--record-wake]';

function lookup(repo: string, id: string, env: NodeJS.ProcessEnv) {
  const dir = join(repo, 'GOD-QUESTIONS'), bank = env['SISO_GOD_QUESTIONS_BANK'];
  if (!/^[MP]GQ-/.test(id)) return loadRegistry(join(dir, 'registry')).records.find(q => q.id === id);
  for (const d of [...bank ? [bank] : [], join(dir, 'moonshot-pack')]) {
    const file = join(d, id.startsWith('PGQ-') ? 'pantheon-16-realms.jsonl' : 'moonshot-questions.jsonl');
    const row = existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').map(parseJson).find(q => field(q, 'id') === id) : undefined;
    const context = field(readJsonOrNull(join(d, 'context.json')), id);
    if (isRecord(row)) return { ...isRecord(context) ? context : {}, ...row };
  }
  return undefined;
}

export function spellCli(args: readonly string[], repo = process.cwd(), print = (s: string) => process.stdout.write(s + '\n'), env = process.env): number {
  const [verb, id, arg, answer] = args;
  const show = (value: unknown) => { print(JSON.stringify(value)); return 0; };
  try {
    if (verb === 'validate') return show(scanSpells(repo).map(s => s.id));
    if (verb === 'compile') {
      const target = id === '--verify' ? repo : id;
      return show(compileSpells(repo, target, args.includes('--verify')));
    }
    if (!id) { print(USAGE); return 2; }
    if (verb === 'gq-lookup') {
      const q = lookup(repo, id, env);
      return q ? show(q) : 1;
    }
    if (verb === 'echo' || verb === 'gq-echo') {
      if (!arg) { print(USAGE); return 2; }
      const accepted = emitEcho(repo, verb === 'echo' ? 'spell' : 'gq', id, parseJson(arg));
      return accepted ? show({ accepted }) : 1;
    }
    if (verb === 'steward-check' && /^[MP]?GQ-/.test(id)) {
      if (!lookup(repo, id, env)) return 1;
      return show(evaluateSteward(repo, { question: id }, Date.now(), 0, 0, 0, args.includes('--record-wake')));
    }
    const spell = scanSpells(repo).find(s => s.id === id);
    if (!spell) throw new Error('Unknown spell');
    if (verb === 'steward-check') {
      const before = estimateTokens(spell.body);
      const after = !arg || arg === '--record-wake' ? before : Number(arg);
      return show(evaluateSteward(repo, spell, Date.now(), before, after, 0, args.includes('--record-wake')));
    }
    if (verb === 'cast') {
      if (id === 'superintelligence' && arg === '--check') return answer && validOutput(parseJson(answer)) ? 0 : 1;
      print(id === 'superintelligence' ? composeRealm(arg ?? 'general', spell.maxTokens) : spell.body);
      return 0;
    }
    print(USAGE);
    return 2;
  } catch (error) {
    print(error instanceof SyntaxError ? 'Invalid JSON' : String(error));
    return 1;
  }
}

if (import.meta.main) process.exitCode = spellCli(process.argv.slice(2));
