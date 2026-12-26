// Planted-fault tests for unexemptible CI physics rules (CI-01..CI-06) and exemption refusal.
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  checkCiBudget, checkCiSource, checkDaemonParity, checkWorkflowPhysics, CI_BUDGET_FILE, CI_BUDGET_SCHEMA, ciPhysicsFindings, DAEMON_POLICY,
} from './ci-physics.ts';
import { runV2 } from './engine.ts';
import { applyExemptions, isUnexemptibleRule, scanExemptions } from './exemptions.ts';
import { kitFiles } from '../../kit/kit.ts';
import type { Finding } from './types.ts';

const SHA_CO = '11bd71901bbe5b1630ceea73d27597364c9af683';
const SHA_NODE = '49933ea5288caeca8642d1e84afbd3f7d6820020';
const SHA_CACHE = '5a3ec84eff668545956fd18022155c47e93e2684';
const BEDROCK_REF = '4b24e66634593ccc8ec27164ac82d45b409ad32c';
const DOCKER_PIN = `docker://alpine@sha256:${'a'.repeat(64)}`;

const CLEAN_PR_WORKFLOW = `# siso-tier: fast
name: pr-fast
on:
  pull_request:
permissions:
  contents: read
env:
  TZ: UTC
  NODE_COMPILE_CACHE: \${{ github.workspace }}/../.siso-node-compile-cache
jobs:
  gate:
    runs-on: siso-ci-light
    timeout-minutes: 5
    steps:
      - uses: 'actions/checkout@${SHA_CO}' # v4.2.2
        with:
          persist-credentials: false
      - uses: actions/checkout@v4.2.2
      - uses: ./local-action
      - uses: ${DOCKER_PIN}
      - id: store
        run: |
          echo "hit=true" >> "$GITHUB_OUTPUT"

          echo "done"
      - uses: actions/checkout@${SHA_CO}
        with:
          repository: sisodias/siso-ecosystem
          ref: ${BEDROCK_REF}
          path: .bedrock
          fetch-depth: 0
          fetch-tags: true
          # comment inside with
          - ignored-non-kv
          persist-credentials: false
        if: steps.store.outputs.hit != 'true'
      - uses: actions/setup-node@${SHA_NODE}
        with:
          node-version: 22.23.5
      - id: cache
        if: steps.store.outputs.hit != 'true'
        uses: actions/cache@${SHA_CACHE}
        with:
          path: .bedrock/node_modules
          key: bedrock-nm-\${{ runner.os }}
      - if: steps.store.outputs.hit != 'true' && steps.cache.outputs.cache-hit != 'true'
        run: cd .bedrock && npm ci --ignore-scripts && npm rebuild @ast-grep/cli
      - run: command -v caddy || sudo apt-get install -y caddy
      - run: npm run typecheck
`;

function assertFindingMeta(f: Finding | undefined, file: string, line: number, rule: string, msgRe: RegExp, fixRe: RegExp): void {
  assert.ok(f, `expected finding for ${rule}`);
  assert.equal(f.gate, 'v2/ci-physics');
  assert.equal(f.rule, rule);
  assert.equal(f.file, file);
  assert.equal(f.line, line, `${rule}: expected line ${line}, got ${f.line}`);
  assert.equal(f.see, 'packages/gates/v2/ci-physics.ts');
  assert.equal(f.severity, 'error');
  assert.equal(f.kind, 'safety');
  assert.match(f.message, msgRe);
  assert.match(f.fix, fixRe);
}

test('clean fast-tier workflow, bounded secondary checkout, block push trigger, job env, and kit verify.yml pass', () => {
  assert.deepEqual(checkWorkflowPhysics('.github/workflows/quick.yml', CLEAN_PR_WORKFLOW), []);
  assert.deepEqual(checkWorkflowPhysics('.github/workflows/min1.yml', CLEAN_PR_WORKFLOW.replace('timeout-minutes: 5', 'timeout-minutes: 1')), []);
  // Push-only block trigger with job-level NODE_COMPILE_CACHE and unguarded but bounded secondary checkout passes.
  const pushJob = `name: trunk
on:
  push:
    branches: [main]
permissions:
  contents: read
jobs:
  heavy:
    runs-on: siso-ci-trunk
    timeout-minutes: 45
    env:
      TZ: UTC
      NODE_COMPILE_CACHE: \${{ runner.temp }}/cc
    steps:
      - uses: actions/checkout@${SHA_CO}
        with:
          repository: sisodias/siso-ecosystem
          ref: ${BEDROCK_REF}
          fetch-depth: 1
          fetch-tags: false
      - run: npm test
`;
  assert.deepEqual(checkWorkflowPhysics('.github/workflows/trunk.yml', pushJob), []);
  // Workflow ending in top-level env without NODE_COMPILE_CACHE and no jobs returns clean [].
  assert.deepEqual(checkWorkflowPhysics('.github/workflows/empty.yml', 'on:\n  push:\nenv:\n  TZ: UTC'), []);
  for (const verifyTriggers of [undefined, 'push-only'] as const) {
    const wf = kitFiles(
      { name: 'acme', role: 'client', liveHosts: [], trunks: ['main'], owners: ['@acme/ci'], ...(verifyTriggers ? { verifyTriggers } : {}) },
      BEDROCK_REF,
    ).find((s) => s.path === '.github/workflows/verify.yml');
    assert.ok(wf, 'kitFiles renders verify.yml');
    assert.deepEqual(checkWorkflowPhysics(wf.path, wf.body), []);
  }
});

