// The --agent punch list end to end on a fixture with a real role branch, a deep import and a skipped test: NDJSON with
// a summary line, then groups carrying precision, points per edit, why, exact fix, verify / false-positive commands,
// real source-line samples and a bead stub. --only narrows to one id and reports pass once it is clean; --json carries
// every group; output is byte-identical across runs.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { PLANTS_B } from '../fixtures/plants-b.ts';
import { CAP_PLANTS } from '../fixtures/plants-c.ts';
import { add, chain, cleanFiles, removeRepo, writeRepo } from '../fixtures/repo.ts';
import type { Plant } from '../fixtures/repo.ts';
import { isRecord } from '../kit/index.ts';
import { parseArgs } from './siso-grade.ts';

const BIN = fileURLToPath(new URL('./siso-grade.ts', import.meta.url));

function plant(table: Readonly<Record<string, Plant>>, id: string): Plant {
  const p = table[id];
  assert.ok(p !== undefined, id);
  return p;
}

const DEEP = "import { addMinor } from '../../core/domain/money.ts';\nexport const deep = (): bigint => addMinor(1n, 2n);\n";
const dirty = writeRepo(chain(plant(PLANTS_B, 'L4.05'), add('packages/app/http/deep.ts', DEEP), plant(CAP_PLANTS, 'skipped-test'))(cleanFiles()));
const clean = writeRepo(cleanFiles());
after(() => {
  removeRepo(dirty);
  removeRepo(clean);
});

function run(...args: readonly string[]): { readonly status: number | null; readonly stdout: string; readonly stderr: string } {
  const r = spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8', timeout: 60_000 });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

function records(ndjson: string): Record<string, unknown>[] {
  return ndjson.trimEnd().split('\n').map((l): unknown => JSON.parse(l)).filter(isRecord);
}

function byId(rows: readonly Record<string, unknown>[], id: string): Record<string, unknown> {
  const g = rows.find((r) => r['signalId'] === id);
  assert.ok(g !== undefined, `${id} missing from ${rows.map((r) => String(r['signalId'])).join(',')}`);
  return g;
}

describe('siso-grade --agent', () => {
  const a = run('--repo', dirty, '--agent', '--top', '50');
  const rows = records(a.stdout);

  test('NDJSON: a summary line first, then fix groups; byte-identical across runs', () => {
    assert.equal(a.status, 0, a.stderr);
    assert.equal(run('--repo', dirty, '--agent', '--top', '50').stdout.replace(/"ms":\d+/, ''), a.stdout.replace(/"ms":\d+/, ''));
    const head = rows[0] ?? {};
    assert.equal(head['schema'], 'siso.grade-agent/1');
    assert.equal(head['overall'], 74);
    assert.ok(Array.isArray(head['ceilings']));
    assert.ok(rows.length > 3);
  });

  test('each group has precision, points per edit, why, exactFix + fixSafety, verify / false-positive commands, a bead stub', () => {
    for (const g of rows.slice(1)) {
      for (const k of ['signalId', 'layer', 'precision', 'pointsGain', 'pointsPerEdit', 'editCount', 'why', 'exactFix', 'fixSafety']) {
        assert.ok(k in g, `${String(g['signalId'])} lacks ${k}`);
      }
      assert.match(String(g['verifyCmd']), /siso-grade\.ts --repo .+ --agent --only \S+$/);
      assert.match(String(g['falsePositiveCmd']), / --agent --only \S+ --verbose$/);
      assert.ok(['safe', 'review', 'manual'].includes(String(g['fixSafety'])));
      const bead = g['beadStub'];
      assert.ok(isRecord(bead) && typeof bead['title'] === 'string' && bead['signalId'] === g['signalId'] && Array.isArray(bead['files']));
    }
  });

  test('samples are the real source lines at file:line (L4.05 role branch, L3.03 deep import, the skipped test)', () => {
    const role = byId(rows, 'L4.05');
    assert.deepEqual(role['samples'], [{
      file: 'packages/app/http/planted.ts', line: 1,
      snippet: "export const may = (user: { readonly role: string }): boolean => user.role === 'admin';",
    }]);
    assert.equal(role['precision'], 'medium');
    assert.equal(role['verifyFirst'], true);
    assert.match(String(role['why']), /^1 auth checks branch on a role name/);
    const deep = byId(rows, 'L3.03');
    assert.match(JSON.stringify(deep['samples']), /"snippet":"import \{ addMinor \} from '\.\.\/\.\.\/core\/domain\/money\.ts';"/);
    const cap = byId(rows, 'cap:skipped-test');
    assert.equal(cap['ceiling'], 74);
    assert.ok(Number(cap['pointsGain']) > 0 && cap['pointsPerEdit'] === cap['pointsGain'] && cap['editCount'] === 1);
    assert.match(JSON.stringify(cap['samples']), /"snippet":"test\.skip\('later', \(\) => \{\}\);"/);
  });

  test('groups rank by points per edit, and --top caps how many print (default 5)', () => {
    const ppe = rows.slice(1).map((g) => Number(g['pointsPerEdit']));
    assert.deepEqual(ppe, ppe.toSorted((x, y) => y - x));
    assert.equal(records(run('--repo', dirty, '--agent').stdout).length, Math.min(6, rows.length));
    assert.ok(rows.length > 6);
  });

  test('--only narrows to one id (bare ceiling ids too) and reports pass on a clean repo', () => {
    const only = records(run('--repo', dirty, '--agent', '--only', 'skipped-test').stdout);
    assert.deepEqual(only.slice(1).map((g) => g['signalId']), ['cap:skipped-test']);
    const ok = records(run('--repo', clean, '--agent', '--only', 'L4.05').stdout);
    assert.equal(ok[1]?.['status'], 'pass');
    assert.equal(records(run('--repo', clean, '--agent', '--only', 'cap:skipped-test').stdout)[1]?.['status'], 'pass');
  });

  test('--json keeps the v1 report and adds every group; the scorecard points at --agent', () => {
    const j: unknown = JSON.parse(run('--repo', dirty, '--json').stdout);
    assert.ok(isRecord(j) && j['schema'] === 'siso.grade-100/1' && Array.isArray(j['groups']) && Array.isArray(j['topFixes']));
    assert.ok(j['groups'].length >= rows.length - 1);
    assert.match(run('--repo', dirty).stdout, /agent punch list: node \S+siso-grade\.ts --repo \S+ --agent\n$/);
    assert.match(run('--repo', dirty, '--verbose').stdout, /\n {8}at packages\/app\/http\/planted\.ts:1 {2}export const may/);
  });

  test('new arguments parse and validate', () => {
    assert.deepEqual(parseArgs(['--agent', '--only', 'L3.03', '--top', '3']), {
      repo: '.', json: false, out: null, html: null, minScore: null, verbose: false, agent: true, only: 'L3.03', top: 3,
    });
    assert.equal(parseArgs(['--top', '0']), '--top needs a positive integer');
    assert.equal(parseArgs(['--only']), '--only needs a value');
  });
});
