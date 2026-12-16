import { isRecord } from '../contract/contract.api.ts';
import { estimateTokens } from '../think/index.ts';

const REALMS = {
  architecture: ['Draw the dependency graph. Cut a cycle. Rehearse rollback at the narrowest boundary.', 'Ecology: which single loss cascades across species?'],
  ui: ['Walk the task by keyboard. Remove motion on frequent actions. Compare cold completion times.', 'Music: where would a rest improve timing?'],
  security: ['Mark trust boundaries. Minimize authority. Review each grant.', 'Aviation: require two independent approvals for irreversible changes.'],
  database: ['State the invariant. Replay concurrent writes. Compare with serial execution.', 'Accounting: reconcile both sides of each transfer.'],
  strategy: ['Name the binding constraint. Price the bypass. Test one reversible offer.', 'Biology: which niche remains when resources shrink?'],
  debugging: ['Reproduce once. Bisect the first divergence. Pin the minimal failing input.', 'Medicine: distinguish two diagnoses with one observation.'],
  performance: ['Measure p95 under load. Split waiting from work. Cut a round trip before tuning.', 'Game design: assign a frame budget to each stage.'],
  general: ['Pick a metric. Measure the baseline. Change one variable and compare.', 'Cartography: mark the missing terrain before choosing a route.'],
};

const FIELDS = ['DELETED', 'PHYSICS_FLOOR', 'KILLS_IT', 'DECISIVE_PROBE'];

export function composeRealm(realm: string, maxTokens = 650): string {
  const entry = Object.entries(REALMS).find(([name]) => name === realm);
  if (!entry) throw new Error('Unknown realm');
  const [operators, lens] = entry[1];
  const prompt = [
    'A / Musk 5-Step: question each requirement, delete, simplify, accelerate, then automate. Idiot Index = current cost / physical floor.',
    'Hamming-Lakatos: is this the binding problem? Drop patches that predict nothing new.',
    'Platt-Pearl Rung-2: contrast two hypotheses with one cheap intervention.',
    'Deutsch Hard-to-Vary: vary a premise and show what breaks. Munger Inversion: name the path to failure.',
    'Russell-Wefald EVC: spend on another probe only if its expected decision value exceeds its cost.',
    `B / ${realm}: ${operators}`,
    `C / ${lens} Test the analogy against one local failure.`,
    `Return ${FIELDS.join(', ')}. Give a deletion with reason, a measured bound, a falsifier and an executable probe (exit 0/1/2).`,
  ].join('\n');
  if (estimateTokens(prompt) > Math.min(650, maxTokens)) throw new Error('Realm token budget exceeded');
  return prompt;
}

export function validOutput(value: unknown): boolean {
  if (!isRecord(value)) return false;
  return FIELDS.every(key => {
    const answer = value[key];
    return typeof answer === 'string' && /\S/.test(answer) && !/^(?:none|n\/a|todo|tbd)$/i.test(answer.trim());
  });
}