test('CI-01..CI-06 fire with exact file, line, message and fix across every bypass shape', () => {
  const unguardedCmd = "      - if: steps.store.outputs.hit != 'true' && steps.cache.outputs.cache-hit != 'true'\n"
    + '        run: cd .bedrock && npm ci --ignore-scripts && npm rebuild @ast-grep/cli';
  const planted: readonly {
    readonly name: string; readonly file: string; readonly text: string;
    readonly rule: string; readonly line: number; readonly msg: RegExp; readonly fix: RegExp;
  }[] = [
    {
      name: 'CI-01 unguarded .bedrock npm ci',
      file: '.github/workflows/quick.yml',
      text: CLEAN_PR_WORKFLOW.replace(unguardedCmd, '      - run: cd .bedrock && npm ci --ignore-scripts'),
      rule: 'ci-physics/unguarded-bedrock-npm-ci',
      line: 46,
      msg: /job "gate" runs \.bedrock npm ci/,
      fix: /hit != 'true'/,
    },
    {
      name: 'CI-01 .bedrock npm ci without --ignore-scripts',
      file: '.github/workflows/extra.yaml',
      text: CLEAN_PR_WORKFLOW.replace('npm ci --ignore-scripts', 'npm ci'),
      rule: 'ci-physics/unguarded-bedrock-npm-ci',
      line: 47,
      msg: /job "gate" runs \.bedrock npm ci/,
      fix: /runner store/,
    },
    {
      name: 'CI-01 working-directory .bedrock with block scalar run: | and inner heredoc if:',
      file: '.github/workflows/wd.yml',
      text: CLEAN_PR_WORKFLOW.replace(
        unguardedCmd,
        '      - run: |\n          echo prep\n\n          if: steps.store.outputs.hit != \'true\'\n'
        + '          npm ci --ignore-scripts\n        working-directory: .bedrock',
      ),
      rule: 'ci-physics/unguarded-bedrock-npm-ci',
      line: 46,
      msg: /job "gate" runs \.bedrock npm ci/,
      fix: /--ignore-scripts/,
    },
    {
      name: 'CI-02 missing NODE_COMPILE_CACHE',
      file: '.github/workflows/quick.yml',
      text: CLEAN_PR_WORKFLOW.replace(/  NODE_COMPILE_CACHE:.*\n/, ''),
      rule: 'ci-physics/missing-compile-cache',
      line: 10,
      msg: /job "gate" runs Node\/TypeScript tooling without declaring NODE_COMPILE_CACHE/,
      fix: /NODE_COMPILE_CACHE/,
    },
    {
      name: 'CI-03 fetch-depth 0 secondary checkout without mirror guard (and with: inner if: ignored)',
      file: '.github/workflows/extra.yaml',
      text: CLEAN_PR_WORKFLOW
        .replace("        if: steps.store.outputs.hit != 'true'\n", "          if: steps.store.outputs.hit != 'true'\n"),
      rule: 'ci-physics/unbounded-secondary-checkout',
      line: 26,
      msg: /secondary checkout of "sisodias\/siso-ecosystem"/,
      fix: /fetch-depth: 1/,
    },
    {
      name: 'CI-03 fetch-tags true secondary checkout without mirror guard',
      file: '.github/workflows/tags.yml',
      text: CLEAN_PR_WORKFLOW
        .replace("        if: steps.store.outputs.hit != 'true'\n", '')
        .replace('fetch-depth: 0', 'fetch-depth: 1'),
      rule: 'ci-physics/unbounded-secondary-checkout',
      line: 26,
      msg: /secondary checkout/,
      fix: /fetch-tags: false/,
    },
    {
      name: 'CI-04 floating actions/checkout@v4',
      file: '.github/workflows/sneaky.yml',
      text: CLEAN_PR_WORKFLOW.replace(`'actions/checkout@${SHA_CO}' # v4.2.2`, 'actions/checkout@v4'),
      rule: 'ci-physics/floating-action-ref',
      line: 15,
      msg: /action "actions\/checkout@v4" uses a floating ref/,
      fix: /40-hex/,
    },
    {
      name: 'CI-04 action without @ ref',
      file: '.github/workflows/noref.yml',
      text: CLEAN_PR_WORKFLOW.replace(`'actions/checkout@${SHA_CO}' # v4.2.2`, 'actions/checkout'),
      rule: 'ci-physics/floating-action-ref',
      line: 15,
      msg: /action "actions\/checkout" uses a floating ref/,
      fix: /40-hex/,
    },
    {
      name: 'CI-05 fast-tier timeout > 5',
      file: '.github/workflows/quick.yml',
      text: CLEAN_PR_WORKFLOW.replace('timeout-minutes: 5', 'timeout-minutes: 6'),
      rule: 'ci-physics/pr-slow-tier',
      line: 13,
      msg: /fast-tier job "gate" has timeout-minutes=6/,
      fix: /<= 5/,
    },
    {
      name: 'CI-05 fast-tier timeout 0',
      file: '.github/workflows/quick.yml',
      text: CLEAN_PR_WORKFLOW.replace('timeout-minutes: 5', 'timeout-minutes: 0'),
      rule: 'ci-physics/pr-slow-tier',
      line: 13,
      msg: /fast-tier job "gate" has timeout-minutes=0/,
      fix: /<= 5/,
    },
    {
      name: 'CI-05 fast-tier missing timeout-minutes',
      file: '.github/workflows/quick.yml',
      text: CLEAN_PR_WORKFLOW.replace('    timeout-minutes: 5\n', ''),
      rule: 'ci-physics/pr-slow-tier',
      line: 11,
      msg: /fast-tier job "gate" has timeout-minutes=unset/,
      fix: /<= 5/,
    },
    {
      name: 'CI-05 fast-tier invokes --verify-live',
      file: '.github/workflows/quick.yml',
      text: CLEAN_PR_WORKFLOW.replace('npm run typecheck', 'node .agents/siso-kit.ts prove . check --verify-live'),
      rule: 'ci-physics/pr-slow-tier',
      line: 49,
      msg: /fast-tier workflow job "gate" invokes --verify-live/,
      fix: /pull_request/,
    },
    {
      name: 'CI-05 fast-tier invokes cold tsc --noEmit',
      file: '.github/workflows/quick.yml',
      text: CLEAN_PR_WORKFLOW.replace('npm run typecheck', 'npx tsc --noEmit'),
      rule: 'ci-physics/pr-slow-tier',
      line: 49,
      msg: /fast-tier workflow job "gate" invokes cold tsc --noEmit/,
      fix: /tsc --incremental/,
    },
    {
      name: 'CI-05 fast-tier unguarded apt-get',
      file: '.github/workflows/quick.yml',
      text: CLEAN_PR_WORKFLOW.replace('npm run typecheck', 'sudo apt-get install -y caddy'),
      rule: 'ci-physics/pr-slow-tier',
      line: 49,
      msg: /fast-tier workflow job "gate" runs apt-get/,
      fix: /command -v/,
    },
    {
      name: 'CI-06 PR workflow targeting *_RUNNER_TRUNK',
      file: '.github/workflows/quick.yml',
      text: CLEAN_PR_WORKFLOW.replace('runs-on: siso-ci-light', 'runs-on: ${{ vars.ACME_RUNNER_TRUNK }}'),
      rule: 'ci-physics/cross-tier-runner',
      line: 12,
      msg: /pull_request job "gate" targets a trunk-only runner/,
      fix: /trunk runners isolated/,
    },
    {
      name: 'CI-06 multi-line runs-on mixing siso-ci-light and siso-ci-trunk',
      file: '.github/workflows/quick.yml',
      text: CLEAN_PR_WORKFLOW.replace(
        'runs-on: siso-ci-light',
        'runs-on:\n      - self-hosted\n      - siso-ci-light\n      - siso-ci-trunk',
      ),
      rule: 'ci-physics/cross-tier-runner',
      line: 12,
      msg: /job "gate" mixes light and trunk/,
      fix: /single trust\/speed tier/,
    },
    {
      name: 'CI-07 PR workflow referencing SISO_R2_SECRET_ACCESS_KEY (F05 trust boundary)',
      file: '.github/workflows/quick.yml',
      text: CLEAN_PR_WORKFLOW.replace(
        '      - run: npm run typecheck',
        '      - run: npm run typecheck\n        env:\n          SISO_R2_SECRET_ACCESS_KEY: ${{ secrets.R2 }}',
      ),
      rule: 'ci-physics/pr-write-creds',
      line: 51,
      msg: /F05 trust boundary/,
      fix: /strictly read-only/,
    },
    {
      name: 'CI-07 PR workflow referencing SISO_CI_SIGNING_KEY_FILE',
      file: '.github/workflows/quick.yml',
      text: CLEAN_PR_WORKFLOW.replace('      - run: npm run typecheck', '      - run: SISO_CI_SIGNING_KEY_FILE=/k npm test'),
      rule: 'ci-physics/pr-write-creds',
      line: 49,
      msg: /F05 trust boundary/,
      fix: /Ed25519 signing keys/,
    },
    {
      name: 'CI-08 uncollapsed push concurrency keyed on github.sha',
      file: '.github/workflows/verify.yml',
      text: [
        'name: verify', 'on:', '  push:', '    branches: [main]',
        'concurrency:', '  group: verify-${{ github.workflow }}-${{ github.sha }}', '  cancel-in-progress: false',
        'env:', '  NODE_COMPILE_CACHE: ${{ runner.temp }}/cc',
        'jobs:', '  gate:', '    runs-on: ubuntu-24.04', '    steps:', '      - run: npm test', '',
      ].join('\n'),
      rule: 'ci-physics/uncollapsed-push-concurrency',
      line: 6,
      msg: /bare github\.sha/,
      fix: /pull_request\.number \|\| github\.ref/,
    },
    {
      name: 'CI-09 shared /tmp NODE_COMPILE_CACHE on persistent trunk runner (T3)',
      file: '.github/workflows/trunk.yml',
      text: [
        'name: trunk', 'on:', '  push:', '    branches: [main]',
        'env:', '  NODE_COMPILE_CACHE: /tmp/siso-node-compile-cache',
        'jobs:', '  heavy:', '    runs-on: siso-ci-trunk', '    steps:', '      - run: npm test', '',
      ].join('\n'),
      rule: 'ci-physics/shared-trunk-compile-cache',
      line: 6,
      msg: /world-shared \/tmp NODE_COMPILE_CACHE/,
      fix: /runner\.temp/,
    },
    {
      name: 'CI-10 duplicate static checks via check:fast alongside npm run typecheck',
      file: '.github/workflows/pr.yml',
      text: CLEAN_PR_WORKFLOW.replace(
        '      - run: npm run typecheck',
        '      - run: |\n          npm run typecheck &\n          npm run check:fast -- a.ts &',
      ),
      rule: 'ci-physics/duplicate-fast-checks',
      line: 49,
      msg: /2x duplicate static checks/,
      fix: /--only-tests/,
    },
  ];
  for (const c of planted) {
    const found = checkWorkflowPhysics(c.file, c.text);
    const hit = found.find((f) => f.rule === c.rule);
    assertFindingMeta(hit, c.file, c.line, c.rule, c.msg, c.fix);
  }
});

