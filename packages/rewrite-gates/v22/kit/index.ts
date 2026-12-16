// Bedrock v2.2 lint pack: public surface. Four structural gates (pure functions + disk wrappers), the shared report
// shape, and the ids of the v3 ast-grep rules and the oxlint config files this pack ships.
export * from '../gates/index.ts';

/** Default-floor rules (packages/lint/ast-grep/rules, run by `npm run sg`). */
export const AST_GREP_RULES: readonly string[] = [
  'v3-symlink-main-guard', 'v3-prod-null-port-stub', 'v3-delete-before-await', 'v3-mutating-array-sort',
  'v3-dynamic-regex-redos', 'v3-number-money-subtract', 'v3-hardcoded-export-limit', 'v3-for-update-without-advisory-lock',
];

/** Opt-in rules (packages/lint/ast-grep/opt-in/sgconfig.yml): Layer-1 owned or not yet proven zero-FP. */
export const AST_GREP_OPT_IN_RULES: readonly string[] = [
  'v3-optional-safety-cap', 'v3-raw-cross-boundary-key', 'v3-unsafe-status-precedence', 'v3-entityless-loop-error-log', 'v3-unguarded-mutation',
];

/** Opt-in oxlint configs: the default floor stays packages/lint/oxlint.json + oxlint.typeaware.json. */
export const OXLINT_CONFIGS: readonly string[] = ['packages/lint/oxlint-v22/oxlint.v22.json', 'packages/lint/oxlint-v22/oxlint.typeaware.v22.json'];
