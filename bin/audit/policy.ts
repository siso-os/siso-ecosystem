// Replay evidence against policies. No HTTP requests, model calls or policy hooks.
import { parseJson } from '../../packages/contract/contract.api.ts';
import { count, findings, json, name, names, record, rows } from './input.ts';

export const policyUsage = `  receipt SIGNED.json WANT.json  verify a release against independently pinned keys
  access RESPONSES.json          check allow/deny outcomes and forbidden canaries
  copy COPY.json                 check public fields for denied terms and domains
  oss-fast PLAN.json             scan text and deny terms through oss_gate_fast
  slots TABLE.json               check host capability extensions for collisions
  actions TRANSITIONS.json       check proposal state changes against the action graph
`;

function strings(value: unknown) {
  return Object.fromEntries(Object.entries(record(value)).map(([key, text]) => [key, name(text)]));
}

export async function receipt(file: string, wanted: string) {
  const want = record(json(wanted), ['commit', 'now', 'maxAgeMs', 'requiredSteps', 'needsReal', 'services', 'keys']);
  const { evaluateReleaseReceipt } = await import('../../packages/deploy/index.ts');
  const result = evaluateReleaseReceipt(json(file), {
    commit: name(want['commit']), now: count(want['now']), maxAgeMs: count(want['maxAgeMs'], 1),
    requiredSteps: rows(want['requiredSteps']).map(name), needsReal: names(want['needsReal']),
    services: rows(want['services']).map(name), keys: strings(want['keys']),
  });
  return { ok: result.allow, reasons: result.reasons };
}

async function access(input: unknown) {
  const { evaluateAccessResponse } = await import('../../packages/rewrite-gates/index.ts');
  return findings(rows(input).flatMap((item, index) => {
    const { decision, status, body, headers, forbiddenCanaries } = record(item, ['decision', 'status', 'body', 'headers', 'forbiddenCanaries']);
    if ((decision !== 'allow' && decision !== 'deny') || typeof body !== 'string') throw new Error('expected decision and response body');
    return evaluateAccessResponse({ expectation: { decision }, status: count(status, 100, 599), body,
      headers: strings(headers), forbiddenCanaries: names(forbiddenCanaries) }).map(issue => ({ index, code: issue.code }));
  }));
}

async function slots(input: unknown) {
  const { base, extensions } = record(input, ['base', 'extensions']);
  const table = Object.fromEntries(Object.entries(record(base)).map(([cap, value]) => {
    const { description, defaultRoles } = record(value, ['description', 'defaultRoles']);
    return [cap, { description: name(description), defaultRoles: names(defaultRoles) }];
  }));
  const additions = Object.fromEntries(Object.entries(record(extensions)).map(([id, value]) => {
    const { cap, description, defaultRoles, override } = record(value, ['cap', 'description', 'defaultRoles', 'override']);
    if (override !== undefined && typeof override !== 'boolean') throw new Error('expected boolean override');
    return [id, { cap: name(cap), description: name(description), defaultRoles: names(defaultRoles), override: override === true }];
  }));
  if (!Object.keys(additions).length) throw new Error('expected capability extensions');
  const { mergeAccessTable, SlotValidationError } = await import('../../packages/kit/index.ts');
  try { return { ok: true, capabilities: Object.keys(mergeAccessTable(table, additions)).toSorted() }; }
  catch (error) {
    if (error instanceof SlotValidationError) return findings(error.findings);
    throw error;
  }
}

async function ossFast(input: unknown) {
  const row = record(input, ['denyTerms', 'text']);
  const terms = names(row['denyTerms']);
  if (terms.some(term => /[\r\n]/.test(term)) || typeof row['text'] !== 'string') {
    throw new Error('expected single-line denyTerms and string text');
  }
  const { run } = await import('../../packages/blood-tools/index.ts');
  const envelope = `siso.oss-gate/1 terms=${terms.length}\n${[...terms, row['text']].join('\n')}`;
  const result = run('oss_gate_fast', Buffer.from(envelope, 'utf8').toString('latin1'), { onUntrusted: 'ts' });
  if (result.exit !== 0 && result.exit !== 1) throw new Error('oss_gate_fast rejected input envelope');
  const parsed = record(parseJson(Buffer.from(result.out, 'latin1').toString('utf8')));
  return { ok: result.exit === 0 && parsed['ok'] === true, by: result.by, bytes: parsed['bytes'], findings: parsed['findings'] };
}

export async function policy(command: string, file: string) {
  switch (command) {
    case 'access': return access(json(file));
    case 'oss-fast': return ossFast(json(file));
    case 'slots': return slots(json(file));
    case 'copy': {
      const { fields, denyTerms, allowDomains } = record(json(file), ['fields', 'denyTerms', 'allowDomains']);
      const copy = Object.entries(strings(fields)).map(([field, text]) => ({ field, text, public: true }));
      if (!copy.length) throw new Error('expected public copy');
      return (await import('../../packages/rewrite-gates/index.ts')).checkPublicCopy(copy, names(denyTerms), names(allowDomains));
    }
    case 'actions': {
      const { ACTION_STATES, canTransition } = await import('../../packages/llm-fence/index.ts');
      return findings(rows(json(file)).flatMap((item, index) => {
        const { from, event } = record(item, ['from', 'event']);
        const state = ACTION_STATES.find(s => s === from);
        if (!state || (event !== 'confirm' && event !== 'cancel' && event !== 'complete' && event !== 'fail' && event !== 'undo')) {
          throw new Error('unknown action state or event');
        }
        return canTransition(state, event) ? [] : [{ index, from, event }];
      }));
    }
    default: return undefined;
  }
}