test('inline pull_request trigger, multi-job boundaries, job-env scoping, and EOF parser edges', () => {
  const missingTimeout = `name: pr-inline
on: [pull_request, push]
env:
  NODE_COMPILE_CACHE: /tmp/cc
jobs:
  check:
    runs-on: ubuntu-24.04
    steps:
      - run: npm test
`;
  assertFindingMeta(
    checkWorkflowPhysics('.github/workflows/inline.yml', missingTimeout)[0],
    '.github/workflows/inline.yml', 6, 'ci-physics/pr-slow-tier', /pull_request job "check" omits timeout-minutes/, /<= 30/,
  );

  const okTimeout = missingTimeout.replace('    runs-on: ubuntu-24.04\n', '    runs-on: ubuntu-24.04\n    timeout-minutes: 30\n');
  assert.deepEqual(checkWorkflowPhysics('.github/workflows/inline.yml', okTimeout), []);

  const highTimeout = missingTimeout.replace('    runs-on: ubuntu-24.04\n', '    runs-on: ubuntu-24.04\n    timeout-minutes: 31\n');
  assertFindingMeta(
    checkWorkflowPhysics('.github/workflows/inline.yml', highTimeout)[0],
    '.github/workflows/inline.yml', 8, 'ci-physics/pr-slow-tier', /pull_request job "check" has timeout-minutes=31/, /<= 30/,
  );

  const gatedOffPr = highTimeout.replace('    runs-on:', "    if: github.event_name != 'pull_request'\n    runs-on:");
  assert.deepEqual(checkWorkflowPhysics('.github/workflows/inline.yml', gatedOffPr), []);

  // Multi-job: reusable job (no steps) before job with steps at offset 0, defaults after steps, step-level env ignored for job compile cache.
  const multiJob = `jobs:
  reusable:
    uses: ./.github/workflows/sub.yml
  worker:
    steps:
      - run: npm ci --ignore-scripts
        env:
          NODE_COMPILE_CACHE: /tmp/step-only
    defaults:
      run:
        working-directory: .bedrock
    env:
      TZ: UTC
    runs-on:
      - self-hosted
      - siso-ci-light`;
  const multiFindings = checkWorkflowPhysics('.github/workflows/multi.yml', multiJob);
  assert.equal(multiFindings.length, 1);
  assertFindingMeta(multiFindings[0], '.github/workflows/multi.yml', 4, 'ci-physics/missing-compile-cache', /job "worker"/, /NODE_COMPILE_CACHE/);

  // Job env ending before steps that mention NODE_COMPILE_CACHE must not satisfy job compile cache.
  const envBeforeSteps = `jobs:
  scoped:
    env:
      TZ: UTC
    steps:
      - run: |
          NODE_COMPILE_CACHE: /tmp/not-env
          npm test`;
  assertFindingMeta(
    checkWorkflowPhysics('.github/workflows/scoped.yml', envBeforeSteps)[0],
    '.github/workflows/scoped.yml', 2, 'ci-physics/missing-compile-cache', /job "scoped"/, /NODE_COMPILE_CACHE/,
  );

  // Job env at EOF (no steps) and multi-line runs-on at EOF exercise endIdx bounds cleanly.
  const trailingEnv = `jobs:
  onlyenv:
    env:
      TZ: UTC`;
  assert.deepEqual(checkWorkflowPhysics('.github/workflows/eof.yml', trailingEnv), []);
});

