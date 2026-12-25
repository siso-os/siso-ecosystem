import assert from 'node:assert/strict';
import test from 'node:test';
import { checkNeeds, checkPlaneWorkflow, checkWorkflow, checkWorkflowScripts } from './workflow-and-lint-lock.ts';

const selfTest = 'node packages/formal/bin/siso-formal.ts self-test --json';
const proof = 'node packages/formal/quint-verify-gate.ts --require-proof --invariant=inv --max-steps=12';
const workflow = (step: string): string => [
  'jobs:', '  heavy:', '    steps:', `      - ${step}`, `      - run: ${proof}`, '',
].join('\n');
const inspect = (text: string) => checkPlaneWorkflow('verify.yml', text, {
  hostTools: [], quint: true, proof: false, formalSelfTest: true,
}).filter((f) => ['workflow/formal-self-test', 'workflow/job-disabled', 'workflow/model-check'].includes(f.rule));
const rules = (step: string) => inspect(workflow(step)).map((f) => f.rule);

test('folded preflight comments consume the command, literal and paragraph breaks keep it executable', () => {
  for (const style of ['>', '>-', '>+', '>2-', '>-2']) {
    assert.deepEqual(rules(`run: ${style} # folded\n          # preflight\n          ${selfTest}`), ['workflow/formal-self-test'], style);
    assert.deepEqual(rules(`run: ${style}\n          # preflight\n\n          ${selfTest}`), [], style);
    assert.deepEqual(rules(`run: ${style}\n          # preflight\n            ${selfTest}`), [], style);
    assert.deepEqual(rules(`run: ${style}\n          node\n          packages/formal/bin/siso-formal.ts\n          self-test --json`), [], style);
  }
  for (const style of ['|', '|-', '|+', '|2']) {
    assert.deepEqual(rules(`run: ${style}\n          # preflight\n          ${selfTest}`), []);
    assert.deepEqual(rules(`run: ${style}\n          node\n          packages/formal/bin/siso-formal.ts self-test`), ['workflow/formal-self-test']);
  }
});

test('only run at the step mapping column is evidence, including after a standalone dash or extra spaces', () => {
  for (const key of ['name: |', 'name: >-', 'env:', 'with:']) {
    assert.deepEqual(rules(`${key}\n          run: ${selfTest}\n        run: echo ok`), ['workflow/formal-self-test'], key);
    assert.deepEqual(rules(`${key}\n          if: false\n          shell: sh\n          continue-on-error: true\n        run: ${selfTest}`), [], key);
  }
  assert.deepEqual(rules(`  name: |\n            run: ${selfTest}\n          run: echo ok`), ['workflow/formal-self-test']);
  assert.deepEqual(rules(`  name: preflight\n          run: ${selfTest}\n          if: false`), ['workflow/job-disabled']);
  assert.deepEqual(rules(`# step\n         name: ok\n         run: ${selfTest}`), []);
  const fakeSteps = workflow('run: echo ok').replace('    steps:', `    name: |\n      steps:\n        - run: ${selfTest}\n    steps:`);
  assert.deepEqual(inspect(fakeSteps).map((f) => [f.rule, f.line]), [['workflow/formal-self-test', 8]]);
});

test('a required step may also run after a red step, and no condition that can hide it passes', () => {
  assert.deepEqual(rules(`if: \${{ !cancelled() }}\n        run: ${selfTest}`), []);
  for (const cond of ["${{ !cancelled() && github.event_name == 'push' }}", '${{ cancelled() }}', '${{ failure() }}', 'false']) {
    assert.deepEqual(rules(`if: ${cond}\n        run: ${selfTest}`), ['workflow/job-disabled'], cond);
  }
});

test('the weekly seeds run by the clock and by nothing narrower, and no other job may wait for the clock', () => {
  const job = (name: string, cond: string) => inspect(`jobs:\n  ${name}:\n    if: ${cond}\n    steps:\n      - run: echo ok\n`)
    .filter((f) => f.rule === 'workflow/job-disabled').map((f) => f.fix);
  const weekly = "github.event_name == 'schedule'";
  assert.deepEqual(job('judge-seeds', weekly), []);
  assert.deepEqual(job('judge-seeds', 'false'), [`use \`if: ${weekly}\`.`]);
  assert.deepEqual(job('tree-list', 'false'), [`use \`if: ${weekly}\`.`]);
  assert.equal(job('another', weekly).length, 1);
  assert.deepEqual(job('weekly-red', `always() && ${weekly}`), []);
  assert.deepEqual(job('weekly-red', weekly), [`use \`if: always() && ${weekly}\`.`], 'it would be skipped on just the red run');
});

test('a job that waits for one that is not there is red, however its list is written', () => {
  const missing = (needs: string): (string | undefined)[] => checkNeeds('x.yml', `jobs:\n  a:\n    steps:\n  b-2:\n    needs: ${needs}\n    steps:\n`)
    .map((f) => f.message.split(',')[0]);
  for (const ok of ['a', '[a]', '["a"] # and gone', '\n      - a', '\n      - "a"']) assert.deepEqual(missing(ok), [], ok);
  for (const bad of ['gone', '[a, gone]', "['gone', a]", '\n      - a\n      - gone']) assert.deepEqual(missing(bad), ['job b-2 waits for gone'], bad);
});

