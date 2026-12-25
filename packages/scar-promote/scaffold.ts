// scaffoldAstGrepRule: the files that make a class of failure a Bedrock rule. The text is made from the class alone: no word of the
// client's scar goes in, neither its id nor its title. What the caller brings (a pattern, examples) goes through the fence.
import { renderRuleTestYaml, renderRuleYaml } from '../compound/scar-to-rule.api.ts';
import { err, ok, type Parsed } from '../contract/index.ts';
import { UNIVERSAL_CLASSES, type RuleSpec } from './classes.ts';
import { checkOssFence, type FenceText } from './fence.ts';
import { CLASS_ID } from './scan.ts';

export interface ScaffoldInput {
  readonly universalClass: string;
  /** Needed when the class has no rule of its own yet. */
  readonly rule?: RuleSpec;
  /** Names that must not appear. Required, so that nobody forgets it; an empty list is refused. */
  readonly denyTerms: readonly string[];
}
export interface Scaffold { readonly ruleId: string; readonly rule: RuleSpec; readonly files: readonly FenceText[] }

/** The same input always gives the same bytes. An error says what is missing, or what would have leaked. */
export function scaffoldAstGrepRule(input: ScaffoldInput): Parsed<Scaffold> {
  const cls = input.universalClass, rule = input.rule ?? UNIVERSAL_CLASSES.find((c) => c.id === cls)?.rule;
  if (!CLASS_ID.test(cls)) return err('the class must be two or more words, kebab-case');
  if (input.denyTerms.every((t) => t.trim() === '')) return err('the fence needs a deny list: without one a client name would pass');
  // An empty rule that matches nothing would look like a guard.
  if (rule === undefined) return err(`no rule is known for ${cls}: bring a pattern, a message, bad and good examples`);
  if ([rule.pattern, rule.message].some((s) => s.trim() === '') || rule.bad.length === 0 || rule.good.length === 0) {
    return err('a rule needs a pattern, a message, and at least one bad and one good example');
  }
  const ruleId = `universal-${cls}`;
  const link = {
    title: cls.replaceAll('-', ' '), universalClass: cls, astGrepRule: ruleId, machineGuard: 'packages/lint/ast-grep/scar-rules.test.ts',
    safeToDeleteWhen: 'The language, the type checker or a library makes this mistake impossible.',
  };
  const files: FenceText[] = [
    { path: `rules/${ruleId}.yml`, text: renderRuleYaml(ruleId, 'typescript', 'error', rule.message, rule.pattern) },
    { path: `rule-tests/${ruleId}-test.yml`, text: renderRuleTestYaml(ruleId, rule.good, rule.bad) },
    { path: `scars/${ruleId}.json`, text: `${JSON.stringify(link, null, 2)}\n` },
  ];
  const leaks = checkOssFence(files, input.denyTerms);
  if (leaks.length > 0) return err(`the fence refused it: ${leaks.map((l) => `${l.where}: ${l.rule}, ${l.hint}`).join('; ')}`);
  return ok({ ruleId, rule, files });
}
