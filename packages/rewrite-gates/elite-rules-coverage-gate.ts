// elite-rules-coverage-gate: a rule written down in a JSON corpus is not enforced until a machine gate runs it and a
// planted-bug fixture proves the gate turns red. This gate maps every rule id 1-to-1 to an active gate and a fixture
// pair, and fails closed on prose-only rules, rules mapped twice, gates mapped to no rule, missing files, and (when a
// runner is supplied) a fixture the gate does not actually catch.
import { finding, isRecord, report, stringField } from './types.ts';
import type { Finding, GateReport } from './types.ts';

const GATE = 'elite-rules-coverage';

export interface CorpusRule {
  readonly id: string;
  readonly enforcementLayer: string;
}

export interface RuleGateMapping {
  readonly ruleId: string;
  /** Repo-relative path of the gate (a lint rule file, an ast-grep rule, a gate module). */
  readonly gate: string;
  readonly active: boolean;
  /** Planted-bug fixture: the gate must report it. */
  readonly badFixture: string;
  /** Clean twin: the gate must accept it. */
  readonly goodFixture: string;
}

export interface CoverageInput {
  readonly rules: readonly CorpusRule[];
  readonly mappings: readonly RuleGateMapping[];
  /** Does a repo-relative path exist? Injected so the check stays pure. */
  readonly exists: (path: string) => boolean;
  /** Optional: runs one gate on one fixture and says whether it reported a violation. */
  readonly flags?: (mapping: RuleGateMapping, fixture: string) => boolean;
}

/** Enforcement layers that are only words. A rule in one of these is prose, not a gate. */
export const PROSE_LAYERS: readonly string[] = ['prose', 'doc', 'docs', 'review', 'manual', 'convention', 'guideline', ''];

/** Parses `{ rules: [{ id, enforcementLayer }] }`; malformed rows become findings, not crashes. */
export function parseCorpus(json: unknown): { readonly rules: CorpusRule[]; readonly errors: string[] } {
  const rules: CorpusRule[] = [];
  const errors: string[] = [];
  const list = isRecord(json) ? json['rules'] : undefined;
  if (!Array.isArray(list)) return { rules, errors: ['corpus has no `rules` array'] };
  for (const [index, row] of list.entries()) {
    const id = isRecord(row) ? stringField(row, 'id') : undefined;
    if (!isRecord(row) || id === undefined || id.trim() === '') {
      errors.push(`rules[${index}] has no string id`);
      continue;
    }
    rules.push({ id, enforcementLayer: stringField(row, 'enforcementLayer') ?? '' });
  }
  return { rules, errors };
}

/** Parses `{ mappings: [...] }` with the same fail-soft-into-findings behaviour. */
export function parseMappings(json: unknown): { readonly mappings: RuleGateMapping[]; readonly errors: string[] } {
  const mappings: RuleGateMapping[] = [];
  const errors: string[] = [];
  const list = isRecord(json) ? json['mappings'] : undefined;
  if (!Array.isArray(list)) return { mappings, errors: ['mapping file has no `mappings` array'] };
  for (const [index, row] of list.entries()) {
    if (!isRecord(row)) {
      errors.push(`mappings[${index}] is not an object`);
      continue;
    }
    const ruleId = stringField(row, 'ruleId');
    const gate = stringField(row, 'gate');
    const badFixture = stringField(row, 'badFixture');
    const goodFixture = stringField(row, 'goodFixture');
    if (ruleId === undefined || gate === undefined || badFixture === undefined || goodFixture === undefined) {
      errors.push(`mappings[${index}] needs ruleId, gate, badFixture and goodFixture strings`);
      continue;
    }
    mappings.push({ ruleId, gate, badFixture, goodFixture, active: row['active'] === true });
  }
  return { mappings, errors };
}

export function checkCoverage(input: CoverageInput): GateReport {
  const findings: Finding[] = [];
  const ruleIds = new Set<string>();
  for (const rule of input.rules) {
    if (ruleIds.has(rule.id)) findings.push(finding(GATE, 'RULE_DUPLICATE', 'hard', rule.id, 'rule id appears twice in corpus'));
    ruleIds.add(rule.id);
    if (PROSE_LAYERS.includes(rule.enforcementLayer.trim().toLowerCase())) {
      findings.push(finding(GATE, 'PROSE_ONLY', 'hard', rule.id, `enforcementLayer "${rule.enforcementLayer}" is not a machine gate`));
    }
  }
  if (input.rules.length === 0) findings.push(finding(GATE, 'EMPTY_CORPUS', 'hard', '(corpus)', 'no rules; coverage is vacuous'));
  const byRule = new Map<string, RuleGateMapping[]>();
  for (const m of input.mappings) byRule.set(m.ruleId, [...(byRule.get(m.ruleId) ?? []), m]);
  const gateOwners = new Map<string, string>();
  let proven = 0;
  for (const rule of input.rules) {
    const maps = byRule.get(rule.id) ?? [];
    if (maps.length === 0) {
      findings.push(finding(GATE, 'UNMAPPED_RULE', 'hard', rule.id, 'no gate enforces this rule'));
      continue;
    }
    if (maps.length > 1) findings.push(finding(GATE, 'RULE_MAPPED_TWICE', 'hard', rule.id, `${maps.length} mappings; want exactly 1`));
    for (const m of maps) {
      const owner = gateOwners.get(m.gate);
      if (owner !== undefined && owner !== m.ruleId) {
        findings.push(finding(GATE, 'GATE_SHARED', 'hard', m.gate, `gate serves both ${owner} and ${m.ruleId}; want 1-to-1`));
      }
      gateOwners.set(m.gate, m.ruleId);
      if (!m.active) findings.push(finding(GATE, 'GATE_INACTIVE', 'hard', rule.id, `gate ${m.gate} is switched off`));
      const files = [{ label: 'gate', path: m.gate }, { label: 'bad fixture', path: m.badFixture }, { label: 'good fixture', path: m.goodFixture }];
      for (const file of files) {
        if (!input.exists(file.path)) {
          findings.push(finding(GATE, 'FILE_MISSING', 'hard', rule.id, `${file.label} ${file.path} does not exist`));
        }
      }
      if (m.badFixture === m.goodFixture) findings.push(finding(GATE, 'FIXTURE_SAME', 'hard', rule.id, 'bad and good fixture are one file'));
      if (input.flags === undefined) continue;
      const catches = input.flags(m, m.badFixture);
      const clean = !input.flags(m, m.goodFixture);
      if (!catches) findings.push(finding(GATE, 'FIXTURE_NOT_CAUGHT', 'hard', rule.id, 'gate stays green on its planted bug'));
      if (!clean) findings.push(finding(GATE, 'FIXTURE_FALSE_POSITIVE', 'hard', rule.id, 'gate flags its clean twin'));
      if (catches && clean) proven += 1;
    }
  }
  for (const m of input.mappings) {
    if (!ruleIds.has(m.ruleId)) findings.push(finding(GATE, 'ORPHAN_MAPPING', 'hard', m.ruleId, 'mapping names no corpus rule'));
  }
  return report(GATE, findings, { rules: ruleIds.size, mappings: input.mappings.length, proven });
}
