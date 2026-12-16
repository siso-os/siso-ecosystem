// The three P-46 cases (Lane 04 §2.6): pinned SHA, held-out probe files, seed bug, probe command.
// guard-dedupe pins cf82d5d, not the 9f71fe2 in §2.6: S-021's guard and probe land in cf82d5d (9f71fe2 predates them).
export const CASES = {
  'lint-rule-add': {
    repo: 'siso-ecosystem', sha: '31cd649',
    hold: ['packages/lint/ast-grep/rule-tests/ban-empty-catch-test.yml', 'packages/lint/ast-grep/rule-tests/__snapshots__/ban-empty-catch-snapshot.yml'],
    seed: [{ file: 'packages/lint/ast-grep/rules/ban-empty-catch.yml', find: "    - pattern: $PROMISE.catch(() => {})\n    - pattern: $PROMISE.catch(($ERR) => {})\n    - pattern: $PROMISE.catch(function() {})\n    - pattern: $PROMISE.catch(function($ERR) {})\n", replace: '' }],
    probe: 'ast-grep test -c sgconfig.yml --filter ban-empty-catch',
  },
  'money-minor-unit': {
    repo: 'app-v3', sha: '1866c09',
    hold: [],
    seed: [{ file: 'packages/contract/money.ts', find: 'for (let k = 0; left > 0n; k = (k + 1) % order.length)', replace: 'for (let k = 1; left > 0n; k = (k + 1) % order.length)' }],
    probeFiles: [['split-probe.mts', 'split-probe.mts']],
    probe: 'node --test split-probe.mts',
  },
  'guard-dedupe': {
    repo: 'siso-token-factory', sha: 'cf82d5d',
    hold: ['packages/token-factory/compute-pool.test.ts', 'bench/fixtures/scars/S-021.json'],
    seed: [
      { file: 'packages/token-factory/integrity.core.ts', find: "      } else if (engineFamily(r.engine) !== engineFamily(m.engine)) {\n        problems.push(`${m.id} (${m.engine}) is promoted on ${rid}, which ran ${r.engine}`);\n      }\n", replace: '      }\n' },
      { file: 'packages/token-factory/integrity.core.ts', find: "    } else if (UNCENSORED_ALIAS.test(alias) && !m.tags.includes('uncensored')) {\n      problems.push(`alias ${alias} promises an uncensored model but targets ${target}, which is not tagged uncensored`);\n    }\n", replace: '    }\n' },
    ],
    probe: 'node --test --test-name-pattern "S-021" packages/token-factory/compute-pool.test.ts',
  },
};
