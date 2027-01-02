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
const optInRoot = join(packRoot, 'ast-grep', 'opt-in');
const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));

/** Promoted SCARS.json entries linked to default cross-repo ast-grep floor rules. */
export const PROMOTED_SCAR_RULES: Readonly<Record<string, string>> = {
  'SCAR-008': 'scar-008-world-shared-compile-cache',
  'SCAR-009': 'scar-009-mutation-timeout-as-kill',
  'BOS-013': 'bos-013-hardcoded-dev-public-url',
  'BOS-015': 'bos-015-newest-ascending-sort',
  'BOS-017': 'bos-017-sheet-wide-clear',
  'STREAM-021': 'stream-021-ssh-setsid-attached-stdio',
  'SCAR-027': 'scar-027-unprotected-pgdata-tmp',
  'SCAR-028': 'scar-028-static-vm-oversized-ram',
  'SCAR-029': 'scar-029-in-place-log-truncation',
  'SCAR-030': 'scar-030-shell-source-dotenv',
  'SCAR-031': 'scar-031-browser-profile-in-repo',
  'SCAR-032': 'scar-032-lima-docker-sock',
  'SCAR-033': 'scar-033-silent-launchagent-failure',
  'SCAR-034': 'scar-034-ignored-git-push-failure',
  'SCAR-037': 'scar-037-chmod-unreadable-zero',
  'SCAR-038': 'scar-038-fetch-status-unread',
  'SCAR-039': 'scar-039-window-message-no-origin',
  'SCAR-040': 'scar-040-socket-forward-no-backpressure',
  'SCAR-041': 'scar-041-catch-returns-success',
  'SCAR-042': 'scar-042-wall-clock-version',
  'SCAR-043': 'scar-043-default-random-idempotency-key',
  'SCAR-044': 'scar-044-random-money-or-metric',
  'SCAR-045': 'scar-045-static-idempotency-key',
};

/** Promoted SCARS.json entries in the opt-in pack (default floor is at the 60-rule Tricorder cap). */
const PROMOTED_OPT_IN_SCAR_RULES: Readonly<Record<string, string>> = {
  'SCAR-046': 'scar-046-tls-env-check-disabled',
  'SCAR-047': 'scar-047-async-foreach-dropped',
  'SCAR-048': 'scar-048-interval-overlaps-itself',
};

