// Proves the promoted SCARS.json default ast-grep rules: structure, bidirectional SCARS.json linkage,
// rule-test coverage with snapshots, `ast-grep test`, and real `ast-grep scan` over planted files
// (verifying catches, safe equivalents, and ignore scoping).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { isRecord, parseJson } from '../../contract/contract.api.ts';
import { findAstGrep } from './ast-grep-bin.ts';

const packRoot = fileURLToPath(new URL('..', import.meta.url));
const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));

/** Promoted SCARS.json entries linked to default cross-repo ast-grep floor rules. */
export const PROMOTED_SCAR_RULES: Readonly<Record<string, string>> = {
  'BOS-015': 'bos-015-newest-ascending-sort',
  'BOS-017': 'bos-017-sheet-wide-clear',
  'SCAR-029': 'scar-029-in-place-log-truncation',
  'SCAR-030': 'scar-030-shell-source-dotenv',
  'SCAR-032': 'scar-032-lima-docker-sock',
};

const RULE_IDS = Object.values(PROMOTED_SCAR_RULES);
const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const mentionsId = (text: string, id: string): boolean => new RegExp(`(?<![A-Za-z0-9-])${escapeRe(id)}(?![A-Za-z0-9-])`).test(text);

function caseCounts(yml: string): { readonly valid: number; readonly invalid: number } {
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

describe('promoted SCARS.json ast-grep rules', () => {
  test('all 5 promoted rules exist, match SCARS.json bidirectionally, and carry required metadata', () => {
    const raw = parseJson(readFileSync(join(repoRoot, 'SCARS.json'), 'utf8'));
    assert.ok(isRecord(raw) && Array.isArray(raw['scars']), 'SCARS.json has a scars array');
    const byId = new Map<string, Record<string, unknown>>();
    for (const item of raw['scars']) {
      if (isRecord(item) && typeof item['id'] === 'string') byId.set(item['id'], item);
    }
    for (const [scarId, ruleId] of Object.entries(PROMOTED_SCAR_RULES)) {
      const scar = byId.get(scarId);
      assert.ok(scar !== undefined, `SCARS.json missing ${scarId}`);
      assert.equal(scar['astGrepRule'], ruleId, `${scarId}.astGrepRule must link to ${ruleId}`);
      const yml = readFileSync(join(packRoot, 'ast-grep', 'rules', `${ruleId}.yml`), 'utf8');
      assert.match(yml, new RegExp(`^id: ${escapeRe(ruleId)}$`, 'm'));
      assert.match(yml, /^language: typescript$/m);
      assert.match(yml, /^severity: error$/m);
      assert.match(yml, /^message: /m);
      assert.match(yml, /^note: /m);
      assert.equal(mentionsId(yml, scarId), true, `${ruleId}.yml must mention ${scarId} as a whole token`);
    }
  });

  test('every promoted rule has >=3 valid and >=3 invalid single-line cases plus a snapshot', () => {
    for (const ruleId of RULE_IDS) {
      const yml = readFileSync(join(packRoot, 'ast-grep', 'rule-tests', `${ruleId}-test.yml`), 'utf8');
      assert.match(yml, new RegExp(`^id: ${escapeRe(ruleId)}$`, 'm'));
      const c = caseCounts(yml);
      assert.ok(c.valid >= 3 && c.invalid >= 3, `${ruleId}: ${c.valid} valid / ${c.invalid} invalid`);
      const invalidPart = yml.split(/^invalid:$/m)[1] ?? '';
      for (const line of invalidPart.split('\n').filter((l) => l.startsWith('  - '))) {
        assert.doesNotMatch(line.slice(4).trim(), /^[|>]/, `${ruleId} invalid case must stay single-line`);
      }
      assert.equal(existsSync(join(packRoot, 'ast-grep', 'rule-tests', '__snapshots__', `${ruleId}-snapshot.yml`)), true, `${ruleId} snapshot`);
    }
  });

  const bin = findAstGrep();

  test('`ast-grep test` passes every promoted rule with snapshots', () => {
    const filter = `^(${RULE_IDS.map(escapeRe).join('|')})$`;
    const r = spawnSync(bin, ['test', '-c', 'sgconfig.yml', '--filter', filter], { cwd: packRoot, encoding: 'utf8' });
    const out = `${r.stdout}${r.stderr}`;
    assert.equal(r.status, 0, out);
    assert.match(out, /5 passed; 0 failed/);
    for (const ruleId of RULE_IDS) assert.match(out, new RegExp(`PASS ${escapeRe(ruleId)} `));
  });

  test('real `ast-grep scan` catches planted bugs, passes safe code, and respects ignore scoping', () => {
    const dir = mkdtempSync(join(tmpdir(), 'scar-sg-'));
    after(() => rmSync(dir, { recursive: true, force: true }));
    const plant = (rel: string, text: string): void => {
      mkdirSync(dirname(join(dir, rel)), { recursive: true });
      writeFileSync(join(dir, rel), text);
    };
    plant('src/bad-sort.ts', 'export const newest = polls.toSorted((a, b) => a.timestamp - b.timestamp)[0];\n');
    plant('src/good-sort.ts', 'export const newest = polls.toSorted((a, b) => b.timestamp - a.timestamp)[0];\n');
    plant('src/bad-sheet.ts', "sheets.spreadsheets.values.clear({ spreadsheetId: 'id', range: 'A:Z' });\n");
    plant('src/good-sheet.ts', 'state.values.clear();\n');
    plant('src/bad-trunc.ts', "truncateSync('daemon.log', 0);\n");
    plant('src/good-trunc.ts', "truncateSync('data.bin', 0);\nexecSync('echo line >> daemon.log');\n");
    plant('src/bad-env.ts', "execSync('set -a; source ./prod.env; set +a');\n");
    plant('src/good-env.ts', "execSync('env-exec --env-file app.env -- node dist/server.js');\n");
    plant('src/bad-lima.ts', "const sock = 'unix://$HOME/.lima/example-vm/sock/docker.sock';\n");
    plant('src/good-lima.ts', "const carriers = new Set(['docker', 'limactl']);\n");
    plant('src/sample.test.ts', "execSync('truncate -s 0 daemon.log');\nexecSync('source ./prod.env');\nspawn('limactl', ['list']);\n");
    plant(
      'packages/vaccines/host-scars.ts',
      "export const f = { a: 'truncate -s 0 ha.stderr.log', b: 'set -a; source ./prod.env; set +a', c: '.lima/example-vm/sock/docker.sock' };\n",
    );

    const filter = `^(${RULE_IDS.map(escapeRe).join('|')})$`;
    const r = spawnSync(bin, ['scan', '-c', join(packRoot, 'sgconfig.yml'), '--filter', filter, '--json=compact', dir], { encoding: 'utf8' });
    assert.ok(r.status === 0 || r.status === 1, r.stderr);
    const parsed = parseJson(r.stdout);
    assert.ok(Array.isArray(parsed), r.stdout);
    const hits = parsed
      .map((item) => (isRecord(item) ? `${String(item['ruleId'])} ${String(item['file']).slice(dir.length + 1)}` : 'invalid'))
      .toSorted();
    assert.deepEqual(hits, [
      'bos-015-newest-ascending-sort src/bad-sort.ts',
      'bos-017-sheet-wide-clear src/bad-sheet.ts',
      'scar-029-in-place-log-truncation src/bad-trunc.ts',
      'scar-030-shell-source-dotenv src/bad-env.ts',
      'scar-032-lima-docker-sock src/bad-lima.ts',
    ]);
  });
});