test('quoted and spaced step controls cannot disable a required run in either key order', () => {
  for (const key of ["'continue-on-error'", '"continue-on-error"', 'continue-on-error ', 'continue-on-error\t', '"continue-on-error"  ']) {
    for (const step of [`${key}: true\n        run: ${selfTest}`, `run: ${selfTest}\n        ${key}: "true" # ignore`]) {
      assert.deepEqual(rules(step), ['workflow/job-disabled'], step);
      const found = checkWorkflow('verify.yml', workflow(step), null).filter((f) => f.rule === 'workflow/swallowed-failure');
      assert.deepEqual(found.map((f) => f.line), [step.startsWith('run') ? 5 : 4]);
    }
    for (const ok of ['false', "'false'", '"false" # safe', '"f\\u0061lse"', '>-\n          false']) {
      assert.deepEqual(rules(`run: ${selfTest}\n        ${key}: ${ok}`), [], ok);
    }
  }
  for (const control of [`'if' : 'false'`, '"if": "github.event_name == \'push\'"', '"shell" : "true {0}"', 'if: |\n          false']) {
    assert.deepEqual(rules(`${control}\n        "run" : '${selfTest}'`), ['workflow/job-disabled'], control);
  }
  const result = inspect(workflow(`'run': ${selfTest}\n        'if': 'it''s # restricted' # outside`));
  assert.match(result[0]?.message ?? '', /if: it's # restricted/);
});

test('quoted and plain run values are decoded before matching whole shell commands', () => {
  for (const value of [`'${selfTest}' # comment`, `"${selfTest}"`, `"\\x6Eode ${selfTest.slice(5)}"`, `"# preflight\\n${selfTest}"`,
    selfTest.replace(' self-test', '\n          self-test'), `\n          ${selfTest}`, `"${selfTest.replace(' --json', '\n          --json')}"`]) {
    assert.deepEqual(rules(`'run' : ${value}`), [], value);
  }
  for (const value of [
    `'# preflight\n          ${selfTest}'`, `"# preflight\n          ${selfTest}"`, `"${selfTest}\\x20|| true"`,
  ]) {
    assert.equal(rules(`run: ${value}`).length, 1, value);
  }
});

test('script and workflow checks ignore nested decoys and attribute real calls to the step', () => {
  const text = workflow('name: |\n          run: npm run fake\n          continue-on-error: true\n        "run" : "npm run real"');
  assert.deepEqual(checkWorkflowScripts('w.yml', text, new Set()).map((f) => f.line), [7]);
  assert.equal(checkWorkflow('w.yml', text, null).some((f) => f.rule === 'workflow/swallowed-failure'), false);
  assert.deepEqual(checkWorkflowScripts('w.yml', workflow('run: >-\n          # check\n          npm run fake'), new Set()), []);
  assert.deepEqual(checkWorkflowScripts('w.yml', workflow('run: |\n          # check\n          npm run real'), new Set()).map((f) => f.line), [6]);
});

test('a first-step proof needs its own preflight even when the preceding job ran one', () => {
  const text = [
    'jobs:', '  fast:', '    steps:', `      - run: ${selfTest}`,
    '  heavy:', '    steps:', `      - run: ${proof}`, '',
  ].join('\r\n');
  const findings = inspect(text);
  assert.deepEqual(findings.map((f) => [f.rule, f.line]), [['workflow/formal-self-test', 7]]);
  assert.match(findings[0]?.message ?? '', /job heavy model-checks before/);
  const fast = checkPlaneWorkflow('verify.yml', text, { hostTools: [], quint: false, proof: false })
    .filter((f) => f.rule === 'workflow/fast-job');
  assert.ok(fast.length > 0 && fast.every((f) => f.line === 2));
  const scored = checkPlaneWorkflow('verify.yml', `${text}  certified:\r\n    steps:\r\n      - run: true\r\n`,
    { hostTools: [], quint: false, proof: false });
  assert.deepEqual(scored.filter((f) => /measures no mutants/.test(f.message)).map((f) => f.line), [8], 'at the job that should score them');
});

test('escaped continuations form one command and diagnostics report decoded controls', () => {
  const continued = selfTest.replace('formal.ts', 'for\\\n          mal.ts');
  assert.deepEqual(rules(`run: "${continued}"`), []);
  const disabled = inspect(workflow(`run: ${selfTest}\n        "continue-on-error" : "\\x74rue"`));
  assert.match(disabled[0]?.message ?? '', /continue-on-error: true/);
  const custom = inspect(workflow(`'shell': "true\\_{0}"\n        'run': ${selfTest}`));
  assert.match(custom[0]?.message ?? '', /shell: true\u00a0\{0\}/);
});