test('ci-physics and kit/workflow-unowned are UNEXEMPTIBLE via siso-exempt comments and applyExemptions', () => {
  assert.equal(isUnexemptibleRule('ci-physics'), true);
  assert.equal(isUnexemptibleRule('ci-physics/missing-compile-cache'), true);
  assert.equal(isUnexemptibleRule('kit/workflow-unowned'), true);
  assert.equal(isUnexemptibleRule('money/float-fee'), false);

  for (const rule of [
    'ci-physics',
    'ci-physics/missing-compile-cache',
    'ci-physics/uncollapsed-push-concurrency',
    'ci-physics/shared-trunk-compile-cache',
    'ci-physics/duplicate-fast-checks',
    'kit/workflow-unowned',
  ]) {
    const res = scanExemptions(
      '.github/workflows/quick.yml',
      `// siso-exempt(${rule}): reason="hurry up shipping hotfix" expires=2027-01-15`,
      '2026-12-14',
    );
    assert.equal(res.valid.length, 0, `${rule} must never yield a valid exemption`);
    const hit = res.findings.find((f) => f.rule === 'exemptions/unexemptible');
    assert.ok(hit && hit.message.includes(rule) && hit.fix.includes('no comment waiver'));
  }

  const realFinding = checkWorkflowPhysics(
    '.github/workflows/quick.yml',
    CLEAN_PR_WORKFLOW.replace(/  NODE_COMPILE_CACHE:.*\n/, ''),
  )[0];
  assert.ok(realFinding);
  const applied = applyExemptions(
    [realFinding],
    [{ file: realFinding.file, line: realFinding.line, rule: realFinding.rule, reason: 'synthetic override attempt', expires: '2027-01-15' }],
  );
  assert.equal(applied.suppressed.length, 0);
  assert.equal(applied.kept.length, 1);

  // Quarantine exemptions enforce hard 14-day cap (<=14d allowed, >=15d refused).
  const qOk = scanExemptions('a.test.ts', '// siso-exempt(quarantine/flake): reason="tracking flaky timeout fix" expires=2026-12-28', '2026-12-14');
  assert.equal(qOk.valid.length, 1);
  assert.equal(qOk.findings.length, 0);
  const qLong = scanExemptions('a.test.ts', '// siso-exempt(quarantine/flake): reason="tracking flaky timeout fix" expires=2026-12-29', '2026-12-14');
  assert.equal(qLong.valid.length, 0);
  assert.equal(qLong.findings[0]?.rule, 'exemptions/quarantine-too-long');
  const qBare = scanExemptions('a.test.ts', '// siso-exempt(quarantine): reason="tracking flaky timeout fix" expires=2026-12-29', '2026-12-14');
  assert.equal(qBare.findings[0]?.rule, 'exemptions/quarantine-too-long');
});

