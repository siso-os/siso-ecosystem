import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { main as kitMain } from './kit.ts';
import {
  TOOLCHAIN,
  defaultProbe,
  installHint,
  main as toolchainMain,
  probeToolchain,
  requireTools,
  toolchainReport,
  type ToolProbeFn,
} from './toolchain.ts';

test('TOOLCHAIN keeps every external binary behind a PROCESS fence and includes core OSS tracks', () => {
  const ids = new Set(TOOLCHAIN.map((t) => t.id));
  for (const id of ['agent-browser', 'bombadil', 'schemathesis', 'squawk', 'pgfence', 'oasdiff', 'gitleaks', 'ast-grep', 'mergiraf', 'rtk']) {
    assert.ok(ids.has(id), `missing tool ${id}`);
  }
  for (const t of TOOLCHAIN) assert.equal(t.fence, 'PROCESS', `${t.id} must stay PROCESS-isolated`);
  const squawk = TOOLCHAIN.find((t) => t.id === 'squawk');
  assert.ok(squawk !== undefined);
  assert.equal(installHint(squawk, 'darwin'), 'brew install squawk');
  assert.equal(installHint(squawk, 'linux'), 'mise use -g aqua:sbdchd/squawk');
  assert.equal(defaultProbe('definitely-nonexistent-siso-bin-xyz', ['--version']), null);
  const nodeRes = defaultProbe(process.execPath, ['--version']);
  assert.equal(nodeRes?.code, 0);
  assert.match(nodeRes?.output ?? '', /v\d+\.\d+\.\d+/);
});

test('probeToolchain flags missing binaries, version check errors, stale/exact versions and CLI subcommand drift', () => {
  const fake: ToolProbeFn = (bin, args) => {
    if (bin === 'agent-browser') return { code: 0, output: 'agent-browser 0.40.0\n' };
    if (bin === 'bombadil' && args[0] === '--version') return { code: 0, output: 'bombadil 0.8.1\n' };
    if (bin === 'bombadil' && args[0] === '--help') return { code: 0, output: 'Usage: bombadil test\n' };
    if (bin === 'squawk') return { code: 0, output: 'squawk 2.75.0\n' };
    if (bin === 'pgfence') return { code: 1, output: 'error\n' };
    if (bin === 'schemathesis') return { code: 0, output: 'schemathesis 3.1.0\n' };
    if (bin === 'ast-grep' && args[0] === '--version') return { code: 0, output: 'ast-grep 0.51.3\n' };
    if (bin === 'ast-grep' && args[0] === '--help') return { code: 0, output: 'Usage: ast-grep scan\n' };
    return null;
  };

  const ui = probeToolchain(['ui'], fake, 'darwin');
  const ab = ui.find((p) => p.id === 'agent-browser');
  assert.deepEqual(ab, {
    id: 'agent-browser', bin: 'agent-browser', tracks: ['ui'], fence: 'PROCESS', devOnly: true,
    found: true, version: '0.40.0', ok: true, reason: null, install: 'npm i -g agent-browser',
  });
  const bomb = ui.find((p) => p.id === 'bombadil');
  assert.equal(bomb?.found, true);
  assert.equal(bomb?.ok, false);
  assert.equal(bomb?.install, 'brew install antithesishq/tap/bombadil');
  assert.match(bomb?.reason ?? '', /CLI drift: missing subcommand\(s\) browser/);
  const od = ui.find((p) => p.id === 'odiff');
  assert.equal(od?.found, false);
  assert.equal(od?.ok, false);
  assert.equal(od?.install, 'npm i -g odiff-bin');
  assert.match(od?.reason ?? '', /npm i -g odiff-bin/);

  const sql = probeToolchain(['sql'], fake, 'linux');
  const pgf = sql.find((p) => p.id === 'pgfence');
  assert.equal(pgf?.found, true);
  assert.equal(pgf?.ok, false);
  assert.equal(pgf?.install, 'npm i -g @flvmnt/pgfence@0.9.0', 'there is no such crate or formula: a machine that followed the old hint stayed red');
  assert.match(pgf?.reason ?? '', /version check failed \(exit 1\)/);

  const lint = probeToolchain(['lint'], fake, 'linux');
  assert.equal(lint[0]?.ok, true);
  assert.equal(lint[0]?.found, true);

  const api = requireTools('api', fake, 'linux');
  assert.ok(api.some((r) => r.includes('schemathesis') && r.includes('< min 4.0.0')), api.join('\n'));
  assert.ok(api.some((r) => r.includes('oasdiff') && r.includes('missing binary')), api.join('\n'));
  const apiMac = requireTools('api', fake, 'darwin');
  assert.ok(apiMac.some((r) => r.includes('brew install oasdiff')), apiMac.join('\n'));
  const st = probeToolchain(['api'], fake, 'linux').find((p) => p.id === 'schemathesis');
  assert.equal(st?.found, true);
  assert.equal(st?.install, 'uv tool install schemathesis');
  assert.equal(probeToolchain(undefined, fake, 'linux').length, TOOLCHAIN.length);
});

