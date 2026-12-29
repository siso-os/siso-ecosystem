// Compare artifacts with their declared budgets, dependencies and inputs.
import { realpathSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { count, findings, json, name, record, rows } from './input.ts';

export const qualityUsage = `  graph PLAN.json                lint problem graph dependencies and review dates
  organ EVAL.json                check accessibility and measured improvement
  brief INDEX.json PLAN.json     require complete cited answers within a byte limit
  trace-key TRACE.json           recompute the traced input key in the current directory
`;

function measure(value: unknown, max = Number.MAX_SAFE_INTEGER) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > max) throw new Error('invalid measurement');
  return value;
}
function metrics(value: unknown) {
  const { id, passRate, mutantKills, lines, latencyMs } = record(value, ['id', 'passRate', 'mutantKills', 'lines', 'latencyMs']);
  return { id: name(id), passRate: measure(passRate, 1), mutantKills: count(mutantKills), lines: count(lines), latencyMs: measure(latencyMs) };
}
async function organ(input: unknown) {
  const { baseline, candidate } = record(input, ['baseline', 'candidate']);
  const row = record(candidate, ['organ', 'version', 'wcagContrastMin', 'mobile390Pass', 'desktop1280Pass', 'ariaErrors', 'metrics']);
  const { mobile390Pass, desktop1280Pass } = row;
  const { CANONICAL_UI_ORGANS, evaluateOrganPromotion } = await import('../../packages/ui-recipes/index.ts');
  const id = CANONICAL_UI_ORGANS.find(value => value === row['organ']);
  if (!id || typeof mobile390Pass !== 'boolean' || typeof desktop1280Pass !== 'boolean') throw new Error('expected known organ and viewport flags');
  const result = evaluateOrganPromotion(metrics(baseline), {
    organ: id, version: name(row['version']), wcagContrastMin: measure(row['wcagContrastMin'], 21),
    mobile390Pass, desktop1280Pass, ariaErrors: count(row['ariaErrors']), metrics: metrics(row['metrics']),
  });
  return { ok: result.admitted, ...result };
}

export async function brief(file: string, plan: string) {
  const { question, bytes } = record(json(plan), ['question', 'bytes']);
  const { loadIndex, worldBrief } = await import('../../packages/knowledge/index.ts');
  const answer = worldBrief(loadIndex(file), name(question), count(bytes, 1));
  return { ok: answer.length > 0, answer, bytes: Buffer.byteLength(answer) };
}

async function traceKey(input: unknown) {
  const { trace, salt, expected } = record(input, ['trace', 'salt', 'expected']);
  const { parseTrace, inputsKey } = await import('../../packages/deploy/index.ts');
  const root = realpathSync('.'), inputs = parseTrace(name(trace), root);
  if (!inputs.length) throw new Error('no workspace inputs');
  for (const item of inputs) {
    const path = resolve(root, item.path);
    if (statSync(path, { throwIfNoEntry: false }) && realpathSync(path) !== path) throw new Error('symlink in traced input');
  }
  const key = inputsKey(root, name(salt), inputs);
  return { ok: key === name(expected), key, inputs: inputs.length };
}

export async function quality(command: string, file: string) {
  switch (command) {
    case 'organ': return organ(json(file));
    case 'trace-key': return traceKey(json(file));
    case 'graph': {
      const { nodes, asOf } = record(json(file), ['nodes', 'asOf']);
      const { isValidUtcDay } = await import('../../packages/testloop/index.ts');
      if (typeof asOf !== 'string' || !isValidUtcDay(asOf)) throw new Error('expected UTC day');
      return findings((await import('../../packages/think/index.ts')).lintGraph(rows(nodes), asOf));
    }
    default: return undefined;
  }
}