test('CI-08..CI-10 zero-FP on push-only heavy workflows and doctor-only check:fast; catches mixed PR/push /tmp cache', () => {
  // Push-only heavy workflow with per-commit concurrency is allowed (CI-08 targets PR/verify workflows).
  const heavySha = [
    'name: heavy', 'on:', '  push:', '    branches: [main]',
    'concurrency:', '  group: heavy-${{ github.sha }}', '  cancel-in-progress: false',
    'env:', '  NODE_COMPILE_CACHE: ${{ runner.temp }}/cc',
    'jobs:', '  suite:', '    runs-on: siso-ci-trunk', '    steps:', '      - run: npm test', '',
  ].join('\n');
  assert.deepEqual(checkWorkflowPhysics('.github/workflows/trunk-heavy.yml', heavySha), []);

  // Mixed PR+push self-hosted workflow sharing /tmp compile cache is caught once (deduplicated) by CI-09.
  const mixedTmp = [
    'name: mixed', 'on: [pull_request, push]',
    'env:', '  NODE_COMPILE_CACHE: /tmp/shared-cc',
    'jobs:', '  a:', '    runs-on: siso-ci-light', '    timeout-minutes: 10', '    steps:', '      - run: npm test',
    '  b:', '    runs-on: siso-ci-light', '    timeout-minutes: 10', '    steps:', '      - run: npm test', '',
  ].join('\n');
  const mixedHits = checkWorkflowPhysics('.github/workflows/mixed.yml', mixedTmp);
  assert.equal(mixedHits.filter((f) => f.rule === 'ci-physics/shared-trunk-compile-cache').length, 1);

  // Stamped client repo whose check:fast is doctor-only produces zero CI-10 false positives.
  const dupWf = CLEAN_PR_WORKFLOW.replace(
    '      - run: npm run typecheck',
    '      - run: |\n          npm run typecheck\n          npm run check:fast',
  );
  assert.deepEqual(
    checkWorkflowPhysics('.github/workflows/pr.yml', dupWf, { checkFastScript: 'node .agents/siso-kit.ts doctor .' }),
    [],
  );
  assert.equal(
    checkWorkflowPhysics('.github/workflows/pr.yml', dupWf, { checkFastScript: 'node bin/siso-check.ts --fast' })
      .filter((f) => f.rule === 'ci-physics/duplicate-fast-checks').length,
    1,
  );
});