const FLOOR_RULE_IDS = Object.values(PROMOTED_SCAR_RULES);
const OPT_IN_RULE_IDS = Object.values(PROMOTED_OPT_IN_SCAR_RULES);
const RULE_SETS: readonly {
  readonly entries: Readonly<Record<string, string>>;
  readonly ids: readonly string[];
  readonly dir: string;
  readonly configCwd: string;
}[] = [
  { entries: PROMOTED_SCAR_RULES, ids: FLOOR_RULE_IDS, dir: join(packRoot, 'ast-grep'), configCwd: packRoot },
  { entries: PROMOTED_OPT_IN_SCAR_RULES, ids: OPT_IN_RULE_IDS, dir: optInRoot, configCwd: optInRoot },
];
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
  test('all 26 promoted rules (23 floor + 3 opt-in) exist, match SCARS.json bidirectionally, and carry required metadata', () => {
    const raw = parseJson(readFileSync(join(repoRoot, 'SCARS.json'), 'utf8'));
    assert.ok(isRecord(raw) && Array.isArray(raw['scars']), 'SCARS.json has a scars array');
    const byId = new Map<string, Record<string, unknown>>();
    for (const item of raw['scars']) {
      if (isRecord(item) && typeof item['id'] === 'string') byId.set(item['id'], item);
    }
    const declaredCount = [...byId.values()].filter((s) => typeof s['astGrepRule'] === 'string').length;
    assert.equal(declaredCount, FLOOR_RULE_IDS.length + OPT_IN_RULE_IDS.length, 'every SCARS.json astGrepRule must be registered in PROMOTED_*_SCAR_RULES');
    for (const { entries, dir } of RULE_SETS) {
      for (const [scarId, ruleId] of Object.entries(entries)) {
        const scar = byId.get(scarId);
        assert.ok(scar !== undefined, `SCARS.json missing ${scarId}`);
        assert.equal(scar['astGrepRule'], ruleId, `${scarId}.astGrepRule must link to ${ruleId}`);
        const yml = readFileSync(join(dir, 'rules', `${ruleId}.yml`), 'utf8');
        assert.match(yml, new RegExp(`^id: ${escapeRe(ruleId)}$`, 'm'));
        assert.match(yml, /^language: typescript$/m);
        assert.match(yml, /^severity: error$/m);
        assert.match(yml, /^message: /m);
        assert.match(yml, /^note: /m);
        assert.equal(mentionsId(yml, scarId), true, `${ruleId}.yml must mention ${scarId} as a whole token`);
      }
    }
  });

  test('every promoted rule has >=3 valid and >=3 invalid single-line cases plus a snapshot', () => {
    for (const { ids, dir } of RULE_SETS) {
      for (const ruleId of ids) {
        const yml = readFileSync(join(dir, 'rule-tests', `${ruleId}-test.yml`), 'utf8');
        assert.match(yml, new RegExp(`^id: ${escapeRe(ruleId)}$`, 'm'));
        const c = caseCounts(yml);
        assert.ok(c.valid >= 3 && c.invalid >= 3, `${ruleId}: ${c.valid} valid / ${c.invalid} invalid`);
        const invalidPart = yml.split(/^invalid:$/m)[1] ?? '';
        for (const line of invalidPart.split('\n').filter((l) => l.startsWith('  - '))) {
          assert.doesNotMatch(line.slice(4).trim(), /^[|>]/, `${ruleId} invalid case must stay single-line`);
        }
        assert.equal(existsSync(join(dir, 'rule-tests', '__snapshots__', `${ruleId}-snapshot.yml`)), true, `${ruleId} snapshot`);
      }
    }
  });

  const bin = findAstGrep();

  test('`ast-grep test` passes every promoted rule with snapshots', () => {
    for (const { ids, configCwd } of RULE_SETS) {
      const filter = `^(${ids.map(escapeRe).join('|')})$`;
      const r = spawnSync(bin, ['test', '-c', 'sgconfig.yml', '--filter', filter], { cwd: configCwd, encoding: 'utf8' });
      const out = `${r.stdout}${r.stderr}`;
      assert.equal(r.status, 0, out);
      assert.match(out, new RegExp(`${ids.length} passed; 0 failed`));
      for (const ruleId of ids) assert.match(out, new RegExp(`PASS ${escapeRe(ruleId)} `));
    }
  });

  test('real `ast-grep scan` catches planted bugs, passes safe code, and respects ignore scoping', () => {
    const dir = mkdtempSync(join(tmpdir(), 'scar-sg-'));
    after(() => rmSync(dir, { recursive: true, force: true }));
    const plant = (rel: string, text: string): void => {
      mkdirSync(dirname(join(dir, rel)), { recursive: true });
      writeFileSync(join(dir, rel), text);
    };
    plant('src/bad-cache.ts', "export const env = { NODE_COMPILE_CACHE: '/tmp/node-compile-cache' };\n");
    plant('src/good-cache.ts', "export const env = { NODE_COMPILE_CACHE: '/var/cache/node-compile-cache' };\n");
    plant('src/bad-public-url.ts', "export const cfg = { PUBLIC_HOST: 'http://localhost:3000' };\n");
    plant('src/good-public-url.ts', "export const cfg = { PUBLIC_HOST: 'https://app.example.com' };\n");
    plant(
      'src/bad-mutant.ts',
      "export const judge = (r: { timedOut: boolean; code: number }): string => { if (r.timedOut || r.code === 124) return 'killed'; return 'ok'; };\n",
    );
    plant(
      'src/good-mutant.ts',
      "export const judge = (r: { timedOut: boolean; code: number }): string => { if (r.timedOut || r.code === 124) return 'timeout'; return 'ok'; };\n",
    );
    plant('src/bad-sort.ts', 'export const newest = polls.toSorted((a, b) => a.timestamp - b.timestamp)[0];\n');
    plant('src/good-sort.ts', 'export const newest = polls.toSorted((a, b) => b.timestamp - a.timestamp)[0];\n');
    plant('src/bad-sheet.ts', "sheets.spreadsheets.values.clear({ spreadsheetId: 'id', range: 'A:Z' });\n");
    plant('src/good-sheet.ts', 'state.values.clear();\n');
    plant('src/bad-ssh.ts', 'execSync(\'ssh host "setsid ./run.sh &"\');\n');
    plant('src/good-ssh.ts', 'execSync(\'ssh host "setsid ./run.sh </dev/null >/tmp/run.log 2>&1 &"\');\n');
    plant('src/bad-pgdata.ts', "execSync('initdb -D /tmp/pg-test -U postgres');\n");
    plant('src/good-pgdata.ts', "execSync('initdb -D /Volumes/pg-nolog/data -U postgres');\n");
    plant('src/bad-vm.ts', "execSync('colima start --memory 12');\n");
    plant('src/good-vm.ts', "execSync('colima start --memory 4');\n");
    plant('src/bad-trunc.ts', "truncateSync('daemon.log', 0);\n");
    plant('src/good-trunc.ts', "truncateSync('data.bin', 0);\nexecSync('echo line >> daemon.log');\n");
    plant('src/bad-env.ts', "execSync('set -a; source ./prod.env; set +a');\n");
    plant('src/good-env.ts', "execSync('env-exec --env-file app.env -- node dist/server.js');\n");
    plant('src/bad-profile.ts', "export const opts = { userDataDir: './.chrome-profile' };\n");
    plant('src/good-profile.ts', "export const opts = { userDataDir: mkdtempSync(join(tmpdir(), 'chrome-')) };\n");
    plant('src/bad-lima.ts', "const sock = 'unix://$HOME/.lima/example-vm/sock/docker.sock';\n");
    plant('src/good-lima.ts', "const carriers = new Set(['docker', 'limactl']);\n");
    plant('src/bad-daemon.ts', "execSync('launchctl bootstrap gui/501 /path/agent.plist || true');\n");
    plant('src/good-daemon.ts', "execSync('launchctl bootout gui/501/com.example.job 2>/dev/null || true');\n");
    plant('src/bad-push.ts', "execSync('git push origin HEAD:main || true');\n");
    plant('src/good-push.ts', "execSync('git push origin HEAD:main && notify || true');\n");
    plant('src/bad-chmod.ts', "chmodSync('locked', 0o000);\n");
    plant('src/good-chmod.ts', "chmodSync('private', 0o700);\n");
    plant('src/bad-status.ts', "fetch('https://example.com/healthz', { signal }).then(() => true, () => false);\n");
    plant('src/good-status.ts', "fetch('https://example.com/healthz', { signal }).then((res) => res.ok, () => false);\n");
    plant('src/bad-message.ts', "window.addEventListener('message', (event) => { apply(event.data); });\n");
    plant('src/good-message.ts', "window.addEventListener('message', (event) => { if (event.origin === APP_ORIGIN) apply(event.data); });\n");
    plant('src/bad-forward.ts', "source.on('data', (chunk) => { socket.write(chunk); });\n");
    plant('src/good-forward.ts', "source.on('data', (chunk) => { if (!socket.write(chunk)) source.pause(); });\n");
    plant('src/bad-rescue.ts', 'send().catch(() => ({ ok: true }));\n');
    plant('src/good-rescue.ts', 'send().catch((err) => ({ ok: false, reason: String(err) }));\n');
    plant('src/bad-version.ts', 'export const version = Math.max(previous.version + 1, Date.now());\n');
    plant('src/good-version.ts', 'export const version = previous.version + 1;\n');
    plant('src/bad-default-idem.ts', 'export const send = (id: string, idempotencyKey = `job:${crypto.randomUUID()}`) => ({ id, idempotencyKey });\n');
    plant('src/good-default-idem.ts', 'export const send = (id: string, idempotencyKey: string) => ({ id, idempotencyKey });\n');
    plant('src/bad-random-money.ts', 'export const tips = Math.floor(Math.random() * 150);\n');
    plant('src/good-random-money.ts', 'export const skeletonWidth = `${Math.floor(Math.random() * 40) + 50}%`;\n');
    plant('src/bad-static-idem.ts', "send({ idempotencyKey: 'bootstrap-default-team' });\n");
    plant('src/good-static-idem.ts', 'send({ idempotencyKey: `bootstrap:${workspaceId}:v${version}` });\n');
    plant('src/bad-tls-env.ts', "process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';\n");
    plant('src/good-tls-env.ts', 'export const tlsMode = process.env.NODE_TLS_REJECT_UNAUTHORIZED;\n');
    plant('src/bad-async-foreach.ts', 'rows.forEach(async (row) => { await save(row); });\n');
    plant('src/good-async-foreach.ts', 'export async function run(rows: string[]) { for (const row of rows) await save(row); }\n');
    plant('src/bad-async-interval.ts', 'setInterval(async () => { await poll(); }, 1000);\n');
    plant('src/good-async-interval.ts', 'setInterval(() => { tick(); }, 1000);\n');
    plant(
      'src/sample.test.ts',
      [
        "export const env = { NODE_COMPILE_CACHE: '/tmp/node-compile-cache' };",
        "export const cfg = { PUBLIC_HOST: 'http://localhost:3000' };",
        "if (r.timedOut) return 'killed';",
        'execSync(\'ssh host "setsid ./run.sh &"\');',
        "execSync('initdb -D /tmp/pg-test -U postgres');",
        "execSync('colima start --memory 12');",
        "execSync('truncate -s 0 daemon.log');",
        "execSync('source ./prod.env');",
        "export const opts = { userDataDir: './.chrome-profile' };",
        "spawn('limactl', ['list']);",
        "execSync('launchctl bootstrap gui/501 /path/agent.plist || true');",
        "execSync('git push origin main || true');",
        "chmodSync('locked', 0);",
        "fetch('https://example.com/healthz', { signal }).then(() => true);",
        "window.addEventListener('message', (event) => { apply(event.data); });",
        "source.on('data', (chunk) => { socket.write(chunk); });",
        'send().catch(() => ({ ok: true }));',
        'export const version = Math.max(previous.version + 1, Date.now());',
        'export const send = (id: string, idempotencyKey = crypto.randomUUID()) => idempotencyKey;',
        'export const tips = Math.floor(Math.random() * 150);',
        "send({ idempotencyKey: 'bootstrap-default-team' });",
        "process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';",
        'rows.forEach(async (row) => { await save(row); });',
        'setInterval(async () => { await poll(); }, 1000);',
      ].join('\n') + '\n',
    );
    plant('packages/lint/live-types/race/lint.ts', "chmodSync('fixture.ts', 0);\nchmodSync('fixture.ts', 0o644);\n");
    plant(
      'packages/scar-promote/vaccines/host-scars.ts',
      "export const f = { a: 'truncate -s 0 ha.stderr.log', b: 'set -a; source ./prod.env; set +a', c: '.lima/example-vm/sock/docker.sock' };\n",
    );

    const hits: string[] = [];
    for (const { ids, configCwd } of RULE_SETS) {
      const filter = `^(${ids.map(escapeRe).join('|')})$`;
      const r = spawnSync(bin, ['scan', '-c', join(configCwd, 'sgconfig.yml'), '--filter', filter, '--json=compact', dir], { encoding: 'utf8' });
      assert.ok(r.status === 0 || r.status === 1, r.stderr);
      const parsed = parseJson(r.stdout);
      assert.ok(Array.isArray(parsed), r.stdout);
      for (const item of parsed) {
        hits.push(isRecord(item) ? `${String(item['ruleId'])} ${String(item['file']).slice(dir.length + 1)}` : 'invalid');
      }
    }
    assert.deepEqual(hits.toSorted(), [
      'bos-013-hardcoded-dev-public-url src/bad-public-url.ts',
      'bos-015-newest-ascending-sort src/bad-sort.ts',
      'bos-017-sheet-wide-clear src/bad-sheet.ts',
      'scar-008-world-shared-compile-cache src/bad-cache.ts',
      'scar-009-mutation-timeout-as-kill src/bad-mutant.ts',
      'scar-027-unprotected-pgdata-tmp src/bad-pgdata.ts',
      'scar-028-static-vm-oversized-ram src/bad-vm.ts',
      'scar-029-in-place-log-truncation src/bad-trunc.ts',
      'scar-030-shell-source-dotenv src/bad-env.ts',
      'scar-031-browser-profile-in-repo src/bad-profile.ts',
      'scar-032-lima-docker-sock src/bad-lima.ts',
      'scar-033-silent-launchagent-failure src/bad-daemon.ts',
      'scar-034-ignored-git-push-failure src/bad-push.ts',
      'scar-037-chmod-unreadable-zero src/bad-chmod.ts',
      'scar-038-fetch-status-unread src/bad-status.ts',
      'scar-039-window-message-no-origin src/bad-message.ts',
      'scar-040-socket-forward-no-backpressure src/bad-forward.ts',
      'scar-041-catch-returns-success src/bad-rescue.ts',
      'scar-042-wall-clock-version src/bad-version.ts',
      'scar-043-default-random-idempotency-key src/bad-default-idem.ts',
      'scar-044-random-money-or-metric src/bad-random-money.ts',
      'scar-045-static-idempotency-key src/bad-static-idem.ts',
      'scar-046-tls-env-check-disabled src/bad-tls-env.ts',
      'scar-047-async-foreach-dropped src/bad-async-foreach.ts',
      'scar-048-interval-overlaps-itself src/bad-async-interval.ts',
      'stream-021-ssh-setsid-attached-stdio src/bad-ssh.ts',
    ]);
  });
});
