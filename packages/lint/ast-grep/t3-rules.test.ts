// Proves the opt-in t3-* test-honesty rules (ported from pingdotgg/t3code's oxlint plugin, MIT): `ast-grep test` passes
// their cases, and a real scan of planted files goes red on each harvest row's planted bug, inside test files only.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, describe, test } from 'node:test';
import { findAstGrep } from './ast-grep-bin.ts';
import { isRecord, parseJson } from '../../contract/contract.api.ts';

const optIn = fileURLToPath(new URL('./opt-in', import.meta.url));
export const T3_OPT_IN_RULE_IDS: readonly string[] = ['t3-mock-module', 't3-polling-loop-in-test', 't3-elapsed-time-assert'];

/** The planted bug from each harvest row, as a test file and as the same code outside a test. */
const PLANTS: Readonly<Record<string, string>> = {
  't3-mock-module': "vi.mock('./db', () => ({ query: vi.fn() }));\n",
  't3-polling-loop-in-test': 'export async function f(): Promise<void> {\n  while (!ready) { await new Promise((r) => setTimeout(r, 10)); }\n}\n',
  't3-elapsed-time-assert': "test('fast', () => { const t0 = performance.now(); expect(performance.now() - t0).toBeLessThan(50); });\n",
};

describe('t3 opt-in ast-grep rules', () => {
  const bin = findAstGrep();

  test('each rule has a message, a note, a credit line and at least 2 valid and 2 invalid cases', () => {
    for (const id of T3_OPT_IN_RULE_IDS) {
      const yml = readFileSync(join(optIn, 'rules', `${id}.yml`), 'utf8');
      assert.match(yml, new RegExp(`^id: ${id}$`, 'm'));
      assert.match(yml, /^message: /m);
      assert.match(yml, /^note: /m);
      assert.match(yml, /^# Adapted from pingdotgg\/t3code @ \w+ .*\(MIT/m);
      const cases = readFileSync(join(optIn, 'rule-tests', `${id}-test.yml`), 'utf8').split(/^invalid:$/m);
      const count = (part: string | undefined): number => (part ?? '').split('\n').filter((l) => /^\s+- /.test(l)).length;
      assert.ok(count(cases[0]) >= 2 && count(cases[1]) >= 2, `${id}: ${count(cases[0])} valid / ${count(cases[1])} invalid`);
    }
  });

  test('`ast-grep test` passes every t3 rule', () => {
    const r = spawnSync(bin, ['test', '-c', 'sgconfig.yml'], { cwd: optIn, encoding: 'utf8' });
    const out = `${r.stdout}${r.stderr}`;
    assert.equal(r.status, 0, out);
    for (const id of T3_OPT_IN_RULE_IDS) assert.match(out, new RegExp(`PASS ${id} `));
  });

  test('a real scan flags each planted bug in a test file and nowhere else, and the floor never runs them', () => {
    const dir = mkdtempSync(join(tmpdir(), 't3-sg-'));
    after(() => rmSync(dir, { recursive: true, force: true }));
    for (const [id, code] of Object.entries(PLANTS)) {
      for (const rel of [`src/${id}.test.ts`, `src/${id}.ts`]) {
        mkdirSync(dirname(join(dir, rel)), { recursive: true });
        writeFileSync(join(dir, rel), code);
      }
    }
    const scan = (config: string): string[] => {
      const r = spawnSync(bin, ['scan', '-c', config, '--json=stream', '.'], { cwd: dir, encoding: 'utf8' });
      assert.ok(r.status === 0 || r.status === 1, r.stderr);
      return r.stdout.split('\n').filter((l) => l.trim() !== '').map((l) => {
        const m = parseJson(l);
        return isRecord(m) ? `${String(m['ruleId'])} ${String(m['file'])}` : 'unparsed';
      }).toSorted();
    };
    assert.deepEqual(scan(join(optIn, 'sgconfig.yml')), T3_OPT_IN_RULE_IDS.map((id) => `${id} src/${id}.test.ts`).toSorted());
    const floor = scan(fileURLToPath(new URL('../../../sgconfig.yml', import.meta.url)));
    assert.equal(floor.filter((h) => h.startsWith('t3-')).length, 0, floor.join('\n'));
  });
});
