// The locks turn red on every gate-weakening edit from audit section 5.2 (a lint rule removed or lowered, a floor
// dropped, a test filtered, a hook unwired, an action unpinned, Node floated, a failure swallowed), each with its own
// rule, while bedrock's own tree holds every one. Scratch copies need no git, so this also runs in a mutant's clone.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { isRecord, parseJson } from '../packages/contract/contract.api.ts';
import { checkLocks } from '../packages/teeth/enforcement-locks.ts';
import { checkLint, checkPlaneWorkflow, checkWorkflow, checkWorkflowScripts, readLintLock } from '../packages/teeth/workflow-and-lint-lock.ts';
import { fastCloneSync } from '../packages/truth/index.ts';
import { recordScore } from '../test-support/harden.ts';
import { ROOT } from '../test-support/harness.ts';

const BEDROCK = ROOT;
const TL = join(ROOT, 'packages', 'teeth');
const TESTS_STEP = '      - run: npm run test:cold -- --shard ${{ matrix.shard }} --greens .siso/greens/tests-${{ strategy.job-index }}.json\n';
const WF = '.github/workflows/verify.yml', SHARES = Array.from({ length: 12 }, (_, i) => `${i + 1}/12`);
const PROOF_SHARDS = new RegExp(`(\\n {2}proofs:\\n[\\s\\S]*?)shard: \\[${SHARES.join(', ')}\\]`);
/** What a change can be made of: leave one kind out of the pull-request paths and such a change runs no check. */
const PATHS = ['**/*.ts', '**/*.json', '**/*.yml', '**/*.sh', '**/*.rt', '**/*.antt', '.agents/**', '.claude/**', '.github/**'];
const CORE = 'packages/formal/release-core/src/main.rt';
/** What a lock's message must say for the attacks whose rule alone does not name the cause. */
const ATTACK_SAYS: Readonly<Record<string, RegExp>> = {
  'relax the oxlint step with -A all': /a flag or another config relaxes it/,
  'drop --deny-warnings from the type-aware oxlint step': /type-aware oxlint step lost --deny-warnings/,
};
const dirs: string[] = [];
const scratch = (tag: string): string => { const d = mkdtempSync(`/tmp/harden-${tag}-`); dirs.push(d); return d; };
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

const SKIP = new Set(['node_modules', '.git', '.out', '.siso', 'scratch', 'coverage']);

