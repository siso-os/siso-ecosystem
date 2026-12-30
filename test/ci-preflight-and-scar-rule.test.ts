// Comprehensive tests + planted-defect negative controls for siso-ci-preflight and siso-scar-to-rule (META-05).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import {
  CAST_ABI_SCHEMA,
  CATEGORY_ORDER,
  EXIT_DEOPT,
  EXIT_FAIL,
  EXIT_OK,
  EXIT_USAGE,
  PREFLIGHT_TOOL,
  PreflightUsageError,
  classifyFastGate,
  emitPreflightScript,
  getPreflightSchema,
  isLocalCommandAvailable,
  main as preflightMain,
  normalizeLocalCommand,
  parseWorkflowFastGates,
  runPreflight,
  runPreflightSelfTest,
} from '../packages/ci/preflight.api.ts';
import {
  SCAR_META_ID,
  SCAR_TOOL,
  ScarUsageError,
  findAstGrepBinary,
  generateScarRule,
  getScarSchema,
  main as scarMain,
  normalizeLanguage,
  parseScarJson,
  renderRuleTestYaml,
  renderRuleYaml,
  runScarSelfTest,
} from '../packages/compound/scar-to-rule.api.ts';

const ROOT = resolve(import.meta.dirname, '..');
const PREFLIGHT_BIN = join(ROOT, 'bin/siso-ci-preflight.ts');
const SCAR_BIN = join(ROOT, 'bin/siso-scar-to-rule.ts');
const TEST_ENV_PATH = [join(ROOT, 'node_modules', '.bin'), process.env['PATH'] ?? ''].filter(Boolean).join(delimiter);

