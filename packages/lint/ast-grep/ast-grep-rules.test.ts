// Proves the thirteen v3 ast-grep rules (eight in the default floor, five opt-in): structure (ids, files, cases,
// snapshots), `ast-grep test` for both configs (every invalid case caught, every valid case clean, snapshots equal) and
// a real `ast-grep scan` over planted files that proves `files:` scoping and that the opt-in rule stays out of the floor.
// The binary is required: the locator fails closed, so a missing ast-grep fails this test instead of skipping it.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, describe, test } from 'node:test';
import { findAstGrep } from './ast-grep-bin.ts';

const packRoot = fileURLToPath(new URL('..', import.meta.url));
const optInRoot = join(packRoot, 'ast-grep', 'opt-in');

/** The default floor: every rule here runs in `npm run sg` and must hold ~0% false positives on real code. */
export const V3_RULE_IDS: readonly string[] = [
  'v3-symlink-main-guard', 'v3-prod-null-port-stub', 'v3-delete-before-await', 'v3-mutating-array-sort',
  'v3-dynamic-regex-redos', 'v3-number-money-subtract', 'v3-hardcoded-export-limit', 'v3-for-update-without-advisory-lock',
];
/** Opt-in only (ast-grep/opt-in/sgconfig.yml): Layer-1 types own the first two, the last three are not zero-FP yet. */
export const V3_OPT_IN_RULE_IDS: readonly string[] = [
  'v3-optional-safety-cap', 'v3-raw-cross-boundary-key', 'v3-unsafe-status-precedence', 'v3-entityless-loop-error-log',
  'v3-unguarded-mutation',
];
const RULE_SETS: readonly { readonly ids: readonly string[]; readonly root: string }[] = [
  { ids: V3_RULE_IDS, root: join(packRoot, 'ast-grep') },
  { ids: V3_OPT_IN_RULE_IDS, root: optInRoot },
];

/** Counts `  - ` items under a top-level `valid:` / `invalid:` key of a rule-test file. */
export function caseCounts(yml: string): { readonly valid: number; readonly invalid: number } {
  let section = '';
  let valid = 0;
  let invalid = 0;
  for (const line of yml.split('\n')) {
    const top = /^(\w+):/.exec(line);
    if (top !== null) section = top[1] ?? '';
    else if (/^\s+- /.test(line)) {
      if (section === 'valid') valid += 1;
      if (section === 'invalid') invalid += 1;
    }
  }
  return { valid, invalid };
}

describe('v3 ast-grep rules', () => {
  test('exactly the thirteen v3 rules ship (eight floor + five opt-in), each with a message, note and severity', () => {
    assert.equal(V3_RULE_IDS.length + V3_OPT_IN_RULE_IDS.length, 13);
    for (const { ids, root } of RULE_SETS) {
      const files = readdirSync(join(root, 'rules')).filter((f) => f.startsWith('v3-') && f.endsWith('.yml')).toSorted();
      assert.deepEqual(files, ids.map((id) => `${id}.yml`).toSorted());
      for (const id of ids) {
        const yml = readFileSync(join(root, 'rules', `${id}.yml`), 'utf8');
        assert.match(yml, new RegExp(`^id: ${id}$`, 'm'));
        assert.match(yml, /^language: typescript$/m);
        assert.match(yml, /^severity: (error|warning)$/m);
        assert.match(yml, /^message: /m);
        assert.match(yml, /^note: /m);
      }
    }
  });

  test('every rule has a test file with at least 2 valid and 2 invalid cases, plus a snapshot', () => {
    for (const { ids, root } of RULE_SETS) {
      for (const id of ids) {
        const yml = readFileSync(join(root, 'rule-tests', `${id}-test.yml`), 'utf8');
        assert.match(yml, new RegExp(`^id: ${id}$`, 'm'));
        const c = caseCounts(yml);
        assert.ok(c.valid >= 2 && c.invalid >= 2, `${id}: ${c.valid} valid / ${c.invalid} invalid`);
        assert.ok(existsSync(join(root, 'rule-tests', '__snapshots__', `${id}-snapshot.yml`)), `${id} snapshot`);
      }
    }
  });

  test('the ast-grep locator fails closed when no binary runs', () => {
    assert.throws(() => findAstGrep({ AST_GREP_BIN: '/nonexistent/ast-grep' }, '/nonexistent/repo-ast-grep', []), /ast-grep not found/);
  });

  const bin = findAstGrep();

  test('`ast-grep test` passes every floor and opt-in rule, snapshots included', () => {
    for (const { ids, root } of [{ ids: V3_RULE_IDS, root: packRoot }, { ids: V3_OPT_IN_RULE_IDS, root: optInRoot }]) {
      const r = spawnSync(bin, ['test', '-c', 'sgconfig.yml'], { cwd: root, encoding: 'utf8' });
      const out = `${r.stdout}${r.stderr}`;
      assert.equal(r.status, 0, out);
      assert.match(out, /\d+ passed; 0 failed/);
      for (const id of ids) assert.match(out, new RegExp(`PASS ${id} `));
    }
  });

  test('a real scan checks the Workers log sink, file scoping and opt-in isolation', () => {
    scanPlanted(bin);
  });
});