test('ciPhysicsFindings handles missing dir, non-yaml files, path filtering, and runV2 discovery', async (t) => {
  const emptyRoot = mkdtempSync(join(tmpdir(), 'ci-physics-empty-'));
  const root = mkdtempSync(join(tmpdir(), 'ci-physics-repo-'));
  t.after(() => {
    rmSync(emptyRoot, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  });
  assert.deepEqual(ciPhysicsFindings(emptyRoot), []);
  mkdirSync(join(root, '.github', 'workflows'), { recursive: true });
  writeFileSync(join(root, '.github', 'workflows', 'README.md'), 'not a workflow');
  writeFileSync(join(root, '.github', 'workflows', 'extra.yaml'), CLEAN_PR_WORKFLOW.replace(/  NODE_COMPILE_CACHE:.*\n/, ''));
  assert.deepEqual(ciPhysicsFindings(root, new Set(['.github/workflows/other.yml'])), []);
  assert.ok(ciPhysicsFindings(root, new Set(['.github/workflows/extra.yaml'])).some((f) => f.rule === 'ci-physics/missing-compile-cache'));
  assert.ok(ciPhysicsFindings(root).some((f) => f.file === '.github/workflows/extra.yaml' && f.rule === 'ci-physics/missing-compile-cache'));
  const v2 = await runV2({ repo: root, today: '2026-12-14', v1: false, noCache: true });
  assert.ok(v2.findings.some((f) => f.file === '.github/workflows/extra.yaml' && f.rule === 'ci-physics/missing-compile-cache'));
});

test('CI-11..15 worker and controller faults cannot be waived', () => {
  for (const [rule, bad, good] of [
    ['stripped-warm-env', 'const env = { PATH, HOME }', 'const env = { PATH, HOME, NODE_COMPILE_CACHE }'],
    ['stripped-warm-env', 'delete env.DEMO_PG_POOL_SOCK', 'if (snapshotKey) delete env.DEMO_PG_POOL_SOCK'],
    ['pr-writable-compile-cache', 'DEMO_TSBUILDINFO_DIR: "/shared"', 'DEMO_TSBUILDINFO_DIR: "/shared", DEMO_TSBUILDINFO_WRITE: 0'],
    ['pr-writable-compile-cache', 'PROOF_CACHE_DIR=/store', 'PROOF_CACHE_DIR=/store PROOF_CACHE_WRITE=0'],
    ['privileged-repo-import', 'spawn(bin,args,{env:{...process.env}})', 'spawn(bin,args,{env:workerEnv()})'],
    ['privileged-repo-import', 'import(adapterPath)', "import('./native.ts')"],
    ['silent-cache-miss', 'linkRunnerStore(); hit=false', 'linkRunnerStore(); healthCheck(); hit=false'],
    ['stage1-clock-wall', 'shadowSample(tests)', 'const stage1TimeoutMs = 100; shadowSample(tests)'],
    ['stage1-clock-wall', 'const stage1Cap = 1; shadowSample(mediaTests)', 'const stage1Cap = 1; shadowSample(excludeMedia(tests))'],
  ] as const) {
    const id = 'ci-physics/' + rule;
    assert.ok(isUnexemptibleRule(id));
    assert.deepEqual(checkCiSource('pr-controller.ts', bad).map(f => f.rule), [id], bad);
    assert.deepEqual(checkCiSource('pr-controller.ts', good), [], good);
  }
  const workflow = CLEAN_PR_WORKFLOW.replace('TZ: UTC', 'TZ: UTC\n  DEMO_TSBUILDINFO_DIR: /shared');
  assert.ok(checkWorkflowPhysics('pr.yml', workflow).some(f => f.rule === 'ci-physics/pr-writable-compile-cache'));
});

test('CI-16 requires Linux container isolation and all teeth even with no workflow directory', t => {
  const root = mkdtempSync(join(tmpdir(), 'daemon-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, '.siso'));
  writeFileSync(join(root, 'kit.lock'), JSON.stringify({ params: { ciMode: 'local-daemon' } }));
  const rule = 'ci-physics/local-daemon-parity';
  assert.deepEqual(DAEMON_POLICY.required, ['R1', 'R2', 'R3', 'R4', 'R5', 'R6', 'R7', 'R8', 'R9', 'missing-test', 'prove-live', 'fail-on-skip']);
  const bare = mkdtempSync(join(tmpdir(), 'daemon-config-'));
  t.after(() => rmSync(bare, { recursive: true, force: true }));
  assert.equal(checkDaemonParity(bare, 'local-daemon')[0]?.rule, rule);
  writeFileSync(join(bare, 'gates.config.json'), JSON.stringify({ ciMode: 'local-daemon' }));
  assert.equal(checkDaemonParity(bare)[0]?.rule, rule);
  assert.ok(isUnexemptibleRule(rule));
  assert.equal(ciPhysicsFindings(root)[0]?.rule, rule);
  const check = (value: unknown) => {
    writeFileSync(join(root, '.siso/ci-daemon.json'), JSON.stringify(value));
    return ciPhysicsFindings(root);
  };
  for (const change of [{ privileged: true }, { os: 'darwin' }, { isolation: 'host' }, { required: DAEMON_POLICY.required.slice(1) }, { weak: true }]) {
    assert.equal(check({ ...DAEMON_POLICY, ...change })[0]?.rule, rule);
  }
  assert.deepEqual(check(DAEMON_POLICY), []);
});

test('worker discovery respects scope, comments and source locations', t => {
  const root = mkdtempSync(join(tmpdir(), 'worker-discovery-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const files = ['worker.ts', 'worker.test.ts', 'worker.md', 'other.ts', 'runner.sh'];
  const bad = 'const env = { PATH };';
  for (const file of files) writeFileSync(join(root, file), bad);
  const found = ciPhysicsFindings(root, new Set(files.slice(0, 4)), files);
  assert.deepEqual(found.map(f => f.file), ['worker.ts']);
  assert.deepEqual(checkCiSource('worker.ts', '// delete env.PG_POOL_SOCK\n/* hit=false runnerStore */'), []);
  assert.deepEqual(checkCiSource('runner.sh', '# PROOF_CACHE_DIR=/cache'), []);
  const between = '/* one\ntwo */ a(); // three\nconst env = { PATH }; /* four */\nprocess.env.PROOF_CACHE_DIR = x; // five';
  const at = checkCiSource('worker.ts', between).map(f => `${f.rule}:${f.line}`);
  assert.deepEqual(at, ['ci-physics/stripped-warm-env:3', 'ci-physics/pr-writable-compile-cache:4']);
  assert.deepEqual(checkCiSource('worker.ts', 'env.TSBUILDINFO_DIR = x;').map(f => f.rule), ['ci-physics/pr-writable-compile-cache']);
  assert.deepEqual(checkCiSource('worker.ts', "spawn('git', [], { env: { PATH } });"), []);
  assert.deepEqual(checkCiSource('worker.ts', 'const env = { PATH, NODE_COMPILE_CACHE };\n' + bad).map(f => f.line), [2]);
  assert.deepEqual(checkCiSource('worker.ts', 'const allowlist = ["PATH"];\nuse(NODE_COMPILE_CACHE);').map(f => f.line), [1]);
  assert.deepEqual(checkCiSource('controller.ts', 'const copy = { ...process.env };'), []);
  assert.deepEqual(checkCiSource('controller.ts', 'realpathSync(f); relative(a,b); if (bad) throw Error(); import(f);'), []);
  assert.equal(checkCiSource('controller.ts', 'realpathSync(f); relative(a,b); import(f);').length, 1);
  assert.deepEqual(checkCiSource('worker.sh', 'PROOF_CACHE_DIR=/cache', false), []);
  const cache = checkCiSource('worker.sh', 'echo start\nPROOF_CACHE_DIR=/cache', true, 8);
  assertFindingMeta(cache[0], 'worker.sh', 9, 'ci-physics/pr-writable-compile-cache', /CI-12/, /PROOF_CACHE_WRITE=0/);
});

test('only PR jobs apply shared-cache write restrictions and retain workflow line numbers', () => {
  const bad = '      - run: PROOF_CACHE_DIR=/store npm test';
  const workflow = CLEAN_PR_WORKFLOW + bad + '\n  trusted:\n    if: github.event_name != \'pull_request\'\n    steps:\n' + bad + '\n';
  const hits = (s: string) => checkWorkflowPhysics('pr.yml', s).filter(f => f.rule === 'ci-physics/pr-writable-compile-cache');
  assert.deepEqual(hits(workflow).map(f => f.line), [CLEAN_PR_WORKFLOW.split('\n').length]);
  assert.deepEqual(hits(workflow.replace('pull_request:', 'push:').replace('TZ: UTC', 'TZ: UTC\n  PROOF_CACHE_DIR: /cache')), []);
});

test('CI-17 budget-ratchet validates ci-budget.json, caps PR job timeouts, and cannot be waived', (t) => {
  const rule = 'ci-physics/budget-ratchet';
  assert.ok(isUnexemptibleRule(rule));
  const root = mkdtempSync(join(tmpdir(), 'ci-budget-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, '.github', 'workflows'), { recursive: true });
  const prWf = [
    'name: pr', 'on:', '  pull_request:',
    'env:', '  NODE_COMPILE_CACHE: ${{ github.workspace }}/../.cc',
    'jobs:', '  check:', '    runs-on: ubuntu-latest', '    timeout-minutes: 15',
    '    steps:', '      - run: node --test', '',
  ].join('\n');
  writeFileSync(join(root, '.github/workflows/pr.yml'), prWf);
  assert.deepEqual(ciPhysicsFindings(root), [], 'without budget file, 15m PR job is within default 30m cap');

  const valid = { schema: CI_BUDGET_SCHEMA, maxPrMinutes: 10, maxCheckSeconds: 240, maxJobTimeoutMinutes: 10, maxStepSeconds: { tsgo: 15 } };
  writeFileSync(join(root, CI_BUDGET_FILE), JSON.stringify(valid));
  const over = ciPhysicsFindings(root);
  assert.equal(over.length, 1);
  assert.equal(over[0]?.rule, rule);
  assert.equal(over[0]?.file, '.github/workflows/pr.yml');

  writeFileSync(join(root, '.github/workflows/pr.yml'), prWf.replace('timeout-minutes: 15', 'timeout-minutes: 10'));
  assert.deepEqual(ciPhysicsFindings(root), []);
  // Exact 30-minute boundary is allowed and maxStepSeconds entries survive parsing.
  const atCap = { schema: CI_BUDGET_SCHEMA, maxPrMinutes: 30, maxCheckSeconds: 300, maxJobTimeoutMinutes: 30, maxStepSeconds: { tsgo: 15 } };
  writeFileSync(join(root, CI_BUDGET_FILE), JSON.stringify(atCap));
  const parsed = checkCiBudget(root);
  assert.deepEqual(parsed.findings, []);
  assert.deepEqual(parsed.budget?.maxStepSeconds, { tsgo: 15 });

  for (const bad of [
    'not-json',
    JSON.stringify({ ...valid, schema: 'wrong/1' }),
    JSON.stringify({ ...valid, maxPrMinutes: 31 }),
    JSON.stringify({ ...valid, maxJobTimeoutMinutes: 31 }),
    JSON.stringify({ ...valid, maxPrMinutes: 0 }),
    JSON.stringify({ ...valid, maxStepSeconds: { tsgo: -1 } }),
    JSON.stringify({ ...valid, disabled: true }),
  ]) {
    writeFileSync(join(root, CI_BUDGET_FILE), bad);
    const hits = checkCiBudget(root).findings;
    assert.equal(hits.length, 1, `expected failure for ${bad}`);
    assert.equal(hits[0]?.rule, rule);
    assert.match(hits[0]?.fix ?? '', new RegExp(CI_BUDGET_SCHEMA));
  }
  // Path-scoped scan on an unrelated non-workflow file skips budget findings.
  assert.deepEqual(ciPhysicsFindings(root, new Set(['unrelated.ts'])), []);
});