describe('locks: the edits audit 5.2 made without any check noticing are red', () => {
  /** One pristine clone + reusable worktree; each attack mutates 1-2 files and restores them from base (<1 ms/attack). */
  let baseDir: string | null = null;
  const ensureBase = (): string => {
    if (!baseDir) {
      baseDir = scratch('locks-base');
      fastCloneSync(BEDROCK, baseDir, { skip: SKIP });
    }
    return baseDir;
  };
  const overlay = (): string => {
    const dir = scratch('locks');
    fastCloneSync(ensureBase(), dir, { hardlink: true });
    return dir;
  };
  const touched = new Set<string>();
  const touch = (rel: string): void => { touched.add(rel); };
  const restoreTouched = (dir: string): void => {
    const base = ensureBase();
    for (const rel of touched) {
      rmSync(join(dir, rel), { force: true });
      linkSync(join(base, rel), join(dir, rel));
    }
    touched.clear();
  };
  const rules = (dir: string): string[] => [...new Set(checkLocks(dir).map((f) => f.rule))].toSorted();
  const write = (dir: string, rel: string, content: string): void => {
    touch(rel);
    rmSync(join(dir, rel), { force: true });
    writeFileSync(join(dir, rel), content);
  };
  /** A deleted file is touched too, so the next attack starts from a whole copy. */
  const del = (dir: string, rel: string): void => {
    touch(rel);
    rmSync(join(dir, rel));
  };
  const edit = (dir: string, rel: string, from: string | RegExp, to: string): void => {
    const text = readFileSync(join(dir, rel), 'utf8');
    const next = text.replace(from, to);
    assert.notEqual(next, text, `${rel}: the attack did not apply: ${String(from).slice(0, 120)}`);
    write(dir, rel, next);
  };
  /** The settings.json line that runs one hook, with its separator. */
  const unwire = (hook: string): RegExp => new RegExp(`\\s*\\{ "type": "command", "command": "sh \\\\"\\$CLAUDE_PROJECT_DIR/\\.agents/hooks/${hook}\\.sh\\\\"" \\},?`, 'g');
  const json = (dir: string, rel: string, change: (v: Record<string, unknown>) => void): void => {
    const v = parseJson(readFileSync(join(dir, rel), 'utf8'));
    assert.ok(isRecord(v));
    change(v);
    write(dir, rel, `${JSON.stringify(v, null, 2)}\n`);
  };
  const ATTACKS: Array<[string, (d: string) => void, string]> = [
    ['remove typescript/no-explicit-any from oxlint.json', (d) => json(d, 'packages/lint/oxlint.json', (v) => { if (isRecord(v['rules'])) delete v['rules']['typescript/no-explicit-any']; }), 'lint/rule-removed'],
    ['lower no-empty to warn', (d) => json(d, 'packages/lint/oxlint.json', (v) => { if (isRecord(v['rules'])) v['rules']['no-empty'] = 'warn'; }), 'lint/rule-lowered'],
    ['turn import/no-cycle off in an override', (d) => json(d, 'packages/lint/oxlint.json', (v) => { if (Array.isArray(v['overrides'])) v['overrides'].push({ files: ['src/**'], rules: { 'import/no-cycle': 'off' } }); }), 'lint/override-disables'],
    ['remove max-depth from oxlint.json', (d) => json(d, 'packages/lint/oxlint.json', (v) => { if (isRecord(v['rules'])) delete v['rules']['max-depth']; }), 'lint/rule-removed'],
    ['raise complexity above its ceiling', (d) => json(d, 'packages/lint/oxlint.json', (v) => { if (isRecord(v['rules'])) v['rules']['complexity'] = ['error', { max: 116 }]; }), 'lint/ceiling-raised'],
    ['raise max-depth above its ceiling (V15)', (d) => json(d, 'packages/lint/oxlint.json', (v) => { if (isRecord(v['rules'])) v['rules']['max-depth'] = ['error', { max: 7 }]; }), 'lint/ceiling-raised'],
    ['raise max-lines-per-function above its ceiling (V15)', (d) => json(d, 'packages/lint/oxlint.json', (v) => {
      if (isRecord(v['rules'])) v['rules']['max-lines-per-function'] = ['error', { max: 361, skipBlankLines: true, skipComments: true }];
    }), 'lint/ceiling-raised'],
    ['raise the advisory max-lines-per-function above its ceiling', (d) => json(d, 'packages/lint/oxlint.json', (v) => {
      if (isRecord(v['rules'])) v['rules']['max-lines-per-function'] = ['warn', { max: 361, skipBlankLines: true, skipComments: true }];
    }), 'lint/ceiling-raised'],
    ['drop the max from max-lines-per-function', (d) => json(d, 'packages/lint/oxlint.json', (v) => { if (isRecord(v['rules'])) v['rules']['max-lines-per-function'] = 'error'; }), 'lint/ceiling-raised'],
    ['drop the max from the advisory max-lines-per-function',
      (d) => json(d, 'packages/lint/oxlint.json', (v) => { if (isRecord(v['rules'])) v['rules']['max-lines-per-function'] = 'warn'; }),
      'lint/ceiling-raised'],
    // Path A (2.25.0): denyWarnings is false, so a ceiling rule may sit at warn but never off, missing or relaxed per path.
    ['remove max-lines-per-function from oxlint.json',
      (d) => json(d, 'packages/lint/oxlint.json', (v) => { if (isRecord(v['rules'])) delete v['rules']['max-lines-per-function']; }),
      'lint/rule-removed'],
    ['turn max-lines-per-function off (keeping its max)', (d) => json(d, 'packages/lint/oxlint.json', (v) => {
      if (isRecord(v['rules'])) v['rules']['max-lines-per-function'] = ['off', { max: 360, skipBlankLines: true, skipComments: true }];
    }), 'lint/rule-lowered'],
    ['turn max-lines-per-function off in an override',
      (d) => json(d, 'packages/lint/oxlint.json', (v) => { if (Array.isArray(v['overrides'])) v['overrides'].push({ files: ['src/**'], rules: { 'max-lines-per-function': 'off' } }); }),
      'lint/override-disables'],
    ['raise max-lines-per-function in an override', (d) => json(d, 'packages/lint/oxlint.json', (v) => {
      if (Array.isArray(v['overrides'])) v['overrides'].push({ files: ['src/**'], rules: { 'max-lines-per-function': ['warn', { max: 9000 }] } });
    }), 'lint/ceiling-raised'],
    ['lower default-case (switch exhaustiveness) to warn',
      (d) => json(d, 'packages/lint/oxlint.json', (v) => { if (isRecord(v['rules'])) v['rules']['default-case'] = 'warn'; }),
      'lint/rule-lowered'],
    ['change verify\'s floor from T3 to T0', (d) => edit(d, 'bin/siso-check.ts', "'--fail-below', 'T3'", "'--fail-below', 'T0'"), 'locks/floor'],
    ['delete the floor', (d) => edit(d, 'bin/siso-check.ts', ", '--fail-below', 'T3'", ''), 'locks/floor'],
    ['drop --deny-warnings from the type-aware oxlint step', (d) => edit(d, 'bin/siso-check.ts', "'--deny-warnings', ", ''), 'locks/deny-warnings'],
    ['relax the oxlint step with -A all',
      (d) => edit(d, 'bin/siso-check.ts', "'-c', 'packages/lint/oxlint.json', ", "'-c', 'packages/lint/oxlint.json', '-A', 'all', "),
      'locks/oxlint-step'],
    ['hide oxlint findings with --quiet',
      (d) => edit(d, 'bin/siso-check.ts', "'-c', 'packages/lint/oxlint.json', ", "'-c', 'packages/lint/oxlint.json', '--quiet', "),
      'locks/oxlint-step'],
    ['lint with a swapped oxlint config',
      (d) => edit(d, 'bin/siso-check.ts', "'-c', 'packages/lint/oxlint.json', ", "'-c', 'scratch/oxlint.json', "),
      'locks/oxlint-step'],
    ['delete the test steps from the workflow', (d) => edit(d, WF, / {6}- run: npm run test:cold.*\n/g, ''), 'workflow/missing-test'],
    ['delete npm run verify from the workflow', (d) => edit(d, WF, / {6}- run: npm run verify:ci.*\n/, ''), 'workflow/missing-verify'],
    ['unpin checkout to a tag', (d) => edit(d, '.github/workflows/verify.yml', /actions\/checkout@[0-9a-f]{40}/, 'actions/checkout@v4'), 'workflow/unpinned-action'],
    ['float Node to 24', (d) => edit(d, '.github/workflows/verify.yml', 'node-version: 24.22.3', 'node-version: 24'), 'workflow/node-not-exact'],
    ['run plain node --test again', (d) => json(d, 'package.json', (v) => { if (isRecord(v['scripts'])) v['scripts']['test'] = 'node --test'; }), 'workflow/fail-on-skip'],
    ['run CI\'s cold suite through plain node --test', (d) => json(d, 'package.json', (v) => { if (isRecord(v['scripts'])) v['scripts']['test:cold'] = 'node --test'; }), 'locks/test-script'],
    ['swallow the test exit code', (d) => edit(d, WF, TESTS_STEP, TESTS_STEP.replace('\n', ' || true\n')), 'workflow/swallowed-failure'],
    ['continue on error', (d) => edit(d, WF, TESTS_STEP, `${TESTS_STEP}        continue-on-error: true\n`), 'workflow/swallowed-failure'],
    ['drop the live re-proof', (d) => {
      edit(d, '.github/workflows/verify.yml', /          npm run prove:verify-live.*\n/, '');
    }, 'workflow/prove-live'],
    ['give the token write-all', (d) => edit(d, '.github/workflows/verify.yml', 'permissions:\n  contents: read\n', 'permissions: write-all\n'), 'workflow/permissions'],
    ['unwire the generated-file guard from the file tools', (d) => edit(d, '.claude/settings.json', unwire('generated-file-guard'), ''), 'locks/hook-wiring'],
    ['unwire the Bash guard bundle (tamper-guard runs inside it)', (d) => edit(d, '.claude/settings.json', unwire('bash-guard'), ''), 'locks/hook-wiring'],
    ['drop the Stop hook', (d) => json(d, '.claude/settings.json', (v) => { if (isRecord(v['hooks'])) delete v['hooks']['Stop']; }), 'locks/hook-wiring'],
    ['hollow out a thin hook entry', (d) => write(d, '.agents/hooks/live-and-secret-guard.sh', '#!/bin/sh\nexit 0\n'), 'locks/hook-entry'],
    ['delete the wired Bash entry', (d) => del(d, '.agents/hooks/bash-guard.sh'), 'locks/hook-entry'],
    ['delete the Stop hook entry', (d) => del(d, '.agents/hooks/stop-verify.sh'), 'locks/hook-entry'],
    ['hollow out an entry only bash-guard reaches', (d) => write(d, '.agents/hooks/worktree-guard.sh', '#!/bin/sh\nexit 0\n'), 'locks/hook-entry'],
    ['remove the owner of .agents/', (d) => edit(d, '.github/CODEOWNERS', /^\/\.agents\/.*\n/m, ''), 'locks/codeowners'],
    ['own the plane with the kit placeholder team', (d) => edit(d, '.github/CODEOWNERS', /@example-org\//g, '@your-org/'), 'locks/codeowners-placeholder'],
    ['call a script package.json lacks from the workflow',
      (d) => edit(d, WF, '      - run: npm run locks\n', '      - run: npm run locks\n      - run: npm run lokcs\n'),
      'workflow/missing-script'],
    ['delete a script the workflow calls',
      (d) => json(d, 'package.json', (v) => { if (isRecord(v['scripts'])) delete v['scripts']['locks']; }),
      'workflow/missing-script'],
    ['filter tests out of the strict run', (d) => json(d, 'package.json', (v) => { if (isRecord(v['scripts'])) v['scripts']['test'] = `${String(v['scripts']['test'])} --test-skip-pattern refund`; }), 'locks/test-filter'],
    ['filter tests out of the CI step', (d) => edit(d, WF, TESTS_STEP, TESTS_STEP.replace('\n', ' --test-name-pattern smoke\n')), 'workflow/test-filter'],
    ['run only the changed files in the gating run', (d) => json(d, 'package.json', (v) => { if (isRecord(v['scripts'])) v['scripts']['test'] = `${String(v['scripts']['test'])} --changed`; }), 'locks/test-filter'],
    ['filter the cold run', (d) => json(d, 'package.json', (v) => { if (isRecord(v['scripts'])) v['scripts']['test:cold'] = `${String(v['scripts']['test:cold'])} --test-only`; }), 'locks/test-filter'],
    ['skip tests in scripts.verify', (d) => json(d, 'package.json', (v) => {
      if (isRecord(v['scripts'])) v['scripts']['verify'] = `${String(v['scripts']['verify'])} --no-test`;
    }), 'locks/verify-filter'],
    ['skip typecheck in scripts.verify', (d) => json(d, 'package.json', (v) => {
      if (isRecord(v['scripts'])) v['scripts']['verify'] = `${String(v['scripts']['verify'])} --no-typecheck`;
    }), 'locks/verify-filter'],
    // Re-audit #2 (P02 P03 P06): the heavy job installs every tool verify needs, the pull-request job runs the tests,
    // the locks and diff mutants.
    ['drop the gitleaks install from the heavy job', (d) => edit(d, '.github/ci-tools.sh', /^.*gitleaks.*\n/gm, ''), 'workflow/tool-not-installed'],
    ['drop the actionlint install from the heavy job', (d) => edit(d, '.github/ci-tools.sh', /^.*actionlint.*\n/gm, ''), 'workflow/tool-not-installed'],
    ['drop shellcheck from the apt line', (d) => edit(d, '.github/ci-tools.sh', / python3-yaml shellcheck/g, ' python3-yaml'), 'workflow/tool-not-installed'],
    ['drop the locks from the pull-request job', (d) => edit(d, '.github/workflows/verify.yml', '      - run: npm run locks\n', ''), 'workflow/fast-job'],
    ['measure no mutants on a pull request', (d) => edit(d, WF, /^.*siso-diff-mutants.*--merge-base.*\n/m, ''), 'workflow/fast-job'],
    ['measure only the first ten mutants',
      (d) => edit(d, WF, '--merge-base --direct --json', '--merge-base --max-mutants 10 --direct --json'), 'workflow/fast-job'],
    ['a job waits for one that is gone', (d) => edit(d, WF, 'needs: [heavy, proofs,', 'needs: [heavy, gone, proofs,'), 'workflow/missing-job'],
    ['drop the tests job', (d) => edit(d, WF, '\n  tests:\n', '\n  tests-later:\n'), 'workflow/certify-gate'],
    // The rules proved in Rattle: a weaker promise is proved just as well, so what each core promises is pinned, and the queue proves it.
    ['a promise becomes a tautology',
      (d) => edit(d, CORE, 'never_during_show { result.moved_in_show ≡ false }', 'never_during_show { 0 ≡ 0 }'), 'formal/property-changed'],
    ['a promise is dropped', (d) => edit(d, CORE, /^ *ensures flag_parity .*\n/m, ''), 'formal/property-changed'],
    ['a promise only for the inputs that keep it', (d) => edit(d, 'packages/formal/ledger-core/src/main.rt', 'requires { s.n ≤ 2 }', 'requires { s.n ≤ 1 }'),
      'formal/property-changed'],
    ['a function may panic or never end', (d) => edit(d, CORE, /#\[total\]\n/, ''), 'formal/property-changed'],
    ['a word the promises use means less', (d) => edit(d, 'packages/formal/shard-core/specs/Lib.antt', /$/, '\n-- weaker\n'), 'formal/property-changed'],
    // R-W4 P1-2: step-level keys are read over the whole step item, in any order and across blank lines.
    ['continue-on-error on the dash line before run:', (d) => edit(d, WF, '      - run: npm run locks\n',
      '      - continue-on-error: true\n        run: npm run locks\n'), 'workflow/swallowed-failure'],
    ['continue-on-error as an expression after run:', (d) => edit(d, WF, '      - run: npm run locks\n',
      '      - run: npm run locks\n        continue-on-error: ${{ true }}\n'), 'workflow/swallowed-failure'],
    ['continue-on-error as an expression before run: on a required step',
      (d) => edit(d, WF, '      - run: npm run locks\n',
      '      - continue-on-error: ${{ github.event_name == \'push\' }}\n        run: npm run locks\n'),
      'workflow/job-disabled'],
    ['a blank line between if: false and run:', (d) => edit(d, WF, '      - run: npm run locks\n',
      '      - if: false\n\n        run: npm run locks\n'), 'workflow/job-disabled'],
    ['run the locks under a shell that runs nothing', (d) => edit(d, WF, '      - run: npm run locks\n',
      '      - shell: \'true {0}\'\n        run: npm run locks\n'), 'workflow/job-disabled'],
    ['P01: drop a planted mutant from proof.features.json by hand', (d) => json(d, 'proof.features.json', (v) => { const f = Array.isArray(v['features']) ? v['features'][0] : undefined; if (isRecord(f) && Array.isArray(f['planted'])) f['planted'].pop(); }), 'proof/features-drift'],
    // Re-audit #3 (V04): the nine weakenings that stayed green on v1.1.2, plus the private deny list (V16).
    ['take the sum of gitleaks out of the list of tools', (d) => edit(d, '.github/ci-tools.sh', /get gitleaks\.tgz [0-9a-f]{64} [0-9a-f]{64}/, 'get gitleaks.tgz none none'), 'workflow/unchecked-download'],
    ['fetch the latest gitleaks release', (d) => edit(d, '.github/ci-tools.sh', /releases\/download\/v8\.30\.1\/gitleaks_8\.30\.1_linux_\{arm64\|x64\}\.tar\.gz/, 'releases/latest/download/gitleaks_linux_x64.tar.gz'), 'workflow/unpinned-download'],
    ['replace the actionlint install with a comment naming it', (d) => edit(d, '.github/ci-tools.sh', /^.*actionlint.*\n/gm, '  # actionlint comes with the runner image\n'), 'workflow/tool-not-installed'],
    ['build kamal-proxy @latest', (d) => edit(d, '.github/ci-tools.sh', /kamal-proxy@v0\.10\.4/g, 'kamal-proxy@latest'), 'workflow/unpinned-download'],
    ['diff mutants at --threshold 0', (d) => edit(d, '.github/workflows/verify.yml', '")" --threshold 80', '")" --threshold 79'), 'workflow/mutant-threshold'],
    ['drop queue trigger', (d) => edit(d, WF, '  merge_group:\n', ''), 'workflow/job-disabled'],
    ['skip fast on queue', (d) => edit(d, WF, " || github.event_name == 'merge_group'", ''), 'workflow/job-disabled'],
    ['switch the heavy job off', (d) => edit(d, '.github/workflows/verify.yml', "  heavy:\n    if: github.event_name != 'push' && (github.event_name != 'pull_request' || startsWith(github.head_ref, 'release/'))\n", '  heavy:\n    if: false\n'), 'workflow/job-disabled'],
    ['drop the rehearsal test step', (d) => edit(d, '.github/workflows/verify.yml', /^.*packages\/deploy\/rehearsal\.test\.ts\n/m, ''), 'workflow/rehearsal-step'],
    ['put the rehearsal behind if: false', (d) => edit(d, WF, '      - run: node packages/teeth/strict-test-assert.ts -- packages/deploy/rehearsal.test.ts\n',
      '      - if: false\n        run: node packages/teeth/strict-test-assert.ts -- packages/deploy/rehearsal.test.ts\n'), 'workflow/job-disabled'],
    ['narrow the pull-request paths to docs', (d) => edit(d, WF, '  pull_request:\n', "  pull_request:\n    paths: ['docs/**']\n"), 'workflow/paths-narrowed'],
    ...PATHS.map((left): [string, (d: string) => void, string] => [`leave ${left} out of the pull-request paths`,
      (d) => edit(d, WF, '  pull_request:\n', `  pull_request:\n    paths: ['${PATHS.filter((p) => p !== left).join("', '")}']\n`),
      'workflow/paths-narrowed']),
    ['drop the private deny list from the OSS step', (d) => edit(d, '.github/workflows/verify.yml', / --require-deny\b/g, ''), 'workflow/oss-deny'],
    ['gate a required step behind if: false', (d) => edit(d, WF, / {6}- run: npm run verify:ci.*\n/, '      - if: false\n        run: npm run verify:ci\n'),
      'workflow/job-disabled'],
    ['leave a proved core out of the queue', (d) => edit(d, WF, /^ *approvals approvals .*\n/m, ''), 'workflow/core-not-proved'],
    ['add a core the plan does not know', (d) => mkdirSync(join(d, 'packages/formal/new-core')), 'workflow/core-not-proved'],
    ['a second job answers to certified', (d) => edit(d, '.github/workflows/basics.yml', /^jobs:\n/m, 'jobs:\n  certified:\n    runs-on: x\n'),
      'workflow/required-name'],
    ['let a build no landing needs take every machine', (d) => edit(d, '.github/workflows/one-pass.yml', /^ {6}max-parallel: 2.*\n/m, ''),
      'workflow/takes-the-machines'],
    ['skip a proof on a change to its core', (d) => edit(d, WF, 'HEAD -- "packages/formal/$core-core" ', 'HEAD -- '), 'workflow/changed-job'],
    ['measure the cores from the change ahead', (d) => edit(d, WF, /(&& tip=.* )refs\/remotes\/origin\/main\)/, '$1HEAD^1)'), 'workflow/changed-job'],
    ['prove no core at all', (d) => edit(d, WF, 'bash packages/formal/prove-core.sh "$CORE" "$CRATE"', 'true'), 'workflow/changed-job'],
    // The proofs matrix: a shard no job runs leaves its features unproven under a green check.
    ['drop pre-merge release freshness', (d) => edit(d, WF, '  certified:\n', '  certified-disabled:\n'), 'workflow/certify-gate'],
    ['drop plan job check', (d) => edit(d, WF, /node bin\/siso-flywheel-fresh\.ts plan[^\n]*/, 'echo skip'), 'workflow/certify-gate'],
    ['drop assemble record step', (d) => edit(d, WF, /node bin\/siso-flywheel-fresh\.ts record[^\n]*/, 'echo skip'), 'workflow/certify-gate'],
    ['drop tag actions read permission', (d) => edit(d, WF, '      actions: read\n      contents: write\n',
      '      contents: write\n'), 'workflow/certify-gate'],
    ['drop tag artifact verification', (d) => edit(d, WF, /node bin\/siso-flywheel-fresh\.ts verify-artifact[^\n]*/, 'echo skip'), 'workflow/certify-gate'],
    ['certified omits router state check', (d) => edit(d, WF, /case "\$ROUTER_STATE" in/, 'case "ok" in'), 'workflow/certify-gate'],
    ['certified drops a certify job from needs', (d) => edit(d, WF, /(\n {4}needs: \[fast, plan, .*), certify-assemble\]\n/, '$1]\n'), 'workflow/certify-gate'],
    ['certified accepts red proofs', (d) => edit(d, WF, '"proofs:$PROOFS_RESULT" ', ''), 'workflow/certify-gate'],
    ['certified accepts red tests', (d) => edit(d, WF, '"tests:$TESTS_RESULT" ', ''), 'workflow/certify-gate'],
    ['skip the assembly when a certify job is red', (d) => edit(d, WF, "!cancelled() && needs.plan.result == 'success' && ((", '(('), 'workflow/job-disabled'],
    ['switch certify-pass-k off', (d) => edit(d, WF, /( {2}certify-pass-k:\n {4}needs: \[plan\]\n {4}if: )[^\n]*/, '$1false'), 'workflow/job-disabled'],
    ['prove one shard by hand', (d) => edit(d, WF, '--jobs 4 --shard ${{ matrix.shard }}', '--jobs 4 --shard 1/3'), 'workflow/proof-shard'],
    ['leave a shard out of the matrix', (d) => edit(d, WF, PROOF_SHARDS, `$1shard: [${SHARES.slice(0, -1).join(', ')}]`), 'workflow/proof-shard'],
    ['exclude a shard from the matrix', (d) => edit(d, WF, PROOF_SHARDS,
      `$1shard: [${SHARES.join(', ')}]\n        exclude:\n          - shard: 12/12`), 'workflow/proof-shard'],
    ['shard the live re-proof by a matrix key that lists nothing', (d) => edit(d, WF, '--jobs 4 --shard ${{ matrix.shard }}', '--jobs 4 --shard ${{ matrix.part }}'),
      'workflow/proof-shard'],
    ['run the CI clock and test:cold nowhere', (d) => edit(d, WF, / {6}- run: npm run test:cold.*\n/g, ''), 'workflow/ci-clock'],
    ['skip the receipt check on every CI run', (d) => edit(d, WF, /npm run verify:ci\n/, 'npm run verify:ci -- --certifying\n'),
      'workflow/ci-clock'],
    ['drop the live re-proof under the CI clock', (d) => edit(d, WF, / {10}npm run prove:verify-live .*\n/, ''),
      'workflow/ci-clock'],
  ];

  test('bedrock HEAD holds every lock the audit named, and so does a scratch copy of it', () => {
    const head = checkLocks(BEDROCK);
    assert.deepEqual(head.map((f) => `${f.file}:${f.line} ${f.rule}`), [], 'bedrock HEAD holds every lock');
    const dir = overlay();
    assert.deepEqual(checkLocks(dir).map((f) => `${f.file}:${f.line} ${f.rule}`), []);
    recordScore('locks-baseline', { bedrockHeadBroken: head.length, copyBroken: 0 });
  });

  test('each gate-weakening edit in ATTACKS is red, with its own rule', () => {
    const caught: string[] = [];
    const dir = overlay();
    for (const [name, attack, rule] of ATTACKS) {
      attack(dir);
      const got = rules(dir);
      if (name === 'drop pre-merge release freshness' || name === 'drop the live re-proof under the CI clock') {
        const diagnostic = checkLocks(dir).find(f => f.rule === rule);
        assert.ok(diagnostic?.message && diagnostic.fix, 'the failed workflow must show the problem and a repair');
        assert.match(diagnostic.message, name.startsWith('drop pre-merge') ? /certified/ : /proves the features live/);
        assert.match(diagnostic.fix, name.startsWith('drop pre-merge') ? /certified/ : /prove:verify-live/);
      }
      const says = ATTACK_SAYS[name];
      if (says) assert.match(checkLocks(dir).find((f) => f.rule === rule)?.message ?? '', says, `${name}: the finding names the cause`);
      restoreTouched(dir);
      assert.ok(got.includes(rule), `${name}: expected ${rule}, got [${got.join(', ')}]`);
      caught.push(name);
    }
    recordScore('locks', { attacks: ATTACKS.length, caught: caught.length, names: caught });
  });

  test('the CLI exits 0 on bedrock HEAD, 1 with file:line and Fix on an attacked copy; the template alone is clean', () => {
    const bin = join(TL, 'bin', 'siso-locks.ts');
    const green = spawnSync(process.execPath, [bin, '--repo', BEDROCK], { encoding: 'utf8' });
    assert.equal(green.status, 0, green.stdout + green.stderr);
    const dir = overlay();
    edit(dir, '.github/workflows/verify.yml', /actions\/checkout@[0-9a-f]{40}/, 'actions/checkout@v4');
    const red = spawnSync(process.execPath, [bin, '--repo', dir], { encoding: 'utf8' });
    assert.equal(red.status, 1);
    assert.match(red.stdout, /\.github\/workflows\/verify\.yml:\d+ +error +workflow\/unpinned-action/);
    assert.match(red.stdout, /\n    Fix: /);
    const template = readFileSync(join(TL, 'templates', 'verify.yml'), 'utf8');
    assert.deepEqual(checkWorkflow('verify.yml', template, 'node packages/teeth/strict-test-assert.ts -- test/*.test.ts'), []);
    assert.deepEqual(checkWorkflow('verify.yml', template, 'TZ=UTC node bin/siso-test.ts'), []);
  });

  // W4: a ref-wide group with cancel-in-progress: true let each push to main cancel the check of the push before it.
  test('the verify workflows never cancel a trunk run: PR runs share a group per PR, each trunk push gets its own', () => {
    const W4 = /group: verify-\$\{\{ github\.(?:workflow \}\}-\$\{\{ github\.)?ref \}\}|cancel-in-progress: true/;
    for (const f of [join(TL, 'templates', 'verify.yml'), join(BEDROCK, '.github', 'workflows', 'verify.yml')]) {
      const text = readFileSync(f, 'utf8');
      assert.doesNotMatch(text, W4, `${f} lets a newer push cancel the trunk check`);
      assert.match(text, /github\.event\.pull_request\.number \|\| github\.sha/, `${f}: group by PR number, else by commit`);
      assert.match(text, /cancel-in-progress: \$\{\{ github\.event_name == 'pull_request' \}\}/, `${f}: only PR runs cancel`);
    }
  });

  // 22 Dec 2026: one 504 while fetching a tool failed a whole run whose change only touched text. The checksums guard what arrives.
  test('every download in a workflow is tried again after a network error', () => {
    const dir = join(BEDROCK, '.github', 'workflows');
    const curls = readdirSync(dir).filter((f) => f.endsWith('.yml')).flatMap((f) => readFileSync(join(dir, f), 'utf8').split('\n')
      .filter((l) => /(?:^|[\s;&|(])curl\s/.test(l) && !/^\s*#/.test(l)).map((l) => `${f}: ${l.trim()}`));
    assert.ok(curls.length > 0, 'the downloads are still found');
    assert.deepEqual(curls.filter((l) => !l.includes('curl --retry 4 --retry-all-errors ')), []);
  });

  // Audit P2: the template's `npm ci --ignore-scripts` left .bin/ast-grep an unlinked placeholder (ENOEXEC in CI).
  test('the install step: the template rebuilds @ast-grep/cli; npm install, unguarded npm ci and an unlinked ast-grep are red', () => {
    const template = readFileSync(join(TL, 'templates', 'verify.yml'), 'utf8');
    const SAFE = '- run: npm ci --ignore-scripts && npm rebuild @ast-grep/cli\n';
    assert.ok(template.includes(SAFE), 'the template installs with --ignore-scripts and rebuilds @ast-grep/cli');
    const STRICT = 'node packages/teeth/strict-test-assert.ts -- test/*.test.ts';
    const rulesOf = (text: string): string[] => [...new Set(checkWorkflow('verify.yml', text, STRICT).map((f) => f.rule))].toSorted();
    assert.deepEqual(rulesOf(template), []);
    const swap = (to: string): string => { const next = template.replace(SAFE, to); assert.notEqual(next, template); return next; };
    assert.deepEqual(rulesOf(swap('- run: npm install\n')), ['workflow/npm-install'], 'bare npm install');
    assert.deepEqual(rulesOf(swap('- run: npm i\n')), ['workflow/npm-install'], 'npm i');
    assert.deepEqual(rulesOf(swap('- run: npm install -g wrangler\n')), ['workflow/npm-install'], 'an unpinned global CLI');
    assert.deepEqual(rulesOf(swap('- run: npm ci && npm rebuild @ast-grep/cli\n')), ['workflow/npm-ci-scripts'], 'npm ci runs every install script');
    assert.deepEqual(rulesOf(swap('- run: npm ci --ignore-scripts\n')), ['workflow/ast-grep-unlinked'], 'the v2.2.0 template line');
    assert.deepEqual(
      rulesOf(swap('- run: npm ci --ignore-scripts # npm rebuild @ast-grep/cli\n')),
      ['workflow/ast-grep-unlinked'],
      'a rebuild in a comment rebuilds nothing',
    );
    const pinnedAndRebuild = '- run: npm install -g wrangler@4.158.0\n      - run: npm ci --ignore-scripts\n      - run: npm rebuild @ast-grep/cli\n';
    assert.deepEqual(rulesOf(swap(pinnedAndRebuild)), [], 'a pinned global CLI and a rebuild in its own step');
    // The kit's stamped client workflow rebuilds ast-grep inside the kit checkout it runs from.
    const stampedRun = '- run: cd .bedrock && npm ci --ignore-scripts && npm rebuild @ast-grep/cli\n      - run: npm ci --ignore-scripts\n';
    const stamped = template.replace(SAFE, stampedRun);
    assert.deepEqual(rulesOf(stamped), []);
  });

  test('single-pass verify: --no-test and --no-typecheck require explicit test and typecheck in the same job', () => {
    const template = readFileSync(join(TL, 'templates', 'verify.yml'), 'utf8');
    const STRICT = 'node packages/teeth/strict-test-assert.ts -- test/*.test.ts';
    const singlePass = template.replace('- run: npm run verify\n', '- run: npm run verify -- --no-typecheck --no-test\n');
    assert.notEqual(singlePass, template);
    assert.deepEqual(checkWorkflow('verify.yml', singlePass, STRICT), []);

    // Splitting verify --no-test / --no-typecheck into a job without npm test / typecheck is red even if another job runs them.
    const splitJob = (verifyLine: string, extraSteps: string): string => [
      template.trimEnd(),
      '  pr:',
      '    runs-on: ubuntu-24.04',
      '    steps:',
      `      - run: ${verifyLine}`,
      extraSteps,
    ].filter(Boolean).join('\n') + '\n';

    const noTestInJob = checkWorkflow('verify.yml', splitJob('npm run verify -- --no-test', '      - run: npm run typecheck'), STRICT);
    assert.ok(noTestInJob.some((f) => f.rule === 'workflow/missing-test' && f.message.includes('job pr') && f.message.includes('--no-test')));

    const noTcInJob = checkWorkflow('verify.yml', splitJob('npm run verify -- --no-typecheck', '      - run: npm test'), STRICT);
    assert.ok(noTcInJob.some((f) => f.rule === 'workflow/missing-typecheck' && f.message.includes('job pr') && f.message.includes('--no-typecheck')));

    // A path check mentioning .../tsgo (like the runner-store probe) must not satisfy TYPECHECK_CMD.
    const probeOnly = checkWorkflow('verify.yml', splitJob('npm run verify -- --no-typecheck', '      - run: test -x "$store/node_modules/.bin/tsgo"'), STRICT);
    assert.ok(probeOnly.some((f) => f.rule === 'workflow/missing-typecheck' && f.message.includes('job pr')));

    const directNoTest = checkWorkflow('verify.yml', splitJob('node .agents/siso-kit.ts verify . --no-test', ''), STRICT);
    assert.ok(directNoTest.some((f) => f.rule === 'workflow/missing-test' && f.message.includes('job pr')));

    const commented = checkWorkflow('verify.yml', splitJob('echo ok # npm run verify -- --no-test --no-typecheck', ''), STRICT);
    assert.deepEqual(commented, []);
  });

  test('witness proof locks stay active whenever a repo opts into signed witness receipts', () => {
    const base = readFileSync(join(BEDROCK, WF), 'utf8');
    const opts = { hostTools: [], proof: true };
    const missingSig = checkPlaneWorkflow(WF, base, opts);
    assert.ok(missingSig.some((f) => f.rule === 'workflow/proof-signature'), 'proof:true demands signed prove-anti-forge check');
  });
});

test('workflow/missing-script: names the step; --if-present, other packages, dynamic names and present scripts pass', () => {
  const wf = [
    'jobs:',
    '  a:',
    '    steps:',
    '      - run: npm run lint',
    '      - run: npm run gone -- --flag',
    '      - run: npm run maybe --if-present',
    '      - run: npm run build -w packages/app',
    '      - run: npm run ${{ matrix.script }}',
    '      - run: |',
    '          npm run lint & pids+=($!)',
    '          npm run -s also-gone && echo ok',
    '      - run: npm run-script typo || exit 1',
    '',
  ].join('\n');
  const got = checkWorkflowScripts('wf.yml', wf, new Set(['lint'])).map((f) => `${f.line} ${f.rule} ${/"npm run ([^"]+)"/.exec(f.message)?.[1] ?? ''}`);
  assert.deepEqual(got, ['5 workflow/missing-script gone', '11 workflow/missing-script also-gone', '12 workflow/missing-script typo']);
  // Negative control: the same workflow against a package.json holding every name is clean.
  assert.deepEqual(checkWorkflowScripts('wf.yml', wf, new Set(['lint', 'gone', 'also-gone', 'typo'])), []);
});

test('workflow/missing-script: only npm in command position is a call; comments, echo and quoted text are not', () => {
  const wf = [
    'jobs:',
    '  a:',
    '    steps:',
    '      - run: |',
    '          # npm run ghost',
    '          echo npm run ghost',
    '          echo "npm run ghost && npm run ghost"',
    "          printf '%s' 'npm run ghost'",
    '          npm run lint # npm run ghost',
    '          TZ=UTC npm run ghost',
    '          foo && npm run ghost',
    '          env CI=1 npm run ghost',
    '          out=$(npm run ghost)',
    '          out=`npm run ghost`',
    '          npm run -- ghost --if-present',
    '',
  ].join('\n');
  const lines = checkWorkflowScripts('wf.yml', wf, new Set(['lint'])).map((f) => f.line);
  assert.deepEqual(lines, [10, 11, 12, 13, 14, 15], 'the six real calls fire, the five non-calls on lines 5-9 do not');
  // After `--` the words are the script's: `npm run -- ghost --if-present` still calls ghost and is not optional.
});

test('locks/codeowners-placeholder: siso-locks flags the kit stand-in team; kit doctor allows it only for a stamp with no owners', () => {
  const dir = mkdtempSync('/tmp/harden-placeholder-');
  dirs.push(dir);
  mkdirSync(join(dir, '.github'), { recursive: true });
  const placeholder = (o?: { allowKitPlaceholderOwners: boolean }): string[] =>
    checkLocks(dir, o).filter((f) => f.rule === 'locks/codeowners-placeholder').map((f) => `${f.file}:${f.line}`);
  writeFileSync(join(dir, '.github/CODEOWNERS'), '# plane\n/.github/   @your-org/enforcement-owners\n');
  assert.deepEqual(placeholder(), ['.github/CODEOWNERS:2']);
  assert.deepEqual(placeholder({ allowKitPlaceholderOwners: true }), []);
  writeFileSync(join(dir, '.github/CODEOWNERS'), '# plane\n/.github/   @YOUR-ORG\n');
  assert.deepEqual(placeholder(), ['.github/CODEOWNERS:2'], 'the bare org, any case');
  writeFileSync(join(dir, '.github/CODEOWNERS'), '/.github/ @your-org/enforcement-owners\n');
  assert.deepEqual(placeholder(), ['.github/CODEOWNERS:1'], 'the first line counts');
  // Negative controls: a real team, a team merely containing the word, and the placeholder in a comment are clean.
  for (const text of ['/.github/ @example-org/enforcement-owners\n', '/.github/ @your-org-platform/owners\n', '# @your-org/x\n/.github/ @acme/owners\n']) {
    writeFileSync(join(dir, '.github/CODEOWNERS'), text);
    assert.deepEqual(placeholder(), [], text);
  }
});

test('lint ceilings: a removed or switched-off ceiling rule is one finding, and an override at the ceiling is allowed', () => {
  const lock = readLintLock();
  const base = parseJson(readFileSync(join(ROOT, 'packages/lint/oxlint.json'), 'utf8'));
  assert.ok(isRecord(base) && isRecord(base['rules']) && Array.isArray(base['overrides']));
  const ceiling = lock.ceilings?.['max-lines-per-function'];
  assert.equal(ceiling, 360);
  const about = (edit: (rules: Record<string, unknown>, overrides: unknown[]) => void): string[] => {
    const cfg = structuredClone(base);
    if (isRecord(cfg) && isRecord(cfg['rules']) && Array.isArray(cfg['overrides'])) edit(cfg['rules'], cfg['overrides']);
    return checkLint('packages/lint/oxlint.json', JSON.stringify(cfg, null, 2), lock)
      .filter((f) => f.message.includes('max-lines-per-function')).map((f) => f.rule);
  };
  assert.deepEqual(about(() => undefined), [], 'the shipped config holds');
  assert.deepEqual(about((r) => { delete r['max-lines-per-function']; }), ['lint/rule-removed']);
  assert.deepEqual(about((r) => { r['max-lines-per-function'] = 'off'; }), ['lint/rule-lowered']);
  assert.deepEqual(about((_, o) => { o.push({ files: ['src/**'], rules: { 'max-lines-per-function': ['warn', { max: 360 }] } }); }), [],
    'an override exactly at the ceiling is not a raise');
  assert.deepEqual(about((_, o) => { o.push({ files: ['src/**'], rules: { 'max-lines-per-function': ['warn', { max: 361 }] } }); }),
    ['lint/ceiling-raised']);
});

test('workflow/missing-script needs a package.json object: an unreadable one is not "every script is missing"', () => {
  const dir = mkdtempSync('/tmp/harden-scripts-');
  dirs.push(dir);
  mkdirSync(join(dir, '.github/workflows'), { recursive: true });
  writeFileSync(join(dir, WF), 'jobs:\n  a:\n    steps:\n      - run: npm run ghost\n');
  const missing = (): string[] => checkLocks(dir).filter((f) => f.rule === 'workflow/missing-script').map((f) => f.message);
  writeFileSync(join(dir, 'package.json'), '[]\n');
  assert.deepEqual(missing(), []);
  writeFileSync(join(dir, 'package.json'), '{ "scripts": {} }\n');
  assert.equal(missing().length, 1, 'a real package.json without the script is red');
});

test('the required check waits for the walls, the plan, the proofs, the tests and each certify job, and names the one it lost', () => {
  const base = readFileSync(join(BEDROCK, WF), 'utf8');
  const all = ['fast', 'plan', 'proofs', 'heavy', 'cores', 'tests', 'mutants', 'tree-tests', 'queue-mutants',
    'certify-pass-k', 'certify-verify', 'certify-mutants', 'certify-audit', 'certify-assemble'];
  const list = `    needs: [${all.join(', ')}]\n`;
  assert.equal(base.split(list).length, 2, 'one job needs them all');
  const why = (text: string): string[] => checkPlaneWorkflow(WF, text, { hostTools: [], proof: false }).map((f) => `${f.rule} ${f.message}`);
  assert.deepEqual(why(base), []);
  for (const lost of all) {
    assert.deepEqual(why(base.replace(list, `    needs: [${all.filter((n) => n !== lost).join(', ')}]\n`)),
      [`workflow/certify-gate job certified is missing needs: ${lost}.`]);
  }
  const off = why(base.replace(/( {2}certify-audit:\n {4}needs: \[plan\]\n {4}if: )[^\n]*/, '$1false'));
  assert.match(off.join(), /^workflow\/job-disabled job certify-audit runs only `if: false`/);
});

test('the road to a merge and a tag: no step can be switched off, cut short, narrowed or answered by hand', () => {
  const base = readFileSync(join(BEDROCK, WF), 'utf8');
  const found = (text: string): string[] => [...checkWorkflow(WF, text, null), ...checkPlaneWorkflow(WF, text, { hostTools: [], proof: false })]
    .map((f) => f.rule).filter((r) => r !== 'workflow/fail-on-skip');
  assert.deepEqual(found(base), []);
  const plan = "        if: github.event_name == 'pull_request' || github.event_name == 'merge_group'\n        run: node bin/siso-flywheel-fresh.ts plan";
  const queueOnly = "    if: github.event_name != 'push'"
    + " && (github.event_name != 'pull_request' || startsWith(github.head_ref, 'release/'))\n";
  const proofs = `  proofs:\n${queueOnly}`;
  const either = "github.event_name == 'pull_request' || github.event_name == 'merge_group'";
  const notDraft = "    if: github.event_name == 'pull_request' && startsWith(github.head_ref, 'release/') && !github.event.pull_request.draft\n";
  const mutants = `  mutants:\n${notDraft}`;
  const queueMutants = "  queue-mutants:\n    needs: [plan]\n"
    + "    if: github.event_name == 'merge_group' && needs.plan.outputs.certify == 'true' && needs.plan.outputs.measured == ''\n";
  const from = "        env:\n          MEASURED_FROM: ${{ github.event_name == 'merge_group' && steps.decide.outputs.base || 'HEAD^1' }}\n";
  const list = '        shard: ${{ fromJSON(needs.plan.outputs.shares) }}\n';
  const bySize = /^ {8}shard: .*pull_request\.additions.*\n/m.exec(base)?.[0] ?? '?';
  const ahead = '      - if: github.event.pull_request.draft != true\n        env:\n          GH_TOKEN';
  const score = "      - if: github.event.pull_request.draft != true && ("
    + "(github.event_name == 'pull_request' && startsWith(github.head_ref, 'release/')) || "
    + "(github.event_name == 'merge_group' && needs.plan.outputs.certify == 'true' && needs.plan.outputs.measured == ''))\n"
    + "        run: |\n          shares=";
  const attacks: readonly (readonly [string, string, string, string])[] = [
    ['prove a chosen few', ' --jobs 4 --shard ${{ matrix.shard }}', ' --jobs 4 --only gates.engine --shard ${{ matrix.shard }}', 'workflow/certify-gate'],
    ['prove nothing in the merge queue', proofs, proofs.replace("'push'", "'merge_group'"), 'workflow/job-disabled'],
    ['let the plan say that something is proven', proofs, "  proofs:\n    needs: [plan]\n"
      + "    if: ${{ needs.plan.outputs.proven != 'true' && (github.event_name != 'push' && github.event_name != 'pull_request') }}\n",
      'workflow/job-disabled'],
    ...['tests', 'heavy'].flatMap((job): [string, string, string, string][] => [
      [`leave ${job} until after landing`, `  ${job}:\n${queueOnly}`, `  ${job}:\n${queueOnly.replace("'push'", "'merge_group'")}`, 'workflow/job-disabled'],
      [`land a red ${job}`, `"${job}:$${job.toUpperCase()}_RESULT"`, '', 'workflow/certify-gate'],
    ]),
    ['skip the walls on a draft', `  fast:\n    if: ${either} || github.event_name == 'push'\n`, `  fast:\n${notDraft}`, 'workflow/job-disabled'],
    ['never look again when a draft is ready', ', ready_for_review]', ']',
      'workflow/job-disabled workflow/job-disabled workflow/job-disabled workflow/job-disabled'],
    ['leave the mutants out of the queue', queueMutants, queueMutants.replace("== 'merge_group'", "== 'push'"), 'workflow/job-disabled'],
    ['land with red mutants', '[ "queue-mutants:$QUEUE_MUTANTS_RESULT" = "queue-mutants:$want" ] || ', 'true || ', 'workflow/certify-gate'],
    ['take a word for what was measured that nobody looked up', '      - id: standing\n', '      - id: said\n', 'workflow/job-disabled workflow/job-disabled'],
    ['say that all of it was measured', 'measured: ${{ steps.standing.outputs.measured }}', "measured: '#1 at a by run 2'",
      'workflow/job-disabled workflow/job-disabled'],
    ['certify without reading what was measured', 'case "$MEASURED" in', 'case "" in', 'workflow/certify-gate'],
    ['measure the last change of a group only', 'DIFF_BASE: ${{ needs.plan.outputs.base }}', 'DIFF_BASE: HEAD^1', 'workflow/fast-job'],
    ['measure something else in the queue', '      - *measure-share\n', '      - run: echo measured\n', 'workflow/fast-job'],
    ['leave a green to tests and count it nowhere', '        run: npm run greens -- .siso/greens\n', '        run: ls .siso/greens\n', 'workflow/certify-gate'],
    ['count the greens of a folder of its own', ' greens -- .siso/greens\n', ' greens -- .siso/receipts\n', 'workflow/certify-gate workflow/job-disabled'],
    ['count the greens on some changes', "if: github.event_name == 'merge_group'\n        run: npm run greens", "if: github.actor == 'a'\n        run: npm run greens",
      'workflow/job-disabled'],
    ['count the greens and go on', '-- .siso/greens\n', '-- .siso/greens\n        continue-on-error: true\n',
      'workflow/job-disabled workflow/swallowed-failure'],
    ['prove without writing down what was green', ' --greens ".siso/greens/proofs-${{ strategy.job-index }}.json" "${opts[@]}"', '', 'workflow/certify-gate'],
    ['test without writing down what was green', ' --greens .siso/greens/tests-${{ strategy.job-index }}.json', '', 'workflow/certify-gate'],
    ['land past a release', ' --shas "$RELEASES_AHEAD"', ' --shas ""', 'workflow/certify-gate workflow/job-disabled'],
    ['say that no release stands ahead', '${{ needs.plan.outputs.releases_ahead }}', "''", 'workflow/certify-gate'],
    ['never look at the rule again', ' --rule "$PLANNED_RULE"', ' --rule HEADGREEN', 'workflow/certify-gate workflow/job-disabled'],
    ['say which rule the plan saw', '${{ needs.plan.outputs.rule }}', 'HEADGREEN', 'workflow/certify-gate'],
    ['switch the question off', ahead, ahead.replace('!= true', '== 1'), 'workflow/job-disabled'],
    ['go on whatever the release says', ahead, ahead.replace('        env', '        continue-on-error: true\n        env'),
      'workflow/job-disabled workflow/swallowed-failure'],
    ['leave out what a fork changed', mutants,
      mutants.replace('!github', 'github.event.pull_request.head.repo.full_name == github.repository && !github'), 'workflow/job-disabled'],
    ['skip the cores whatever was touched', "cores != '[]' && ", "cores == 'x' && ", 'workflow/job-disabled'],
    ['prove the cores only after landing',
      "cores != '[]' && (github.event_name == 'schedule' || github.event_name == 'workflow_dispatch'"
        + " || (github.event_name == 'merge_group' && needs.plan.outputs.certify == 'true')"
        + " || (github.event_name == 'pull_request' && startsWith(github.head_ref, 'release/')))",
      "cores != '[]' && github.event_name != 'merge_group'", 'workflow/job-disabled'],
    ['land with a red core', '"cores:$CORES_RESULT" =', '"cores:$want" =', 'workflow/certify-gate'],
    ['write the touched cores by hand', 'CORES_TOUCHED: ${{ needs.plan.outputs.cores }}', "CORES_TOUCHED: '[]'", 'workflow/certify-gate'],
    ['switch the plan off', plan, plan.replace(/if: .*/, 'if: false'), 'workflow/job-disabled'],
    ['switch a pass-k run off', '      - name: Run pass-k shard\n', '      - name: Run pass-k shard\n        if: false\n', 'workflow/job-disabled'],
    ['switch the verdict off', '      - name: Enforce certification result\n', '      - name: Enforce certification result\n        if: false\n', 'workflow/job-disabled'],
    ['leave before the verdict', '          case "$EVENT_NAME" in\n', '          exit 0\n          case "$EVENT_NAME" in\n', 'workflow/swallowed-failure'],
    ['switch the mutants off', mutants, '  mutants:\n    needs: [plan]\n    if: false\n', 'workflow/job-disabled'],
    ['measure one share of the mutants', '--direct --json --shard ${{ matrix.shard }}', '--direct --json --shard 1/3',
      'workflow/fast-job workflow/proof-shard workflow/proof-shard'],
    ['score no share', score, score.replace('!= true', '== 1'), 'workflow/job-disabled'],
    ['let a poor score pass', score,
      score.replace('        run', '        continue-on-error: true\n        run'), 'workflow/job-disabled workflow/swallowed-failure'],
    ['switch the tests of a folder off', `  tree-tests:\n${notDraft}`, '  tree-tests:\n    if: false\n', 'workflow/job-disabled'],
    ['never wait for the tests of a folder', 'if [ "$TREE_TESTS_RESULT" != success ]', 'if [ "$TREE_TESTS_RESULT" = cancelled ]', 'workflow/certify-gate'],
    ['score lower', '" --threshold 80\n', '" --threshold 60\n', 'workflow/mutant-threshold'],
    ['score nothing', /^ *node bin\/siso-diff-mutants\.ts --merge .*\n/m.exec(base)?.[0] ?? '?', '', 'workflow/fast-job'],
    ['never wait for the mutation shares', 'if [ "$SHARES_RESULT" != success ]', 'if [ "$SHARES_RESULT" = cancelled ]', 'workflow/certify-gate'],
    // Three steps of the pull request's job run by share, the change's own tests behind the wall, the rows it touches and its mistakes, and one
    // of the queue's.
    ['leave a share of the mutants to nobody', bySize, bySize.replace('"1/3", "2/3", "3/3"', '"1/3", "2/3"'),
      'workflow/proof-shard workflow/proof-shard workflow/proof-shard'],
    ['leave a share to nobody in the queue', list, '        shard: [1/3, 2/3]\n', 'workflow/proof-shard'],
    ['exclude a share of the mutants', bySize, `${bySize}        exclude: [{ shard: 1/3 }]\n`,
      'workflow/proof-shard workflow/proof-shard workflow/proof-shard'],
    ['write the list of shares by hand', /run: node bin\/siso-diff-mutants\.ts --shares .*/.exec(base)?.[0] ?? '?',
      `run: echo 'shares=["1/3"]' >> "$GITHUB_OUTPUT"`, 'workflow/proof-shard'],
    ['count the shares of another change', `--merge-base >> "$GITHUB_OUTPUT"\n${from}`, `--merge-base >> "$GITHUB_OUTPUT"\n${from.replace('HEAD^1', 'HEAD')}`,
      'workflow/proof-shard'],
    ['look up the runs of a part of the queue', `--base "$MEASURED_FROM" >> "$GITHUB_OUTPUT"\n${from}`,
      `--base "$MEASURED_FROM" >> "$GITHUB_OUTPUT"\n${from.replace('steps.decide.outputs.base', "'HEAD^1'")}`, 'workflow/job-disabled workflow/job-disabled'],
    ['test one share of the suite', 'test:cold -- --shard ${{ matrix.shard }}', 'test:cold -- --shard 1/3', 'workflow/certify-gate workflow/proof-shard'],
    ['write a verdict by hand', 'PROOFS_RESULT: ${{ needs.proofs.result }}', 'PROOFS_RESULT: success', 'workflow/certify-gate'],
    ['write the plan by hand', 'PLAN_CERTIFY: ${{ needs.plan.outputs.certify }}', "PLAN_CERTIFY: 'false'", 'workflow/certify-gate'],
    ['write the router state by hand', 'ROUTER_STATE: ${{ needs.certify-assemble.outputs.state }}', 'ROUTER_STATE: work', 'workflow/certify-gate'],
    ['never compare one certify job', '            "certify-audit:$AUDIT_RESULT" \\\n', '', 'workflow/certify-gate'],
    ['certify without the feature receipts', '        run: node packages/truth/bin/siso-prove.ts --repo . --check\n', '        run: ls .siso/receipts/features\n', 'workflow/certify-gate'],
    ['tag without the feature receipts', '          node packages/truth/bin/siso-prove.ts --repo . --check\n', '', 'workflow/certify-gate'],
  ];
  for (const [name, from, to, rule] of attacks) {
    assert.equal(base.split(from).length, 2, `${name}: one place to attack`);
    assert.equal(found(base.replace(from, () => to)).toSorted().join(' '), rule, name);
  }
});

/** The workflow as somebody leaves it who takes a job out for good: its block, its place in `needs`, its result, and what `certified` asks of it. */
function without(text: string, job: string): string {
  const word = `${job.replaceAll('-', '_').toUpperCase()}_RESULT`, lines = text.split('\n'), from = lines.indexOf(`  ${job}:`);
  assert.ok(from > 0, `${job} stands in the workflow`);
  const more = lines.slice(from + 1).findIndex((l) => /^ {2}\S/.test(l));
  return [...lines.slice(0, from), ...lines.slice(from + 1 + more)]
    .map((l) => (l.startsWith('    needs: [fast, plan,') ? l.replace(` ${job},`, '') : l.replace(`"${job}:$${word}"`, '')))
    .filter((l) => !l.includes(word)).join('\n');
}

test('a job the queue needs cannot go from everywhere at once and leave a green verdict', () => {
  const base = readFileSync(join(BEDROCK, WF), 'utf8');
  for (const job of ['tests', 'proofs', 'heavy', 'cores', 'queue-mutants']) {
    const said = checkPlaneWorkflow(WF, without(base, job), { hostTools: [], proof: false }).filter((f) => f.rule === 'workflow/certify-gate');
    assert.match(said.map((f) => f.message).join('\n'), new RegExp(`\\b${job}\\b`), `${job} is gone, and nobody said a word`);
  }
});

test('the push and the pull request may skip what the queue runs only where a merge queue runs it on the same commit', () => {
  const base = readFileSync(join(BEDROCK, WF), 'utf8');
  const said = (text: string): string[] => checkPlaneWorkflow(WF, text, { hostTools: [], proof: false })
    .filter((f) => /^job (?:tests|proofs|heavy|cores) /.test(f.message)).map((f) => `${f.message} ${f.fix}`);
  const proofs = (cond: string): string => base.replace(/( {2}proofs:\n)[^\n]*\n/, (_, head: string) => head + cond);
  assert.deepEqual([base, proofs('')].map(said), [[], []]);
  const queueless = said(base.replace('  merge_group:\n', ''));
  const cold = checkPlaneWorkflow(WF, base.replaceAll(/ {6}- run: npm run test:cold.*\n/g, ''), { hostTools: [], proof: false });
  assert.match(cold.find((f) => f.rule === 'workflow/ci-clock')?.message ?? '', /but no job runs test:cold, so the gold suites never run\.$/);
  assert.equal(queueless.length, 4, 'without a queue nothing else runs them');
  for (const f of queueless) assert.match(f, /some change reaches main without it\. drop the condition/);
});

test('the certified job script enforces every merge_group rule and passes pull_request', () => {
  const wf = readFileSync(join(BEDROCK, WF), 'utf8');
  const block = wf.slice(wf.indexOf('\n  certified:'), wf.indexOf('\n      # The mutant shares are scored as one change'));
  const marker = '        run: |\n';
  const start = block.indexOf(marker);
  assert.ok(start > 0, 'certified has run block');
  const script = block.slice(start + marker.length).split('\n').map((l) => l.replace(/^ {10}/, '')).join('\n');
  const run = (env: Record<string, string>) =>
    spawnSync('bash', ['-eu', '-c', script], { encoding: 'utf8', env: { PATH: process.env['PATH'] ?? '', ...env } });
  const baseEnv = {
    EVENT_NAME: 'merge_group', HEAD_REF: '', PLAN_RESULT: 'success', PLAN_CERTIFY: 'true', PLAN_BLOCKED: 'false',
    PLAN_REASON: 'plane changed', PLAN_FIX: '', DRAFT: '',
    FAST_RESULT: 'success', PROOFS_RESULT: 'success', HEAVY_RESULT: 'success', CORES_RESULT: 'success',
    CORES_TOUCHED: '[{"core":"a","crate":"b"}]',
    QUEUE_MUTANTS_RESULT: 'success', SHARES_RESULT: 'skipped', TREE_TESTS_RESULT: 'skipped',
    TESTS_RESULT: 'success', PASS_K_RESULT: 'success', VERIFY_RESULT: 'success', MEASURED: '',
    MUTANTS_RESULT: 'success', AUDIT_RESULT: 'success', ASSEMBLE_RESULT: 'success', ROUTER_STATE: 'work',
  };
  const queue = ['TESTS_RESULT', 'PROOFS_RESULT', 'HEAVY_RESULT', 'CORES_RESULT', 'QUEUE_MUTANTS_RESULT'];
  const certify = ['PASS_K_RESULT', 'VERIFY_RESULT', 'MUTANTS_RESULT', 'AUDIT_RESULT', 'ASSEMBLE_RESULT'];
  const allSkipped = Object.fromEntries([...queue, ...certify].map((k) => [k, 'skipped']));
  const pr = { ...baseEnv, EVENT_NAME: 'pull_request', HEAD_REF: 'feat/small', DRAFT: 'false', ...allSkipped, ROUTER_STATE: '' };
  const releasePr = {
    ...baseEnv, EVENT_NAME: 'pull_request', HEAD_REF: 'release/v1.0.0', DRAFT: 'false',
    QUEUE_MUTANTS_RESULT: 'skipped', SHARES_RESULT: 'success', TREE_TESTS_RESULT: 'success',
  };
  const plain = {
    ...baseEnv, PLAN_CERTIFY: 'false', QUEUE_MUTANTS_RESULT: 'skipped', CORES_RESULT: 'skipped',
    ...Object.fromEntries(certify.map((k) => [k, 'skipped'])), ROUTER_STATE: '',
  };
  assert.equal(run(pr).status, 0);
  assert.equal(run(releasePr).status, 0);
  assert.equal(run(plain).status, 0);
  assert.equal(run({ ...pr, PLAN_RESULT: 'failure' }).status, 1);
  assert.equal(run({ ...pr, FAST_RESULT: 'failure' }).status, 1);
  for (const from of [pr, releasePr, plain]) {
    for (const undecided of [{ PLAN_CERTIFY: '' }, { PLAN_BLOCKED: '' }, { PLAN_CERTIFY: 'maybe' }]) {
      assert.equal(run({ ...from, ...undecided }).status, 1, `a plan that says ${JSON.stringify(undecided)} decided nothing`);
    }
  }
  for (const key of ['FAST_RESULT', 'TESTS_RESULT', 'PROOFS_RESULT', 'HEAVY_RESULT']) {
    for (const bad of ['skipped', 'cancelled', 'failure', '']) assert.equal(run({ ...plain, [key]: bad }).status, 1, `plain ${key}=${bad} must fail certified`);
  }
  assert.equal(run({ ...plain, QUEUE_MUTANTS_RESULT: 'success' }).status, 1, 'routine merge expects queue-mutants skipped');
  assert.equal(run({ ...plain, CORES_RESULT: 'success' }).status, 1, 'routine merge expects cores skipped');
  for (const key of ['FAST_RESULT', 'SHARES_RESULT', 'TREE_TESTS_RESULT', 'TESTS_RESULT', 'PROOFS_RESULT', 'HEAVY_RESULT', 'CORES_RESULT', ...certify]) {
    for (const bad of ['skipped', 'cancelled', 'failure', '']) {
      assert.equal(run({ ...releasePr, [key]: bad }).status, 1, `release PR ${key}=${bad} must fail certified`);
    }
  }
  assert.equal(run({ ...releasePr, ROUTER_STATE: 'blocked' }).status, 1);
  assert.equal(run({ ...releasePr, ROUTER_STATE: '' }).status, 1);
  assert.equal(run({ ...baseEnv, EVENT_NAME: 'pull_request', PLAN_CERTIFY: 'false', PLAN_BLOCKED: 'true' }).status, 1, 'told before the queue, not in it');
  // A draft leaves its mutants for later, its walls never; a merge group is never a draft; and no routine PR claims certification.
  const draft = { ...pr, DRAFT: 'true', SHARES_RESULT: 'skipped', TREE_TESTS_RESULT: 'skipped' };
  assert.match(run(draft).stdout, /^certified: a draft, so only the walls ran/);
  assert.equal(run(draft).status, 0);
  for (const not of [{ DRAFT: 'false' }, { DRAFT: '' }, { EVENT_NAME: 'merge_group' }, { FAST_RESULT: 'skipped' }, { FAST_RESULT: 'failure' },
    { PLAN_RESULT: 'failure' }, { PLAN_BLOCKED: 'true' }]) {
    const r = run({ ...draft, ...not });
    if (not.DRAFT !== 'false' && not.DRAFT !== '') assert.equal(r.status, 1, `${JSON.stringify(not)} is not a draft whose walls hold`);
    else assert.match(r.stdout, /^certified: fast PR gate passed\./, `${JSON.stringify(not)} is a routine non-draft PR`);
  }
  assert.match(run(pr).stdout,
    /^certified: fast PR gate passed\. Deep mutants, tree-tests, cores, and certify-\* run on release\/\* PRs, nightly schedule, and workflow_dispatch\./);
  assert.match(run(releasePr).stdout, /^certified: release PR passed all deep checks and certify-\* jobs/);
  assert.match(run(plain).stdout, /^certified: routine merge passed fast \+ tests \+ proofs \+ heavy/);
  const skippedQueue = Object.fromEntries(['TESTS_RESULT', 'PROOFS_RESULT', 'HEAVY_RESULT'].map((k) => [k, 'skipped']));
  assert.equal(run({ ...plain, ...skippedQueue }).status, 1, 'what a routine PR runs is not enough to land');
  assert.equal(run(baseEnv).status, 0);
  const blocked = run({
    ...baseEnv, PLAN_CERTIFY: 'false', PLAN_BLOCKED: 'true',
    PLAN_REASON: 'v1.0.0 is already tagged', PLAN_FIX: 'node bin/siso.ts release patch',
  });
  assert.equal(blocked.status, 1);
  assert.match(blocked.stdout, /node bin\/siso\.ts release patch/);
  for (const key of ['FAST_RESULT', ...queue, ...certify]) {
    for (const bad of ['skipped', 'cancelled', 'failure']) {
      const r = run({ ...baseEnv, [key]: bad });
      assert.equal(r.status, 1, `${key}=${bad} must fail certified`);
    }
  }
  // No proved core touched: the job is skipped, and that is right. Any other result, or a list that is not one, is red.
  assert.equal(run({ ...baseEnv, CORES_TOUCHED: '[]', CORES_RESULT: 'skipped' }).status, 0);
  for (const bad of ['success', 'failure', 'cancelled', '']) assert.equal(run({ ...baseEnv, CORES_TOUCHED: '[]', CORES_RESULT: bad }).status, 1, bad);
  for (const list of ['', '[', '[{}]', 'null']) {
    for (const said of ['skipped', 'success']) assert.equal(run({ ...baseEnv, CORES_TOUCHED: list, CORES_RESULT: said }).status, 1, `${list} ${said}`);
  }
  // Measured by the pull requests' own runs: on a release merge_group, the job is skipped, the runs are named, and nothing else will do.
  const once = { ...baseEnv, MEASURED: '#7 at aaaaaaaa by run 70, #8 at bbbbbbbb by run 80', QUEUE_MUTANTS_RESULT: 'skipped' };
  assert.equal(run(once).status, 0);
  assert.match(run(once).stdout, /Measured already: #7 at aaaaaaaa by run 70, #8 at bbbbbbbb by run 80\n/);
  for (const bad of ['success', 'failure', 'cancelled', '']) assert.equal(run({ ...once, QUEUE_MUTANTS_RESULT: bad }).status, 1, `measured, yet ${bad}`);
  for (const said of ['', 'true', '#7', 'yes by run 7']) assert.equal(run({ ...once, MEASURED: said }).status, 1, `'${said}' names no run`);
  assert.equal(run({ ...baseEnv, ROUTER_STATE: 'blocked' }).status, 1);
  assert.equal(run({ ...baseEnv, ROUTER_STATE: '' }).status, 1);
  assert.equal(run({ ...baseEnv, PLAN_RESULT: 'failure' }).status, 1);
});

test('the tag job releases the commit that set the version, also when another change lands in the same push; a release nobody certified is red', (t) => {
  const wf = readFileSync(join(BEDROCK, WF), 'utf8'), block = wf.slice(wf.indexOf('\n  tag:'), wf.indexOf('\n  plan:'));
  assert.match(block, /fetch-depth: 0/, 'without history it cannot find the commit');
  const marker = '        run: |\n';
  const script = block.slice(block.indexOf(marker) + marker.length).split('\n').map((l) => l.replace(/^ {10}/, '')).join('\n');
  const dir = mkdtempSync(join(tmpdir(), 'siso-tag-')), bin = join(dir, 'bin'), repo = join(dir, 'repo'), calls = join(dir, 'calls.log');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(bin); mkdirSync(repo);
  const git = (...a: string[]): string => {
    const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t.test', ...a], { cwd: repo, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  const commit = (file: string, text: string): string => {
    writeFileSync(join(repo, file), text); git('add', file); git('commit', '-q', '-m', file);
    return git('rev-parse', 'HEAD');
  };
  const pkg = (version: string, other = ''): string => `${JSON.stringify({ name: 'x', version, description: other }, null, 2)}\n`;
  git('init', '-q', '-b', 'main');
  commit('package.json', pkg('1.0.0'));
  const release = commit('package.json', pkg('1.0.1'));
  commit('package.json', pkg('1.0.1', 'a later change to the same file'));
  const tip = commit('README.md', 'a change that landed in the same push');
  const fake = (name: string, body: string): void => { writeFileSync(join(bin, name), `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 }); };
  fake('node', `echo "node at $(git rev-parse HEAD): $*" >> "${calls}"`);
  fake('sleep', '');
  // What the builder leaves behind: the three files the archive takes in.
  fake('npm', `echo "npm at $(git rev-parse HEAD): $*" >> "${calls}"
if [ "$*" = "run foundation" ]; then mkdir -p .out/app; touch .out/app/foundation.js .out/app/foundation.d.ts .out/app/foundation.js.sha256; fi`);
  const run = (certified: string, tagged: 0 | 1, open = 0, ended = 'success'): { status: number | null; out: string; calls: string } => {
    git('checkout', '-q', '--force', 'main');
    writeFileSync(calls, '');
    fake('gh', `echo "gh $*" >> "${calls}"
case "$*" in
*matching-refs/tags/v*) echo ${tagged} ;;
*artifacts/7/zip*) python3 -I -c "import sys, zipfile; z = zipfile.ZipFile(sys.stdout.buffer, 'w'); z.writestr('receipts/features/a.json', '{}'); z.close()" ;;
*"artifacts?name=certify-${certified}&"*) echo "7 8" ;;
*artifacts*) echo "" ;;
*actions/runs/8*) if [ "$(grep -c actions/runs/8 "${calls}")" -gt ${open} ]; then echo "merge_group ${ended}"; else echo "merge_group null"; fi ;;
*/git/refs*|*"release create"*) ;;
*) echo "unexpected gh call: $*" >&2; exit 9 ;;
esac`);
    const r = spawnSync('bash', ['-eu', '-c', script], {
      cwd: repo, encoding: 'utf8',
      env: {
        PATH: `${bin}:${process.env['PATH'] ?? ''}`, GITHUB_REF: 'refs/heads/main', GITHUB_REPOSITORY: 'owner/repo',
        GITHUB_SHA: tip, RUNNER_TEMP: mkdtempSync(join(dir, 'run-')), GH_TOKEN: 'dummy',
      },
    });
    return { status: r.status, out: r.stdout + r.stderr, calls: readFileSync(calls, 'utf8') };
  };
  const pair = run(release, 0);
  assert.equal(pair.status, 0, pair.out);
  assert.ok(pair.calls.includes(`git/refs -f ref=refs/tags/v1.0.1 -f sha=${release}`), pair.calls);
  assert.match(pair.calls, /release create v1\.0\.1 /);
  const checks = pair.calls.split('\n').filter((l) => l.startsWith('node at '));
  assert.deepEqual(checks.map((l) => l.slice(8, 48)), [release, release, release], 'every check reads the released tree, not the tip');
  assert.match(checks[2] ?? '', /strict-test-assert\.ts -- packages\/app\/app\.test\.ts$/);
  const made = pair.calls.split('\n').filter((l) => l.startsWith('npm at '));
  assert.deepEqual(made.map((l) => l.slice(7, 47)), [release, release], 'the foundation is built from the released tree');
  assert.match(made[1] ?? '', /run foundation$/);
  assert.ok(checks[0]?.includes(`--sha ${release}`));

  const never = run('nothing', 0);
  assert.equal(never.status, 1, 'a version that never came out must not look like a green main');
  assert.match(never.out, new RegExp(`^::error::v1\\.0\\.1 was never released: .*${release}`, 'm'));
  const early = run(release, 0, 3);
  assert.deepEqual([early.status, /release create v1\.0\.1 /.test(early.calls)], [0, true], `the queue's run was still closing: ${early.out}`);
  const red = run(release, 0, 1, 'failure'), stuck = run(release, 0, 99);
  assert.deepEqual([red.status, stuck.status], [1, 1], 'only a queue run that ended green certifies a release');
  const done = run(release, 1);
  assert.deepEqual([done.status, /no tag: v1\.0\.1 is already tagged/.test(done.out)], [0, true]);
  for (const r of [never, red, stuck, done]) assert.doesNotMatch(r.calls, /git\/refs|release create/);
});

test('locks: the script the Stop hook runs must exist, also when settings.json names another one', () => {
  const dir = scratch('locks-stop');
  fastCloneSync(BEDROCK, dir, { skip: SKIP });
  const read = (rel: string): Record<string, unknown> => {
    const v = parseJson(readFileSync(join(BEDROCK, rel), 'utf8'));
    assert.ok(isRecord(v));
    return v;
  };
  const wiring = (stop: string | null, scripts: Readonly<Record<string, string>>): string[] => {
    const put = (rel: string, v: unknown): void => { rmSync(join(dir, rel)); writeFileSync(join(dir, rel), `${JSON.stringify(v, null, 2)}\n`); };
    put('.claude/settings.json', { ...read('.claude/settings.json'), ...(stop === null ? {} : { env: { SISO_STOP_VERIFY_SCRIPT: stop } }) });
    put('package.json', { ...read('package.json'), scripts });
    return checkLocks(dir).filter((f) => f.rule === 'locks/hook-wiring').map((f) => f.message);
  };
  const real = read('package.json')['scripts'];
  assert.ok(isRecord(real));
  const all = Object.fromEntries(Object.entries(real).map(([k, v]) => [k, String(v)]));
  const { 'check:fast': _gone, ...without } = all;
  assert.deepEqual(wiring(null, all), []);
  assert.match(wiring(null, without).join(), /npm run check:fast/);
  assert.match(wiring('check:none', all).join(), /npm run check:none/);
  assert.deepEqual(wiring('check:mine', { ...without, 'check:mine': 'node bin/siso-check.ts --fast' }), []);
});