function withTempDir(prefix: string, fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function runCli(scriptPath: string, args: readonly string[], options?: { readonly input?: string; readonly envPath?: string }): {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
} {
  const res = spawnSync(process.execPath, [scriptPath, ...args], {
    cwd: ROOT,
    env: { ...process.env, PATH: options?.envPath ?? TEST_ENV_PATH, TZ: 'UTC' },
    encoding: 'utf8',
    ...(options?.input !== undefined ? { input: options.input } : {}),
  });
  return { status: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
}

function parseObj(text: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(text);
  assert.ok(typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed));
  return parsed as Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// 1. siso-ci-preflight unit + integration + planted-defect tests
// ---------------------------------------------------------------------------

test('siso-ci-preflight schema and pure helpers obey siso.cast-abi/1', () => {
  const schema = getPreflightSchema();
  assert.deepEqual(schema, {
    schema: CAST_ABI_SCHEMA,
    tool: PREFLIGHT_TOOL,
    description: 'Extracts fast PR gates from .github/workflows/*.yml into an ordered local preflight plan, runner, or standalone script.',
    flags: {
      repo: 'string',
      mode: ['plan', 'run'],
      'emit-script': 'string',
      'timeout-ms': 'number',
      json: 'boolean',
      schema: 'boolean',
      'self-test': 'boolean',
    },
    exitCodes: {
      0: 'ok',
      1: 'preflight gate failed',
      2: 'invalid arguments or unreadable repo',
      75: 'deopt: unreadable or unsupported workflow YAML',
    },
    outputFields: [
      'schema', 'tool', 'mode', 'repo', 'ok', 'exitCode', 'deopt', 'deoptReason',
      'workflows', 'steps', 'failedSteps', 'emittedScript', 'wallMs', 'tokens', 'costUsd',
    ],
    tokens: 0,
    costUsd: 0,
  });
  assert.deepEqual(CATEGORY_ORDER, [
    'typecheck',
    'lint',
    'ast-grep',
    'doc-links',
    'bullshit-detector',
    'agents-congruence',
    'changed-tests',
  ]);

  assert.equal(normalizeLocalCommand('npm run lint & pids+=($!)'), 'npm run lint');
  assert.equal(normalizeLocalCommand('npm run typecheck &'), 'npm run typecheck');
  assert.equal(normalizeLocalCommand('xargs -r -a .pr-files npm run check:fast -- & pids+=($!)'), 'npm run check:fast');
  assert.equal(normalizeLocalCommand('  oxlint .  '), 'oxlint .');

  assert.equal(classifyFastGate('npm run typecheck'), 'typecheck');
  assert.equal(classifyFastGate('tsgo -p tsconfig.json'), 'typecheck');
  assert.equal(classifyFastGate('npm run lint'), 'lint');
  assert.equal(classifyFastGate('oxlint .'), 'lint');
  assert.equal(classifyFastGate('npm run sg'), 'ast-grep');
  assert.equal(classifyFastGate('ast-grep scan .'), 'ast-grep');
  assert.equal(classifyFastGate('node packages/gates/bin/siso-gates.ts --only doc-links'), 'doc-links');
  assert.equal(classifyFastGate('node bin/siso-unsourced-numbers.ts'), 'bullshit-detector');
  assert.equal(classifyFastGate('node bin/siso-agents-md-congruence-lint.ts --repo .'), 'agents-congruence');
  assert.equal(classifyFastGate('npm run check:fast'), 'changed-tests');
  assert.equal(classifyFastGate('BUILT="$RUNNER_TEMP/out/app" node --test app.test.ts'), null); // needs what the job built
  assert.equal(classifyFastGate('node --test test/a.test.ts'), 'changed-tests');
  assert.equal(classifyFastGate('curl -fsSL https://example.com'), null);
  assert.equal(classifyFastGate('npm ci --ignore-scripts'), null);
  assert.equal(classifyFastGate('echo "npm run lint"'), null);
  assert.equal(classifyFastGate('unknown-tool --flag'), null);
});

test('parseWorkflowFastGates extracts PR fast gates, skips non-PR jobs, and deopts on invalid YAML', () => {
  const wf = [
    'name: verify',
    'on: [pull_request]',
    'env:',
    '  run: npm run typecheck',
    'jobs:',
    '  heavy:',
    "    if: github.event_name != 'pull_request'",
    '    steps:',
    '      - run: npm run unsourced',
    '  scheduled:',
    "    if: github.event_name == 'schedule'",
    '    steps:',
    '      - run: pytest',
    '  reused:',
    '    uses: org/repo/.github/workflows/other.yml@main',
    '  fast:',
    "    if: github.event_name == 'pull_request'",
    '    steps:',
    '      - run: "npm run lint && npm run typecheck"',
    '      - run: |',
    '          # comment line',
    '          set -eu',
    '          npm run sg & pids+=($!)',
    '          node bin/siso-unsourced-numbers.ts',
    '          node bin/siso-agents-md-congruence-lint.ts --repo .',
    '          node packages/gates/bin/siso-gates.ts --only doc-links',
    '          xargs -r -a .pr-files npm run check:fast -- & pids+=($!)',
    '        env:',
    '          NODE_ENV: test',
    '      - run: echo done',
    'concurrency:',
    '  group: g1',
    '  run: npm run unsourced',
  ].join('\n');

  const ok = parseWorkflowFastGates('.github/workflows/verify.yml', wf);
  assert.equal(ok.ok, true);
  if (ok.ok) {
    assert.deepEqual(
      ok.gates.map((g) => [g.category, g.localCommand]),
      [
        ['lint', 'npm run lint'],
        ['typecheck', 'npm run typecheck'],
        ['ast-grep', 'npm run sg'],
        ['bullshit-detector', 'node bin/siso-unsourced-numbers.ts'],
        ['agents-congruence', 'node bin/siso-agents-md-congruence-lint.ts --repo .'],
        ['doc-links', 'node packages/gates/bin/siso-gates.ts --only doc-links'],
        ['changed-tests', 'npm run check:fast'],
      ],
    );
    assert.equal(ok.gates[0]?.line, 19);
    assert.equal(ok.gates[2]?.line, 23);
  }

  const empty = parseWorkflowFastGates('a.yml', '   \n  ');
  assert.equal(empty.ok, false);
  if (!empty.ok) assert.match(empty.reason, /empty workflow file/);

  const tabbed = parseWorkflowFastGates('a.yml', 'jobs:\n\tfast:\n\t\tsteps:\n');
  assert.equal(tabbed.ok, false);
  if (!tabbed.ok) assert.match(tabbed.reason, /tab indentation/);

  const noJobs = parseWorkflowFastGates('a.yml', 'name: ci\non: [push]\n');
  assert.equal(noJobs.ok, false);
  if (!noJobs.ok) assert.match(noJobs.reason, /missing top-level jobs/);

  const unclosedDouble = parseWorkflowFastGates('a.yml', 'jobs:\n  fast:\n    steps:\n      - run: "npm run lint\n');
  assert.equal(unclosedDouble.ok, false);
  if (!unclosedDouble.ok) assert.match(unclosedDouble.reason, /unclosed quote/);

  const unclosedSingle = parseWorkflowFastGates('a.yml', "jobs:\n  fast:\n    steps:\n      - run: '\n");
  assert.equal(unclosedSingle.ok, false);

  const reusable = parseWorkflowFastGates('a.yml', 'jobs:\n  call:\n    uses: org/repo/.github/workflows/ci.yml@main\n');
  assert.equal(reusable.ok, false);
  if (!reusable.ok) assert.match(reusable.reason, /reusable workflow/);
});

test('isLocalCommandAvailable resolves npm scripts, node files, node --test, and PATH binaries', () => {
  withTempDir('siso-preflight-avail-', (dir) => {
    mkdirSync(join(dir, 'bin'), { recursive: true });
    writeFileSync(join(dir, 'bin/tool.ts'), 'export {};\n');
    mkdirSync(join(dir, 'node_modules', '.bin'), { recursive: true });
    writeFileSync(join(dir, 'node_modules', '.bin', 'fake-linter'), '#!/bin/sh\nexit 0\n');
    const scripts = new Set(['lint', 'test']);

    assert.equal(isLocalCommandAvailable('npm run lint', dir, scripts, ''), true);
    assert.equal(isLocalCommandAvailable('npm run missing', dir, scripts, ''), false);
    assert.equal(isLocalCommandAvailable('npm test', dir, scripts, ''), true);
    assert.equal(isLocalCommandAvailable('npm test', dir, new Set(), ''), false);
    assert.equal(isLocalCommandAvailable('node bin/tool.ts', dir, scripts, ''), true);
    assert.equal(isLocalCommandAvailable('node bin/absent.ts', dir, scripts, ''), false);
    assert.equal(isLocalCommandAvailable('node --test a.test.ts', dir, scripts, ''), true);
    assert.equal(isLocalCommandAvailable('fake-linter .', dir, scripts, ''), true);
    assert.equal(isLocalCommandAvailable('nonexistent-bin-xyz .', dir, scripts, ''), false);
    assert.equal(isLocalCommandAvailable('', dir, scripts, ''), false);
  });
});

test('runPreflight plans real repo verify.yml fast, deduplicates, emits executable script, and handles run/fail/skip/deopt', () => {
  const realPlan = runPreflight({ repo: ROOT, mode: 'plan', envPath: TEST_ENV_PATH });
  assert.equal(realPlan.schema, CAST_ABI_SCHEMA);
  assert.equal(realPlan.tool, PREFLIGHT_TOOL);
  assert.equal(realPlan.mode, 'plan');
  assert.equal(realPlan.ok, true);
  assert.equal(realPlan.exitCode, EXIT_OK);
  assert.equal(realPlan.deopt, false);
  assert.equal(realPlan.deoptReason, null);
  assert.deepEqual(realPlan.workflows, [
    'bedrock-canary.yml',
    'blood-tools.yml',
    'ci-queue-spawn-bench.yml',
    'ci-tools-image.yml',
    'compiler-bench.yml',
    'dispatch-consumers.yml',
    'flywheel-nightly.yml',
    'landed-mutants.yml',
    'lean-proofs.yml',
    'live-types.yml',
    'one-pass.yml',
    'proved-cores.yml',
    'rust-crates-release.yml',
    'verify.yml',
    'workflow-health.yml',
  ]);
  assert.deepEqual(
    realPlan.steps.map((s) => s.category),
    ['typecheck', 'lint', 'doc-links'], // the ast-grep scan is a step of siso-check --pr
  );
  assert.equal(realPlan.failedSteps.length, 0);
  assert.equal(realPlan.tokens, 0);
  assert.equal(realPlan.costUsd, 0);
  assert.ok(realPlan.wallMs >= 0);

  withTempDir('siso-preflight-run-', (dir) => {
    // Missing repo -> UsageError (exit 2)
    assert.throws(() => runPreflight({ repo: join(dir, 'no-such-dir') }), PreflightUsageError);
    const filePath = join(dir, 'file.txt');
    writeFileSync(filePath, 'hi');
    assert.throws(() => runPreflight({ repo: filePath }), PreflightUsageError);

    // Missing .github/workflows -> exit 75 deopt with complete siso.cast-abi/1 envelope
    const noWf = join(dir, 'no-wf');
    mkdirSync(noWf, { recursive: true });
    const rNoWf = runPreflight({ repo: noWf });
    assert.equal(rNoWf.schema, CAST_ABI_SCHEMA);
    assert.equal(rNoWf.tool, PREFLIGHT_TOOL);
    assert.equal(rNoWf.mode, 'plan');
    assert.equal(rNoWf.repo, resolve(noWf));
    assert.equal(rNoWf.ok, false);
    assert.equal(rNoWf.exitCode, EXIT_DEOPT);
    assert.equal(rNoWf.deopt, true);
    assert.match(rNoWf.deoptReason ?? '', /missing \.github\/workflows/);
    assert.deepEqual(rNoWf.workflows, []);
    assert.deepEqual(rNoWf.steps, []);
    assert.deepEqual(rNoWf.failedSteps, []);
    assert.equal(rNoWf.emittedScript, null);
    assert.ok(rNoWf.wallMs >= 0);
    assert.equal(rNoWf.tokens, 0);
    assert.equal(rNoWf.costUsd, 0);

    // A workflow only another workflow starts is no gate here; one that pull requests start too still is.
    const shared = join(dir, 'shared', '.github', 'workflows');
    mkdirSync(shared, { recursive: true });
    const job = 'jobs:\n  fast:\n    runs-on: ubuntu-24.04\n    steps:\n      - run: npm run lint\n';
    writeFileSync(join(shared, 'called.yml'), `on:\n  workflow_call:\n${job}`);
    writeFileSync(join(shared, 'both.yml'), `on:\n  workflow_call:\n  pull_request:\n${job}`);
    assert.deepEqual(runPreflight({ repo: join(dir, 'shared'), envPath: TEST_ENV_PATH }).workflows, ['both.yml']);

    // Empty .github/workflows -> exit 75 deopt
    const emptyWf = join(dir, 'empty-wf');
    mkdirSync(join(emptyWf, '.github', 'workflows'), { recursive: true });
    const rEmptyWf = runPreflight({ repo: emptyWf });
    assert.equal(rEmptyWf.exitCode, EXIT_DEOPT);
    assert.match(rEmptyWf.deoptReason ?? '', /no \.yml\/\.yaml/);

    // Workflow with zero fast PR gates -> exit 75 deopt
    const zeroGates = join(dir, 'zero-gates');
    mkdirSync(join(zeroGates, '.github', 'workflows'), { recursive: true });
    writeFileSync(join(zeroGates, '.github', 'workflows', 'ci.yaml'), 'name: ci\njobs:\n  build:\n    steps:\n      - run: echo hello\n');
    const rZero = runPreflight({ repo: zeroGates });
    assert.equal(rZero.exitCode, EXIT_DEOPT);
    assert.match(rZero.deoptReason ?? '', /no fast PR gates/);

    // Unreadable workflow entry (directory named bad.yml) -> exit 75 deopt
    const unreadWf = join(dir, 'unread-wf');
    mkdirSync(join(unreadWf, '.github', 'workflows', 'bad.yml'), { recursive: true });
    const rUnread = runPreflight({ repo: unreadWf });
    assert.equal(rUnread.exitCode, EXIT_DEOPT);
    assert.match(rUnread.deoptReason ?? '', /unreadable/);

    // Corrupt / non-record / missing-scripts package.json -> scripts unavailable, steps skipped cleanly
    const badPkg = join(dir, 'bad-pkg');
    mkdirSync(join(badPkg, '.github', 'workflows'), { recursive: true });
    writeFileSync(join(badPkg, 'package.json'), '{not-json');
    writeFileSync(join(badPkg, '.github', 'workflows', 'ci.yml'), 'name: ci\njobs:\n  fast:\n    steps:\n      - run: npm run lint\n');
    const rBadPkg = runPreflight({ repo: badPkg, mode: 'run' });
    assert.equal(rBadPkg.ok, true);
    assert.equal(rBadPkg.exitCode, EXIT_OK);
    assert.equal(rBadPkg.steps[0]?.available, false);
    assert.equal(rBadPkg.steps[0]?.status, 'skipped');
    assert.equal(rBadPkg.steps[0]?.exitCode, null);

    writeFileSync(join(badPkg, 'package.json'), '[]');
    assert.equal(runPreflight({ repo: badPkg, mode: 'plan' }).steps[0]?.available, false);
    writeFileSync(join(badPkg, 'package.json'), '{"name":"no-scripts"}');
    assert.equal(runPreflight({ repo: badPkg, mode: 'plan' }).steps[0]?.available, false);

    // Multi-step deduplication + multiple steps in one category + emit-script execution + pass/fail run
    const repo = join(dir, 'repo-multi');
    mkdirSync(join(repo, '.github', 'workflows'), { recursive: true });
    writeFileSync(
      join(repo, 'package.json'),
      JSON.stringify({
        name: 'multi',
        scripts: {
          typecheck: 'node -e "process.stdout.write(\'tc-ok\')"',
          lint: 'node -e "process.stdout.write(\'lint-ok\')"',
        },
      }),
    );
    writeFileSync(
      join(repo, '.github', 'workflows', 'ci.yml'),
      [
        'name: ci',
        'on: [pull_request]',
        'jobs:',
        '  fast:',
        '    steps:',
        '      - run: npm run lint',
        '      - run: npm run lint',
        '      - run: oxlint .',
        '      - run: npm run typecheck',
        '      - run: npm run sg',
      ].join('\n'),
    );

    const nodeOnlyPath = [dirname(process.execPath), '/usr/bin', '/bin'].join(delimiter);
    const scriptPath = join(dir, 'nested', 'run-preflight.sh');
    const planned = runPreflight({ repo, mode: 'plan', emitScript: scriptPath, envPath: nodeOnlyPath });
    assert.equal(planned.ok, true);
    assert.equal(planned.emittedScript, resolve(scriptPath));
    assert.deepEqual(
      planned.steps.map((s) => [s.id, s.available]),
      [
        ['typecheck', true],
        ['lint', true],
        ['lint-2', false],
        ['ast-grep', false],
      ],
    );
    const scriptText = readFileSync(scriptPath, 'utf8');
    assert.match(scriptText, /^#!\/usr\/bin\/env bash/m);
    assert.match(scriptText, /# Generated by siso-ci-preflight \(tokens: 0, costUsd: 0\)\./);
    assert.match(scriptText, /set -euo pipefail/);
    assert.match(scriptText, /export TZ=UTC/);
    assert.match(scriptText, /npm run typecheck \|\| FAILED=1/);
    assert.notEqual(statSync(scriptPath).mode & 0o111, 0);

    // Execute emitted script on passing repo -> exit 0
    const passScript = emitPreflightScript({ ...planned, steps: planned.steps.filter((s) => s.available) }, join(dir, 'pass-only.sh'));
    const execPass = spawnSync('bash', [passScript, repo], { encoding: 'utf8' });
    assert.equal(execPass.status, 0);
    assert.match(execPass.stdout, /\[preflight\] typecheck/);

    const ran = runPreflight({ repo, mode: 'run', envPath: nodeOnlyPath });
    assert.equal(ran.ok, true);
    assert.equal(ran.exitCode, EXIT_OK);
    assert.deepEqual(
      ran.steps.map((s) => s.status),
      ['pass', 'pass', 'skipped', 'skipped'],
    );
    assert.match(ran.steps[0]?.outputTail ?? '', /tc-ok/);

    // Planted defect: break lint script -> run fails with exit 1 and emitted script also exits 1
    writeFileSync(
      join(repo, 'package.json'),
      JSON.stringify({
        name: 'multi',
        scripts: {
          typecheck: 'node -e "process.exit(0)"',
          lint: 'node -e "process.stderr.write(\'lint-boom\'); process.exit(1)"',
        },
      }),
    );
    const execFail = spawnSync('bash', [passScript, repo], { encoding: 'utf8' });
    assert.equal(execFail.status, 1);
    const ranFail = runPreflight({ repo, mode: 'run', envPath: nodeOnlyPath });
    assert.equal(ranFail.ok, false);
    assert.equal(ranFail.exitCode, EXIT_FAIL);
    assert.deepEqual(ranFail.failedSteps, ['lint']);
    assert.equal(ranFail.steps[1]?.status, 'fail');
    assert.equal(ranFail.steps[1]?.exitCode, 1);
    assert.match(ranFail.steps[1]?.outputTail ?? '', /lint-boom/);
  });
});

test('siso-ci-preflight CLI door handles --schema, --self-test, --mode, --emit-script, deopt 75, and invalid args 2', () => {
  const st = runPreflightSelfTest();
  assert.equal(st.ok, true);
  assert.equal(st.exitCode, EXIT_OK);
  assert.equal(st.selfTest, true);
  assert.equal(st.checks.length, 5);
  assert.ok(st.checks.every((c) => c.ok));

  const cliSchema = runCli(PREFLIGHT_BIN, ['--schema']);
  assert.equal(cliSchema.status, EXIT_OK);
  assert.equal(parseObj(cliSchema.stdout)['tool'], PREFLIGHT_TOOL);

  const cliSelf = runCli(PREFLIGHT_BIN, ['--self-test']);
  assert.equal(cliSelf.status, EXIT_OK);
  assert.equal(parseObj(cliSelf.stdout)['ok'], true);

  withTempDir('siso-preflight-cli-', (dir) => {
    const scriptOut = join(dir, 'out.sh');
    const cliPlan = runCli(PREFLIGHT_BIN, ['--repo', ROOT, '--mode', 'plan', '--json', '--emit-script', scriptOut, '--timeout-ms', '10000']);
    assert.equal(cliPlan.status, EXIT_OK);
    const body = parseObj(cliPlan.stdout);
    assert.equal(body['ok'], true);
    assert.equal(body['emittedScript'], resolve(scriptOut));
    assert.equal(existsSync(scriptOut), true);

    const cliDeopt = runCli(PREFLIGHT_BIN, ['--repo', dir, '--mode', 'plan']);
    assert.equal(cliDeopt.status, EXIT_DEOPT);
    assert.equal(parseObj(cliDeopt.stdout)['deopt'], true);
  });

  // Invalid args -> exit 2 (both direct main() and CLI subprocess)
  assert.equal(preflightMain(['--mode', 'bogus']), EXIT_USAGE);
  assert.equal(preflightMain(['--timeout-ms', '0']), EXIT_USAGE);
  assert.equal(preflightMain(['--timeout-ms', 'abc']), EXIT_USAGE);
  assert.equal(preflightMain(['--unknown-flag']), EXIT_USAGE);
  const cliBad = runCli(PREFLIGHT_BIN, ['--mode', 'invalid']);
  assert.equal(cliBad.status, EXIT_USAGE);
  assert.equal(parseObj(cliBad.stderr)['exitCode'], EXIT_USAGE);
});

// ---------------------------------------------------------------------------
// 2. siso-scar-to-rule (META-05) unit + integration + planted-defect tests
// ---------------------------------------------------------------------------

test('siso-scar-to-rule schema, language normalization, YAML rendering, and JSON parser', () => {
  const schema = getScarSchema();
  assert.deepEqual(schema, {
    schema: CAST_ABI_SCHEMA,
    tool: SCAR_TOOL,
    metaId: SCAR_META_ID,
    description: 'Compiles a structured bug scar into an ast-grep YAML rule and rule-test, verifying bad-code triggers and good-code passes.',
    flags: {
      id: 'string',
      language: ['ts', 'js', 'py'],
      pattern: 'string',
      message: 'string',
      severity: ['error', 'warning'],
      'bad-code': 'string[]',
      'good-code': 'string[]',
      'out-dir': 'string',
      stdin: 'boolean',
      'allow-unverified': 'boolean',
      json: 'boolean',
      schema: 'boolean',
      'self-test': 'boolean',
      audit: 'boolean',
      repo: 'string',
      scars: 'string',
      'rules-dir': 'string',
      'mistakes-file': 'string',
    },
    exitCodes: {
      0: 'rule generated and verified',
      1: 'rule verification failed',
      2: 'invalid scar input or arguments',
      75: 'deopt: ast-grep binary unavailable',
    },
    outputFields: [
      'schema', 'tool', 'metaId', 'ok', 'exitCode', 'deopt', 'deoptReason', 'id',
      'language', 'rulePath', 'testPath', 'verified', 'verifier', 'detail', 'wallMs', 'tokens', 'costUsd',
    ],
    tokens: 0,
    costUsd: 0,
  });

  assert.equal(normalizeLanguage('ts'), 'typescript');
  assert.equal(normalizeLanguage(' TypeScript '), 'typescript');
  assert.equal(normalizeLanguage('js'), 'javascript');
  assert.equal(normalizeLanguage('javascript'), 'javascript');
  assert.equal(normalizeLanguage('py'), 'python');
  assert.equal(normalizeLanguage('python'), 'python');
  assert.throws(() => normalizeLanguage('rust'), ScarUsageError);

  const ruleYaml = renderRuleYaml('ban-eval', 'typescript', 'error', 'No "eval": unsafe', 'eval($X)');
  assert.match(ruleYaml, /^id: ban-eval\nlanguage: typescript\nseverity: error\nmessage: "No \\"eval\\": unsafe"\nrule:\n  pattern: "eval\(\$X\)"\n$/);

  const testYaml = renderRuleTestYaml('ban-eval', ['JSON.parse(x)', 'Number(x)'], ['eval(x)']);
  assert.match(testYaml, /^id: ban-eval\nvalid:\n  - "JSON\.parse\(x\)"\n  - "Number\(x\)"\ninvalid:\n  - "eval\(x\)"\n$/);

  assert.equal(findAstGrepBinary(''), null);
  assert.equal(findAstGrepBinary(`${delimiter}/no-such-bin-dir-xyz`), null);
  assert.notEqual(findAstGrepBinary(TEST_ENV_PATH), null, 'ast-grep binary expected on TEST_ENV_PATH');

  const fromCamel = parseScarJson(JSON.stringify({
    id: 'ban-eval',
    language: 'ts',
    pattern: 'eval($X)',
    message: 'no eval',
    severity: 'warning',
    badCode: ['eval(a)'],
    goodCode: ['JSON.parse(a)'],
    outDir: '/tmp/out',
    allowUnverified: true,
  }));
  assert.equal(fromCamel.id, 'ban-eval');
  assert.equal(fromCamel.severity, 'warning');
  assert.deepEqual(fromCamel.badCode, ['eval(a)']);
  assert.equal(fromCamel.outDir, '/tmp/out');
  assert.equal(fromCamel.allowUnverified, true);

  const fromKebab = parseScarJson(JSON.stringify({
    id: 'ban-eval',
    language: 'js',
    pattern: 'eval($X)',
    message: 'no eval',
    'bad-code': 'eval(a)',
    'good-code': 'JSON.parse(a)',
    'out-dir': '/tmp/out2',
  }));
  assert.equal(fromKebab.severity, 'error');
  assert.equal(fromKebab.badCode, 'eval(a)');
  assert.equal(fromKebab.outDir, '/tmp/out2');
  assert.equal(fromKebab.allowUnverified, false);

  assert.throws(() => parseScarJson('{bad-json'), ScarUsageError);
  assert.throws(() => parseScarJson('[]'), ScarUsageError);
  const badTypes = parseScarJson(JSON.stringify({ id: 123, badCode: [123] }));
  assert.equal(badTypes.id, '');
  assert.equal(badTypes.badCode, '');
});

test('generateScarRule verifies TS/JS/Py rules with real ast-grep, rejects planted defects, and deopts cleanly when binary missing', () => {
  withTempDir('siso-scar-gen-', (dir) => {
    // 1. Happy path TS
    const tsOut = join(dir, 'ts-out');
    const tsRes = generateScarRule({
      id: 'ban-new-function-scar',
      language: 'ts',
      pattern: 'new Function($$$ARGS)',
      message: 'Ban dynamic new Function()',
      severity: 'error',
      badCode: ['new Function("return 1")', 'new Function("a", "return a")'],
      goodCode: ['const fn = (a: number) => a + 1;'],
      outDir: tsOut,
      envPath: TEST_ENV_PATH,
    });
    assert.equal(tsRes.schema, CAST_ABI_SCHEMA);
    assert.equal(tsRes.tool, SCAR_TOOL);
    assert.equal(tsRes.metaId, SCAR_META_ID);
    assert.equal(tsRes.ok, true);
    assert.equal(tsRes.exitCode, EXIT_OK);
    assert.equal(tsRes.deopt, false);
    assert.equal(tsRes.deoptReason, null);
    assert.equal(tsRes.verified, true);
    assert.equal(tsRes.verifier, 'ast-grep');
    assert.equal(tsRes.detail, null);
    assert.equal(tsRes.language, 'typescript');
    assert.ok(tsRes.wallMs >= 0);
    assert.equal(tsRes.tokens, 0);
    assert.equal(tsRes.costUsd, 0);
    assert.equal(existsSync(tsRes.rulePath), true);
    assert.equal(existsSync(tsRes.testPath), true);
    assert.equal(existsSync(join(tsOut, 'sgconfig.yml')), true);

    // 2. Preserves pre-existing sgconfig.yml + verifies JS with warning severity
    const customSg = '# custom header\nruleDirs:\n  - rules\ntestConfigs:\n  - testDir: rule-tests\n';
    writeFileSync(join(tsOut, 'sgconfig.yml'), customSg, 'utf8');
    const jsRes = generateScarRule({
      id: 'ban-alert-js',
      language: 'js',
      pattern: 'alert($MSG)',
      message: 'Do not use alert()',
      severity: 'warning',
      badCode: 'alert("hi")',
      goodCode: 'notify("hi")',
      outDir: tsOut,
      envPath: TEST_ENV_PATH,
    });
    assert.equal(jsRes.ok, true);
    assert.equal(jsRes.verified, true);
    assert.equal(jsRes.language, 'javascript');
    assert.equal(readFileSync(join(tsOut, 'sgconfig.yml'), 'utf8'), customSg);

    // 3. Happy path Python
    const pyRes = generateScarRule({
      id: 'ban-py-exec',
      language: 'py',
      pattern: 'exec($CODE)',
      message: 'Do not call exec()',
      badCode: 'exec(user_code)',
      goodCode: 'run_safe(user_code)',
      outDir: join(dir, 'py-out'),
      envPath: TEST_ENV_PATH,
    });
    assert.equal(pyRes.ok, true);
    assert.equal(pyRes.verified, true);
    assert.equal(pyRes.language, 'python');

    // 4. Planted defect: bad-code does NOT trigger rule -> exit 1, verified: false
    const badMiss = generateScarRule({
      id: 'planted-miss-bad',
      language: 'ts',
      pattern: 'eval($X)',
      message: 'No eval',
      badCode: 'Math.abs(-1)',
      goodCode: 'JSON.parse(x)',
      outDir: join(dir, 'bad-miss'),
      envPath: TEST_ENV_PATH,
    });
    assert.equal(badMiss.ok, false);
    assert.equal(badMiss.exitCode, EXIT_FAIL);
    assert.equal(badMiss.verified, false);
    assert.equal(badMiss.verifier, 'ast-grep');
    assert.ok((badMiss.detail ?? '').length > 0);

    // 5. Planted defect: good-code triggers rule -> exit 1, verified: false
    const goodHit = generateScarRule({
      id: 'planted-hit-good',
      language: 'ts',
      pattern: 'eval($X)',
      message: 'No eval',
      badCode: 'eval(a)',
      goodCode: 'eval(b)',
      outDir: join(dir, 'good-hit'),
      envPath: TEST_ENV_PATH,
    });
    assert.equal(goodHit.ok, false);
    assert.equal(goodHit.exitCode, EXIT_FAIL);
    assert.equal(goodHit.verified, false);

    // 6. Missing ast-grep binary -> exit 75 deopt by default, exit 0 when allowUnverified: true
    const deopt = generateScarRule({
      id: 'deopt-rule',
      language: 'ts',
      pattern: 'eval($X)',
      message: 'No eval',
      badCode: 'eval(a)',
      goodCode: 'JSON.parse(a)',
      outDir: join(dir, 'deopt-out'),
      envPath: '',
    });
    assert.equal(deopt.ok, false);
    assert.equal(deopt.exitCode, EXIT_DEOPT);
    assert.equal(deopt.deopt, true);
    assert.match(deopt.deoptReason ?? '', /ast-grep binary not found/);
    assert.equal(deopt.verified, false);
    assert.equal(deopt.verifier, 'unavailable');

    const unverified = generateScarRule({
      id: 'unverified-rule',
      language: 'ts',
      pattern: 'eval($X)',
      message: 'No eval',
      badCode: 'eval(a)',
      goodCode: 'JSON.parse(a)',
      outDir: join(dir, 'unverified-out'),
      allowUnverified: true,
      envPath: '',
    });
    assert.equal(unverified.ok, true);
    assert.equal(unverified.exitCode, EXIT_OK);
    assert.equal(unverified.deopt, false);
    assert.equal(unverified.deoptReason, null);
    assert.equal(unverified.verified, false);
    assert.equal(existsSync(unverified.rulePath), true);

    // 7. Validation errors -> ScarUsageError
    const base = {
      id: 'valid-id',
      language: 'ts',
      pattern: 'eval($X)',
      message: 'No eval',
      badCode: 'eval(a)',
      goodCode: 'JSON.parse(a)',
      outDir: join(dir, 'err'),
    };
    assert.throws(() => generateScarRule({ ...base, id: '../escape' }), ScarUsageError);
    assert.throws(() => generateScarRule({ ...base, id: 'A' }), ScarUsageError);
    assert.throws(() => generateScarRule({ ...base, pattern: '   ' }), ScarUsageError);
    assert.throws(() => generateScarRule({ ...base, message: '' }), ScarUsageError);
    assert.throws(() => generateScarRule({ ...base, severity: 'fatal' }), ScarUsageError);
    assert.throws(() => generateScarRule({ ...base, badCode: '' }), ScarUsageError);
    assert.throws(() => generateScarRule({ ...base, goodCode: ['  '] }), ScarUsageError);
    assert.throws(() => generateScarRule({ ...base, outDir: '  ' }), ScarUsageError);
  });
});

test('siso-scar-to-rule self-test and CLI door handle flags, JSON stdin, planted defects, deopt 75, and invalid args 2', () => {
  const stWithBin = runScarSelfTest(TEST_ENV_PATH);
  assert.equal(stWithBin.ok, true);
  assert.equal(stWithBin.exitCode, EXIT_OK);
  assert.equal(stWithBin.checks.length, 5);
  assert.ok(stWithBin.checks.every((c) => c.ok));

  const stNoBin = runScarSelfTest('');
  assert.equal(stNoBin.ok, true);
  assert.equal(stNoBin.exitCode, EXIT_OK);
  assert.equal(stNoBin.checks.length, 2);
  assert.ok(stNoBin.checks.every((c) => c.ok));

  const cliSchema = runCli(SCAR_BIN, ['--schema']);
  assert.equal(cliSchema.status, EXIT_OK);
  assert.equal(parseObj(cliSchema.stdout)['metaId'], SCAR_META_ID);

  const cliSelf = runCli(SCAR_BIN, ['--self-test']);
  assert.equal(cliSelf.status, EXIT_OK);
  assert.equal(parseObj(cliSelf.stdout)['ok'], true);

  withTempDir('siso-scar-cli-', (dir) => {
    // CLI flags happy path
    const cliFlags = runCli(SCAR_BIN, [
      '--id', 'ban-eval-cli',
      '--language', 'ts',
      '--pattern', 'eval($X)',
      '--message', 'Ban eval in CLI test',
      '--severity', 'error',
      '--bad-code', 'eval(x)',
      '--good-code', 'JSON.parse(x)',
      '--out-dir', join(dir, 'cli-flags'),
      '--json',
    ]);
    assert.equal(cliFlags.status, EXIT_OK);
    const flagBody = parseObj(cliFlags.stdout);
    assert.equal(flagBody['ok'], true);
    assert.equal(flagBody['verified'], true);
    assert.equal(flagBody['tokens'], 0);
    assert.equal(flagBody['costUsd'], 0);

    // JSON stdin mode via subprocess
    const stdinPayload = JSON.stringify({
      id: 'ban-eval-stdin',
      language: 'ts',
      pattern: 'eval($X)',
      message: 'Ban eval via stdin',
      badCode: 'eval(y)',
      goodCode: 'JSON.parse(y)',
      outDir: join(dir, 'cli-stdin'),
    });
    const cliStdin = runCli(SCAR_BIN, ['--stdin', '--json'], { input: stdinPayload });
    assert.equal(cliStdin.status, EXIT_OK);
    assert.equal(parseObj(cliStdin.stdout)['verified'], true);

    // Direct main() with stdinText (for direct coverage of stdinText branch)
    const directCode = scarMain(['--stdin', '--allow-unverified'], JSON.stringify({
      id: 'ban-eval-direct',
      language: 'ts',
      pattern: 'eval($X)',
      message: 'Ban eval direct',
      badCode: 'eval(z)',
      goodCode: 'JSON.parse(z)',
      outDir: join(dir, 'direct-stdin'),
    }));
    assert.equal(directCode, EXIT_OK);

    // Deopt 75 via CLI when ast-grep is absent from PATH
    const emptyBin = join(dir, 'empty-bin');
    mkdirSync(emptyBin, { recursive: true });
    chmodSync(emptyBin, 0o755);
    const cliDeopt = runCli(
      SCAR_BIN,
      [
        '--id', 'ban-eval-deopt-cli',
        '--language', 'ts',
        '--pattern', 'eval($X)',
        '--message', 'Ban eval',
        '--bad-code', 'eval(x)',
        '--good-code', 'JSON.parse(x)',
        '--out-dir', join(dir, 'cli-deopt'),
      ],
      { envPath: emptyBin },
    );
    assert.equal(cliDeopt.status, EXIT_DEOPT);
    assert.equal(parseObj(cliDeopt.stdout)['deopt'], true);

    // Planted defect via CLI -> exit 1
    const cliFail = runCli(SCAR_BIN, [
      '--id', 'ban-eval-fail-cli',
      '--language', 'ts',
      '--pattern', 'eval($X)',
      '--message', 'Ban eval',
      '--bad-code', 'console.log(1)',
      '--good-code', 'JSON.parse(x)',
      '--out-dir', join(dir, 'cli-fail'),
    ]);
    assert.equal(cliFail.status, EXIT_FAIL);
    assert.equal(parseObj(cliFail.stdout)['verified'], false);
  });

  // Invalid args -> exit 2
  assert.equal(scarMain(['--unknown-flag']), EXIT_USAGE);
  assert.equal(scarMain(['--stdin'], '{broken'), EXIT_USAGE);
  const cliInvalid = runCli(SCAR_BIN, ['--id', 'BAD_ID']);
  assert.equal(cliInvalid.status, EXIT_USAGE);
  assert.equal(parseObj(cliInvalid.stderr)['exitCode'], EXIT_USAGE);
});
