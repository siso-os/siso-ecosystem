// The twelve edits a review got past every workflow law on 22 December 2026, and what must stay free to edit.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseJson } from '../contract/contract.api.ts';
import { checkWorkflowPins, WORKFLOW_PINS } from './workflow-pins.ts';

const at = (rel: string): string => readFileSync(fileURLToPath(new URL(`../../${rel}`, import.meta.url)), 'utf8');
const WF = '.github/workflows/verify.yml', base = at(WF), pins = parseJson(at(WORKFLOW_PINS));
const says = (text: string, pinned: unknown = pins): string[] => checkWorkflowPins(WF, text, pinned).map((f) => f.message);
const SHARD = 'npm run test:cold -- --shard ${{ matrix.shard }} --greens .siso/greens/tests-${{ strategy.job-index }}.json';

test('an edit that makes a job do less names the job, however it is written', () => {
  assert.deepEqual(says(base), []);
  const attacks: readonly (readonly [string, string, string | RegExp, string])[] = [
    ['mutants', 'a second --base', 'opts=()', 'opts=(--base HEAD)'],
    ['mutants', 'one mutant', 'opts=()', 'opts=(--max-mutants 1)'],
    ['mutants', 'rows since a commit that changes none', '--since "$DIFF_BASE"', '--since HEAD'],
    ['mutants', 'a base that changes nothing', /(\n  mutants:[\s\S]*?DIFF_BASE: )[^\n]*/, '$1HEAD'],
    ['certified', 'no wait for the shares', ' tests, mutants, ', ' tests, '],
    ['plan', 'a queue run that says it is none', 'GROUP_REF: ${{ github.event.merge_group.base_ref }} #', "GROUP_REF: '' #"],
    ['fast', 'no walls', /            --cmd ' npm run typecheck ' \\\n/, ''],
    ['tests', 'the matrix spelled another way', `      - run: ${SHARD}`,
      `      - run: |\n          : <<'E'\n`
        + `          shard: [${Array.from({ length: 12 }, (_, i) => `${i + 1}/12`).join(', ')}]\n          E\n          ${SHARD}`],
    ['tests', 'a dead branch', `      - run: ${SHARD}`, `      - run: |\n          if false; then\n          ${SHARD}\n          fi`],
    ['proofs', 'fewer shares', /(\n  proofs:[\s\S]*?shard: )[^\n]*/, '$1[1/1]'],
    ['proofs', 'a green left to tests where the certificate reads both', ' = "$(version HEAD)" ]; then', ' != "" ]; then'],
    ['proofs', 'a green left to tests where nobody counts', 'opts=(--check-names all)', 'opts=(--check-names all --clean-elsewhere)'],
    ['proofs', 'the names of the last change alone', 'opts=(--check-names "$tip")', 'opts=(--check-names HEAD^)'],
    ['certified', 'the greens of one half', 'pattern: greens-*-', 'pattern: greens-proofs-*-'],
    ['certify-pass-k', 'one run, not three', 'run: [1, 2, 3]', 'run: [1]'],
    ['certify-pass-k', 'two files, not all', 'siso-pass-k.ts --k 1 ', 'siso-pass-k.ts --cmd "node --test a.test.ts" --k 1 '],
    ['certified', 'a verdict without an exit', "is '${pair#*:}'\"; exit 1; }", "is '${pair#*:}'\"; }"],
    ['certify-audit', 'one seed, not 2,000', '--runs 2000', '--runs 1'],
  ];
  for (const [job, name, from, to] of attacks) {
    const edited = typeof from === 'string' ? base.replace(from, () => to) : base.replace(from, to);
    assert.notEqual(edited, base, `${name}: the attack still finds its place`);
    assert.deepEqual(says(edited), [`job ${job} is not what was last checked.`], name);
  }
  const around = 'what stands around the jobs is not what was last checked.';
  assert.deepEqual(says(base.replace('\npermissions:', '\ndefaults: {run: {shell: "true {0}"}}\npermissions:')), [around]);
});

test('comments and blank lines are free; a job added, dropped or never pinned is not', () => {
  assert.deepEqual(says(base.replace('\n  fast:\n', '\n  # why\n\n  fast:\n      # and how\n')), []);
  const added = says(`${base}  extra:\n    runs-on: x\n`);
  assert.deepEqual(added, ['what stands around the jobs is not what was last checked.', 'job extra is not what was last checked.']);
  assert.ok(says(base.replace(/\n  cores:\n[\s\S]*?(?=\n  tag:\n)/, '')).includes('job cores is gone.'));
  assert.ok(says(base, null).length > 10, 'no pins at all is every job unread');
  assert.match(checkWorkflowPins(WF, base, {})[1]?.fix ?? '', /set "[\w-]+": "[0-9a-f]{16}" in packages\/teeth\/workflow-pins\.json/);
});
