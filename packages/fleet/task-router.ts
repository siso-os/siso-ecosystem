// <100-token deterministic task router (`siso route <task|--list>`): maps common repo tasks to exact
// edit paths, golden example, <500ms fast verify command, and budget gate without grepping the tree.
export interface TaskRoute {
  readonly task: string;
  readonly edit: readonly string[];
  readonly example: string;
  readonly verify: string;
  readonly budget: string;
}

export const TASK_ROUTES: readonly TaskRoute[] = [
  {
    task: 'add-gate',
    edit: ['packages/gates/gates/<id>.ts', 'packages/gates/index.ts', 'rules.json'],
    example: 'packages/gates/gates/float-money.ts',
    verify: 'TZ=UTC node --test packages/gates/gates.test.ts',
    budget: 'node packages/gates/bin/siso-gates.ts --changed --fail-below T3',
  },
  {
    task: 'add-ast-rule',
    edit: ['packages/lint/ast-grep/rules/<id>.yml', 'packages/lint/ast-grep/rule-tests/<id>-test.yml'],
    example: 'packages/lint/ast-grep/rules/v2-command-injection.yml',
    verify: 'npx ast-grep test --skip-snapshot-tests -f <id>',
    budget: 'node bin/siso.ts bench --id ast-grep-1f',
  },
  {
    task: 'add-skill',
    edit: ['skills/<slug>/SKILL.md'],
    example: 'skills/siso-benchmark/SKILL.md',
    verify: 'TZ=UTC node evals/verify-skills.ts',
    budget: 'node bin/siso-cache-lint.ts (<=120 lines)',
  },
  {
    task: 'add-bench',
    edit: ['packages/bench/budgets.json', 'packages/bench/bench.test.ts'],
    example: 'packages/bench/budgets.json',
    verify: 'TZ=UTC node --test packages/bench/bench.test.ts',
    budget: 'node bin/siso.ts bench --check --runs 3',
  },
  {
    task: 'add-package',
    edit: ['packages/<name>/index.ts', 'layers.json', 'package.json'],
    example: 'packages/deploy/shadow/equiv/index.ts',
    verify: 'TZ=UTC node --test test/doors.test.ts',
    budget: 'node bin/siso-format-check.ts',
  },
  {
    task: 'speed-up-suite',
    edit: ['packages/testloop/compact-out.ts', 'packages/testloop/plan.ts', 'bin/siso-test.ts'],
    example: 'packages/testloop/compact-out.ts',
    verify: 'TZ=UTC node --test packages/testloop/compact-out.test.ts',
    budget: 'node bin/siso.ts bench --id unit-test-1f',
  },
  {
    task: 'upgrade-consumer',
    edit: ['packages/kit/adopt.ts', 'packages/kit/auto-update.ts', 'packages/kit/skills.ts'],
    example: 'packages/kit/adopt.ts',
    verify: 'TZ=UTC node --test packages/kit/adopt.test.ts',
    budget: 'node bin/siso.ts adopt --upgrade <repo> (0 conflicts)',
  },
  {
    task: 'add-security-rule',
    edit: ['packages/gates/v2/expanded-rules.ts', 'packages/gates/gates/secret-scan.ts', 'rules.json'],
    example: 'packages/engine/blood/gate_rules.blood',
    verify: 'TZ=UTC node --test packages/gates/gate-fixtures.test.ts',
    budget: 'node packages/gates/bin/siso-gates.ts --changed --fail-below T3',
  },
  {
    task: 'add-adr',
    edit: ['docs/adr/ADR-<NNN>-<slug>.md'],
    example: 'docs/adr/ADR-004-parallel-landing-and-3file-auditor-dx.md',
    verify: 'TZ=UTC node bin/siso-doc-gc.ts',
    budget: 'node bin/siso-unsourced-numbers.ts --check',
  },
  {
    task: 'cut-release',
    edit: ['package.json', 'shape-budget.json', 'BEDROCK-STATUS.json', 'REPO-MAP.md'],
    example: 'packages/deploy/release-gate.ts',
    verify: 'TZ=UTC node --test packages/deploy/release-gate.test.ts',
    budget: 'node bin/siso.ts sync-meta --check && node bin/siso-oss-check.ts --repo .',
  },
];

const ROUTE_BY_TASK: ReadonlyMap<string, TaskRoute> = new Map(TASK_ROUTES.map((r) => [r.task, r]));

export function getTaskRoute(task: string): TaskRoute | null {
  return ROUTE_BY_TASK.get(task.trim()) ?? null;
}

export function formatTaskRoute(r: TaskRoute): string {
  return [
    `task: ${r.task}`,
    `edit: ${r.edit.join(', ')}`,
    `example: ${r.example}`,
    `verify: ${r.verify}`,
    `budget: ${r.budget}`,
  ].join('\n') + '\n';
}

export function formatTaskRouteList(): string {
  return `${TASK_ROUTES.map((r) => `${r.task.padEnd(18)} ${r.example}`).join('\n')}\n`;
}

export function runTaskRouteCli(argv: readonly string[]): { readonly exit: number; readonly out: string; readonly err: string } {
  const json = argv.includes('--json');
  const list = argv.includes('--list');
  const help = argv.includes('--help') || argv.includes('-h');
  const slug = argv.find((a) => !a.startsWith('-'));

  if (help) {
    return { exit: 0, out: 'usage: siso route <task|--list> [--json]\n', err: '' };
  }
  if (list) {
    return {
      exit: 0,
      out: json ? `${JSON.stringify({ schema: 'siso.route-list/1', tasks: TASK_ROUTES }, null, 2)}\n` : formatTaskRouteList(),
      err: '',
    };
  }
  if (!slug) {
    const slugs = TASK_ROUTES.map((r) => r.task).join(', ');
    return { exit: 2, out: '', err: `usage: siso route <task|--list> [--json]\ntasks: ${slugs}\n` };
  }
  const route = getTaskRoute(slug);
  if (!route) {
    const slugs = TASK_ROUTES.map((r) => r.task).join(', ');
    return { exit: 2, out: '', err: `siso route: unknown task "${slug}"\ntasks: ${slugs}\n` };
  }
  return {
    exit: 0,
    out: json ? `${JSON.stringify({ schema: 'siso.route/1', ...route }, null, 2)}\n` : formatTaskRoute(route),
    err: '',
  };
}