test('failed --help probes reject misleading tokens without echoing output', () => {
  for (const help of [null, { code: null, output: 'test browser scan' }, { code: 17, output: 'test browser scan' }]) {
    const probe: ToolProbeFn = (_, args) => args[0] === '--help' ? help : { code: 0, output: '999.0.0' };
    const results = probeToolchain(['ui', 'lint'], probe);
    for (const id of ['ast-grep', 'bombadil']) {
      const tool = results.find((p) => p.id === id);
      assert.equal(tool?.found, true);
      assert.equal(tool?.ok, false);
      assert.equal(tool?.reason, `"${id}" --help failed (exit ${String(help?.code ?? null)})`);
    }
    assert.equal(toolchainMain(['--track=lint'], () => {}, probe), 0);
    assert.equal(toolchainMain(['--track=lint', '--strict'], () => {}, probe), 2);
  }
});

test('toolchainReport, CLI main (--json/--strict/--track), direct CLI run and kit tools verb work cleanly', async () => {
  const fake: ToolProbeFn = (bin) => (bin === 'squawk' ? { code: 0, output: 'squawk 2.75.0\n' } : null);
  const probes = probeToolchain(['sql'], fake, 'linux');
  const rep = toolchainReport(probes);
  assert.equal(rep.ok, false);
  assert.equal(rep.present, 1);
  assert.deepEqual(rep.missing, ['pgfence']);
  assert.match(rep.text, /toolchain: 1\/2 ready \(missing: pgfence\)/);
  assert.match(rep.text, /MISS pgfence/);

  let out = '';
  assert.equal(toolchainMain(['--track=sql'], (s) => { out += s; }, fake), 0);
  assert.match(out, /OK\s+squawk/);
  assert.equal(toolchainMain(['--track=sql', '--strict'], () => {}, fake), 2);

  let allTracksJson = '';
  assert.equal(toolchainMain(['--track=ui,api,sql,ci,merge,lint,context', '--json'], (s) => { allTracksJson += s; }, fake), 0);
  const parsedAll = JSON.parse(allTracksJson) as { total: number };
  assert.equal(parsedAll.total, TOOLCHAIN.length);

  let jsonOut = '';
  assert.equal(toolchainMain(['--track=sql', '--json'], (s) => { jsonOut += s; }, fake), 0);
  const parsed = JSON.parse(jsonOut) as { ok: boolean; present: number; total: number; missing: string[] };
  assert.equal(parsed.ok, false);
  assert.equal(parsed.present, 1);
  assert.equal(parsed.total, 2);
  assert.deepEqual(parsed.missing, ['pgfence']);

  const allOk: ToolProbeFn = () => ({ code: 0, output: '9.9.9\nscan browser\n' });
  assert.equal(toolchainMain(['--track=sql', '--strict'], () => {}, allOk), 0);
  assert.equal(toolchainReport(probeToolchain(['ui'], allOk, 'linux')).text.includes('(DEV-only)'), true);

  const cliPath = fileURLToPath(new URL('./toolchain.ts', import.meta.url));
  const cliOut = execFileSync(process.execPath, [cliPath, '--track=sql', '--json'], { encoding: 'utf8' });
  assert.equal((JSON.parse(cliOut) as { total: number }).total, 2);

  assert.equal(await kitMain(['tools', '--track=sql', '--json']), 0);
  assert.equal(await kitMain(['not-a-command']), 2);
});
