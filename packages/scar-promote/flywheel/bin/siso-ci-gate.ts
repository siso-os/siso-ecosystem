// Optional flywheel checks run in a worker with the CI child environment. Only summary fields leave this process.
import { readFileSync } from 'node:fs';
import { isRecord, parseStrictJson } from '../../../contract/contract.api.ts';
import { curatorGate, evaluateCostLedger, type SpendEvent } from '../index.ts';

function document(path: string) {
  const parsed = parseStrictJson(readFileSync(path, 'utf8'));
  if (!parsed.ok || !isRecord(parsed.value)) throw new Error('expected a JSON object in ' + path);
  return parsed.value;
}

async function curate(base: string, head: string, file: string) {
  const { id, action, paths, moves, merge, target } = document(file);
  if (typeof id !== 'string' || !id || typeof action !== 'string' || !action || !Array.isArray(paths)
    || !paths.length || !paths.every(p => typeof p === 'string' && p.length > 0)
    || typeof moves !== 'string' || !['K', 'E', 'V', 'R', 'L'].includes(moves)
    || typeof merge !== 'string' || !['auto-Z', 'serial-Δ', 'curate'].includes(merge)
    || (target !== undefined && typeof target !== 'string')) throw new Error('invalid curator item');
  const item = { id, action, paths, moves, merge, ...(target === undefined ? {} : { target }) };
  const result = await curatorGate(base, head, item);
  const failed = Object.keys(result.conditions).filter(key => !result.conditions[key]?.ok);
  return { ok: result.verdict === 'ACCEPT', verdict: result.verdict, failed };
}

const count = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;

function spend(value: unknown): value is SpendEvent {
  return isRecord(value) && typeof value['clientSlug'] === 'string' && typeof value['route'] === 'string'
    && ['cashCents', 'shadowListCents', 'acceptedChanges', 'slotCapacityUnits', 'slotUsedUnits'].every(key => count(value[key]));
}

function checkCosts(path: string) {
  const { events, clientCapsCents } = document(path);
  if (!Array.isArray(events) || !events.length || !events.every(spend) || !isRecord(clientCapsCents)) throw new Error('invalid cost ledger');
  const caps: Record<string, number> = {};
  for (const [key, cap] of Object.entries(clientCapsCents)) {
    if (!count(cap)) throw new Error('invalid cost cap');
    caps[key] = cap;
  }
  if (events.some(event => !Object.hasOwn(caps, event.clientSlug))) throw new Error('missing cost cap');
  const report = evaluateCostLedger(events, caps);
  return { ok: !report.anyCapExceeded, exceeded: report.clients.filter(row => row.capExceeded).length };
}

async function main(args: string[]) {
  const [stage, first, head, item] = args;
  if (stage === 'curator-gate' && first && head && item && args.length === 4) return curate(first, head, item);
  if (stage === 'cost-ledger' && first && args.length === 2) return checkCosts(first);
  throw new Error('expected curator-gate BASE HEAD ITEM or cost-ledger INPUT');
}

const result = await main(process.argv.slice(2));
process.stdout.write(JSON.stringify(result) + '\n');
process.exitCode = result.ok ? 0 : 1;