function scanPlanted(bin: string): void {
  const dir = mkdtempSync(join(tmpdir(), 'v3-sg-'));
  after(() => rmSync(dir, { recursive: true, force: true }));
  const plant = (rel: string, text: string): void => {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), text);
  };
  plant('bin/server.ts', 'createApp({ readOrders: () => null });\n');
  plant('lib/server.ts', 'createApp({ readOrders: () => null });\n');
  plant('reports/csv-export.ts', "const q = 'SELECT * FROM t LIMIT 1000';\nexport const total = q.length;\n");
  plant('lib/plain.ts', "const q = 'SELECT * FROM t LIMIT 1000';\nexport const total = q.length;\nrows.sort();\n");
  plant('api/search.ts', 'export const find = (q: string) => new RegExp(q);\n');
  plant('tools/glob.ts', 'export const glob = (g: string) => new RegExp(g);\n');
  plant('lib/pool.ts', 'export interface PoolOptions { memoryMb?: number }\n');
  plant('edge/workers.log-sink.ts', 'export function workersLogSink(line: string): void { console.log(line); }\n');
  plant('edge/cron-worker.ts', `import { workersLogSink } from './workers.log-sink.ts';
    function logEvent(write: (line: string) => void) { write(JSON.stringify({ outcome: 'ok' })); }
    export default { scheduled() { logEvent(workersLogSink); } };`);
  plant('lib/js-worker.ts', "import { parentPort } from 'node:worker_threads'; parentPort?.on('message', (line) => console.log(line));\n");
  plant('lib/orders.ts', 'export function logOrder(line: string): void { console.log(line); }\n');
  const scan = (config: string): string[] => {
    const r = spawnSync(bin, ['scan', '-c', config, '--filter', '^(v3-|ban-console-log-in-prod$)', '--json=compact', dir], { encoding: 'utf8' });
    const parsed: unknown = JSON.parse(r.stdout);
    assert.ok(Array.isArray(parsed));
    return parsed
      .map((m: unknown) => (typeof m === 'object' && m !== null ? Object.fromEntries(Object.entries(m)) : {}))
      .map((m) => `${String(m['ruleId'])} ${String(m['file']).slice(dir.length + 1)}`)
      .toSorted();
  };
  assert.deepEqual(scan(join(packRoot, 'sgconfig.yml')), [
    'ban-console-log-in-prod lib/js-worker.ts', 'ban-console-log-in-prod lib/orders.ts',
    'v3-dynamic-regex-redos api/search.ts', 'v3-hardcoded-export-limit reports/csv-export.ts', 'v3-mutating-array-sort lib/plain.ts',
    'v3-prod-null-port-stub bin/server.ts',
  ]);
  assert.deepEqual(scan(join(optInRoot, 'sgconfig.yml')), ['v3-optional-safety-cap lib/pool.ts']);
}
